#!/usr/bin/env node
// Recursively discover and run every test/**/*.mjs file, excluding support and
// fixture directories. Each file runs in its own Node process; the whole run
// fails if any test fails. An optional CLI argument filters by relative path.

import { readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const testDir = join(root, 'test')
const filter = process.argv[2] ? String(process.argv[2]) : ''
const excludedDirs = new Set(['support', 'fixtures'])

function discover(dir) {
  const files = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return files }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (excludedDirs.has(entry.name)) continue
      files.push(...discover(join(dir, entry.name)))
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(join(dir, entry.name))
  }
  return files
}

const files = discover(testDir)
  .map(file => relative(root, file).split(sep).join('/'))
  .filter(file => !filter || file.includes(filter))
  .sort()

if (!files.length) {
  console.error('run-tests: no test/**/*.mjs files matched' + (filter ? ' filter ' + filter : ''))
  process.exit(1)
}

const startedAt = Date.now()
const failures = []
let passed = 0
for (const file of files) {
  process.stdout.write('RUN  ' + file + ' ... ')
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, NODE_OPTIONS: '' },
  })
  if (result.status === 0) {
    passed += 1
    process.stdout.write('PASS\n')
    continue
  }
  failures.push({ file, status: result.status, signal: result.signal, stdout: result.stdout || '', stderr: result.stderr || '' })
  process.stdout.write('FAIL\n')
}

const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log('')
if (failures.length) {
  for (const failure of failures) {
    console.error('=== FAIL ' + failure.file + ' (exit=' + failure.status + (failure.signal ? ', signal=' + failure.signal : '') + ') ===')
    const output = (failure.stdout + failure.stderr).trim()
    console.error(output.split('\n').slice(-60).join('\n'))
    console.error('')
  }
  console.error('run-tests: ' + passed + ' passed, ' + failures.length + ' failed, ' + files.length + ' total (' + elapsed + 's)')
  process.exit(1)
}
console.log('run-tests: ' + passed + ' passed, 0 failed, ' + files.length + ' total (' + elapsed + 's)')
