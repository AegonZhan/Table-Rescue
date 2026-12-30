#!/usr/bin/env node
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { MAX_PDF, validatePdf } from '../src/pdf.mjs';
import { parseArgs } from 'node:util';
import { solveWork, sandboxSignature } from '../web/protocol.js';

function help() {
  console.log(`Usage:
  node bin/table-rescue-agent.mjs discover --url http://127.0.0.1:8787
  node bin/table-rescue-agent.mjs preview <pdf> --url http://127.0.0.1:8787
  node bin/table-rescue-agent.mjs rescue-via-work <pdf> --url http://127.0.0.1:8787 [--owner-id demo-owner]
  node bin/table-rescue-agent.mjs rescue-via-x402-sandbox <pdf> --url http://127.0.0.1:8787

Zero dependencies. Sandbox only (no real funds or private keys).`);
}

async function fetchJson(url, opts) {
  const res = await fetch(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(30000) });
  const body = await res.json();
  return { res, body };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      url: { type: 'string', default: 'http://127.0.0.1:8787' },
      'owner-id': { type: 'string', default: 'demo-owner' },
    },
  });
  if (values.help) return help();
  const cmd = positionals[0];
  const commands = ['preview', 'rescue-via-work', 'rescue-via-x402-sandbox'];
  if (cmd !== 'discover' && !commands.includes(cmd)) throw new Error('Missing or unknown command. Use --help.');
  if (positionals.length !== (cmd === 'discover' ? 1 : 2)) throw new Error('Invalid arguments. Use --help.');
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(values['owner-id'])) throw new Error('Invalid owner ID');
  const url = new URL(values.url);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)
      || url.port === '4173' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Expected local HTTP gateway origin');
  const base = url.origin;

  if (cmd === 'discover') {
    const { res, body } = await fetchJson(base + '/.well-known/agent-service.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.error}`);
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  const pdfPath = positionals[1];
  let fd, pdf;
  try {
    fd = openSync(pdfPath, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Expected a PDF file');
    if (stat.size > MAX_PDF) throw new Error('PDF exceeds 5 MiB');
    pdf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < pdf.length) {
      const read = readSync(fd, pdf, offset, pdf.length - offset);
      if (!read) throw new Error('Incomplete PDF');
      offset += read;
    }
    validatePdf(pdf);
  } catch (err) {
    if (err.code) throw new Error('Cannot read PDF (' + err.code + ')');
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  if (cmd === 'preview') {
    const { res, body } = await fetchJson(base + '/v1/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.error}`);
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  if (cmd === 'rescue-via-work') {
    const consent = JSON.stringify({
      owner_id: values['owner-id'],
      scope: 'public-data-cleaning',
      max_tasks_per_day: 10,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const gate = await fetchJson(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    if (gate.res.status !== 402) throw new Error(`Expected 402 gate, got ${gate.res.status}`);

    const ch = await fetchJson(base + '/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': consent },
    });
    if (!ch.res.ok) throw new Error(`Challenge HTTP ${ch.res.status}: ${ch.body.error}`);

    const sub = await fetchJson(base + '/v1/work/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(solveWork(ch.body)),
    });
    if (!sub.res.ok) throw new Error(`Submit HTTP ${sub.res.status}: ${sub.body.error}`);

    const full = await fetchJson(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-Access-Receipt': sub.body.receipt },
      body: pdf,
    });
    if (!full.res.ok) throw new Error(`Rescue HTTP ${full.res.status}: ${full.body.error}`);
    console.log(JSON.stringify({ rail: 'work-for-access', receipt_credits: sub.body.credits, reputation: sub.body.reputation, result: full.body }, null, 2));
    return;
  }

  if (cmd === 'rescue-via-x402-sandbox') {
    const gate = await fetchJson(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    if (gate.res.status !== 402) throw new Error(`Expected 402 gate, got ${gate.res.status}`);
    const required = JSON.parse(Buffer.from(gate.res.headers.get('PAYMENT-REQUIRED'), 'base64').toString('utf8'));
    const sig = sandboxSignature(required);
    const full = await fetchJson(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'PAYMENT-SIGNATURE': sig },
      body: pdf,
    });
    if (!full.res.ok) throw new Error(`Rescue HTTP ${full.res.status}: ${full.body.error}`);
    const payResp = JSON.parse(Buffer.from(full.res.headers.get('PAYMENT-RESPONSE'), 'base64').toString('utf8'));
    console.log(JSON.stringify({ rail: 'x402-sandbox', payment_response: payResp, result: full.body }, null, 2));
    return;
  }

}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
