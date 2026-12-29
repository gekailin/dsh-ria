import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const libDir = join(root, 'lib')

function walk(dir) {
  const files = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) files.push(...walk(full))
    else if (name.endsWith('.ts')) files.push(full)
  }
  return files
}

const files = walk(libDir)
assert.ok(files.length >= 10, 'lib must contain the stage-1 TypeScript modules')

const banned = [
  { name: 'setTimeout', pattern: /\bsetTimeout\s*\(/ },
  { name: 'setInterval', pattern: /\bsetInterval\s*\(/ },
  { name: 'setImmediate', pattern: /\bsetImmediate\s*\(/ },
  { name: '@ts-nocheck', pattern: /@ts-nocheck/ },
  { name: '@ts-ignore', pattern: /@ts-ignore/ },
  { name: '@ts-expect-error', pattern: /@ts-expect-error/ },
  { name: 'as any', pattern: /\bas\s+any\b/ },
  { name: 'sessionController.selectModel', pattern: /sessionController\.selectModel/ },
]

for (const file of files) {
  const text = readFileSync(file, 'utf8')
  const shown = relative(root, file)
  for (const rule of banned) {
    assert.equal(rule.pattern.test(text), false, `${shown} must not contain ${rule.name}`)
  }
}

function importsOf(file) {
  const text = readFileSync(file, 'utf8')
  const specs = []
  for (const match of text.matchAll(/(?:import|export)\s+(?:type\s+)?[^'";]*?from\s+['"]([^'"]+)['"]/g)) specs.push(match[1])
  for (const match of text.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1])
  return specs
}

for (const file of files) {
  const shown = relative(libDir, file).split(sep).join('/')
  const specs = importsOf(file)
  for (const spec of specs) {
    if (spec.startsWith('node:')) continue
    const target = relative(libDir, resolve(dirname(file), spec)).split(sep).join('/')
    if (shown.startsWith('storage/')) {
      assert.ok(target.startsWith('storage/'), `storage module ${shown} imports outside storage: ${spec} -> ${target}`)
    } else if (shown.startsWith('executor/')) {
      assert.ok(target.startsWith('executor/'), `executor module ${shown} imports outside executor: ${spec} -> ${target}`)
    } else if (shown.startsWith('supervisor/')) {
      assert.equal(target.startsWith('storage/sqlite/'), false, `supervisor module ${shown} must not import SQLite internals: ${target}`)
      const allowed = target.startsWith('supervisor/') || target.startsWith('storage/') || target.startsWith('executor/')
      assert.ok(allowed, `supervisor module ${shown} imports forbidden ${spec} -> ${target}`)
    }
  }
}

// The planned core matrix must exist; additional regression suites are allowed.
const testDir = join(root, 'test', 'core')
const suites = readdirSync(testDir).filter(name => /^\d\d-.*\.test\.mjs$/.test(name)).sort()
assert.ok(suites.length >= 14, `expected at least 14 core test suites, found ${suites.length}`)
console.log('static guards ok:', files.length, 'source files,', suites.length, 'test suites')
