import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const samples = ['quarterly_report_multipage.pdf', 'lab_metrics_noisy.pdf', 'poisoned_invoice.pdf']
export const MAX_PDF = 5 * 1024 * 1024
const engine = fileURLToPath(new URL('../engine/rescue_pdf.py', import.meta.url))

export function problem(status, code) {
  return Object.assign(new Error(code), { status })
}

export async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw problem(413, 'PayloadTooLarge')
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw problem(413, 'PayloadTooLarge')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function readJson(req, limit = 16384) {
  const raw = await readBody(req, limit)
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw problem(400, 'InvalidJSON')
  }
}

export async function readPdf(req) {
  let pdf
  switch (req.headers['content-type']?.split(';')[0].trim().toLowerCase()) {
    case 'application/pdf':
      pdf = await readBody(req, MAX_PDF)
      break
    case 'application/json': {
      const data = (await readJson(req, Math.ceil(MAX_PDF / 3) * 4 + 1024))?.pdf_base64
      return decodePdf(data)
    }
    default: throw problem(415, 'ExpectedPDFOrJSON')
  }
  return validatePdf(pdf)
}

export function decodePdf(data) {
  if (typeof data !== 'string' || !data || data.length % 4 || /[^A-Za-z0-9+/=]/.test(data))
    throw problem(400, 'InvalidBase64')
  if (data.length > Math.ceil(MAX_PDF / 3) * 4) throw problem(413, 'PayloadTooLarge')
  const pdf = Buffer.from(data, 'base64')
  if (pdf.toString('base64') !== data) throw problem(400, 'InvalidBase64')
  return validatePdf(pdf)
}

export function validatePdf(pdf) {
  if (pdf.length > MAX_PDF) throw problem(413, 'PayloadTooLarge')
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw problem(400, 'InvalidPDF')
  return pdf
}

// Pipe bytes directly. No shell, upload filenames, temporary PDFs or parser logs.
export function extract(pdf, preview, signal = new AbortController().signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON_BIN || 'python', [
      '-I', '-B', '-X', 'utf8', engine, preview ? '--preview' : '--full'
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const chunks = []
    let size = 0
    let failure
    function stop(reason) {
      if (failure) return
      failure = reason
      child.kill('SIGKILL')
    }
    const cancel = () => stop(problem(499, 'Cancelled'))
    const timer = setTimeout(() => stop(problem(504, 'ExtractionTimeout')), 20000)
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', () => { failure ??= problem(503, 'EngineUnavailable') })
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > 24 * 1024 * 1024) stop(problem(413, 'OutputTooLarge'))
      else chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (failure) return reject(failure)
      try {
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
        if (code !== 0 || data.data_only !== true || data.error) throw new Error()
        resolve(data)
      } catch {
        reject(problem(422, 'UnreadablePDF'))
      }
    })
    child.stdin.on('error', () => {}) // A rejected file may close the pipe early.
    child.stdin.end(pdf)
    if (signal.aborted) cancel()
  })
}
