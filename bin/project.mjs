import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function run(program, ...args) {
  const result = spawnSync(program, args, {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit'
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const python = process.env.PYTHON_BIN || 'python'
switch (process.argv[2]) {
  case 'samples':
    run(python, 'engine/make_samples.py')
    break
  case 'test':
    run(python, '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-v')
    run(process.execPath, '--test', 'tests/*.test.mjs')
    break
  default:
    process.exitCode = 1
}
