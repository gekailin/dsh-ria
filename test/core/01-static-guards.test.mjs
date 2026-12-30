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
    else if (name.endsWith('.ts') || name === 'client.js') files.push(full)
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

function runtimeImportsOf(file) {
  const text = readFileSync(file, 'utf8')
  const specs = []
  for (const match of text.matchAll(/(?:import|export)\s+(?!type\b)[^'";]*?from\s+['"]([^'"]+)['"]/g)) specs.push(match[1])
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
      if (shown.startsWith('executor/dsh/')) {
        assert.ok(
          spec.startsWith('node:') || spec.startsWith('.'),
          `executor/dsh module ${shown} must not import external packages: ${spec}`,
        )
      }
    } else if (shown.startsWith('supervisor/')) {
      assert.equal(target.startsWith('storage/sqlite/'), false, `supervisor module ${shown} must not import SQLite internals: ${target}`)
      const allowed = target.startsWith('supervisor/') || target.startsWith('storage/') || target.startsWith('executor/')
      assert.ok(allowed, `supervisor module ${shown} imports forbidden ${spec} -> ${target}`)
    }
  }
}

// Stage 3 layering: each new layer may only see its explicitly whitelisted surface.
const chatAllowed = new Set([
  'storage/types.ts',
  'storage/rules.ts',
  'storage/storage.ts',
  'supervisor/ports.ts',
  'supervisor/judge/gate-types.ts',
  'supervisor/runtime/supervisor-service.ts',
  'supervisor/runtime/plan-coordinator.ts',
  'supervisor/runtime/query-service.ts',
  'executor/dsh/host-types.ts',
  'channels/types.ts',
])
const channelsAllowed = new Set([
  'storage/types.ts',
  'storage/state-config.ts',
  'storage/daily-logs.ts',
])
const channelPackages = new Set(['qrcode', '@tencent-connect/qqbot-nodejs'])

for (const file of files) {
  const shown = relative(libDir, file).split(sep).join('/')
  const specs = importsOf(file)
  for (const spec of specs) {
    if (spec.startsWith('node:')) continue
    const target = relative(libDir, resolve(dirname(file), spec)).split(sep).join('/')
    if (shown.startsWith('chat/')) {
      assert.ok(
        target.startsWith('chat/') || chatAllowed.has(target),
        `chat module ${shown} imports forbidden ${spec} -> ${target}`,
      )
    }
    if (shown.startsWith('channels/')) {
      if (channelPackages.has(spec)) continue
      assert.ok(
        target.startsWith('channels/') || channelsAllowed.has(target),
        `channels module ${shown} imports forbidden ${spec} -> ${target}`,
      )
    }
    if (shown.startsWith('supervisor/inspector/session-review/')) {
      assert.ok(
        target.startsWith('supervisor/inspector/session-review/') || target === 'storage/storage.ts',
        `session-review module ${shown} imports forbidden ${spec} -> ${target}`,
      )
    }
    if (shown === 'control-http.ts') {
      assert.equal(target.startsWith('executor/'), false, `control-http must not import executor internals: ${target}`)
      assert.equal(target.startsWith('storage/sqlite/'), false, `control-http must not import sqlite internals: ${target}`)
    }
  }
}

// Import graph must stay acyclic across lib/.
const graph = new Map()
for (const file of files) {
  const shown = relative(libDir, file).split(sep).join('/')
  const targets = new Set()
  for (const spec of runtimeImportsOf(file)) {
    if (spec.startsWith('node:')) continue
    targets.add(relative(libDir, resolve(dirname(file), spec)).split(sep).join('/'))
  }
  graph.set(shown, [...targets])
}
const visiting = new Set()
const visited = new Set()
function visit(node, trail) {
  if (visited.has(node)) return
  if (visiting.has(node)) {
    const cycle = [...trail.slice(trail.indexOf(node)), node]
    assert.fail(`import cycle in lib: ${cycle.join(' -> ')}`)
  }
  visiting.add(node)
  for (const target of graph.get(node) ?? []) visit(target, [...trail, node])
  visiting.delete(node)
  visited.add(node)
}
for (const node of graph.keys()) visit(node, [])

// judge/ is the pure decision layer; it must not depend on runtime orchestration or SQLite internals.
for (const file of files) {
  const shown = relative(libDir, file).split(sep).join('/')
  if (!shown.startsWith('supervisor/judge/')) continue
  for (const spec of importsOf(file)) {
    if (spec.startsWith('node:')) continue
    const target = relative(libDir, resolve(dirname(file), spec)).split(sep).join('/')
    assert.equal(target.startsWith('supervisor/runtime/'), false, `judge module ${shown} must not import runtime: ${target}`)
    assert.equal(target.startsWith('storage/sqlite/'), false, `judge module ${shown} must not import sqlite internals: ${target}`)
  }
}

// Pure transition helpers must not acquire runtime I/O dependencies.
for (const file of files) {
  const shown = relative(libDir, file).split(sep).join('/')
  if (shown !== 'supervisor/runtime/ticket-transitions.ts') continue
  for (const spec of runtimeImportsOf(file)) {
    if (spec.startsWith('node:')) continue
    const target = relative(libDir, resolve(dirname(file), spec)).split(sep).join('/')
    assert.equal(target, 'storage/rules.ts', `pure transition module must not import runtime dependency: ${target}`)
  }
}

// The planned core matrix must exist; additional regression suites are allowed.
const testDir = join(root, 'test', 'core')
const suites = readdirSync(testDir).filter(name => /^\d\d-.*\.test\.mjs$/.test(name)).sort()
assert.ok(suites.length >= 26, `expected at least 26 core test suites, found ${suites.length}`)
console.log('static guards ok:', files.length, 'source files,', suites.length, 'test suites')
