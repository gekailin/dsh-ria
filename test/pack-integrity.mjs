import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const cache = mkdtempSync(join(tmpdir(), 'ria-pack-cache-'))
let pack
try {
  pack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: root,
    env: { ...process.env, npm_config_cache: cache },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }))
} finally {
  rmSync(cache, { recursive: true, force: true })
}
const packed = new Set((pack[0] && pack[0].files ? pack[0].files : []).map(item => item.path))

// 1) every first-level dist directory has at least one file in the package.
const libDirs = readdirSync(join(root, 'dist'), { withFileTypes: true })
  .filter(item => item.isDirectory())
  .map(item => item.name)
  .sort()
for (const dir of libDirs) {
  assert.ok([...packed].some(path => path.startsWith('dist/' + dir + '/')), 'packed dist/' + dir + '/ is missing')
}

// 2) every file under dist/prompts is packed (not just the directory entry).
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(item => {
  const full = join(dir, item.name)
  return item.isDirectory() ? walk(full) : [relative(root, full)]
})
const prompts = walk(join(root, 'dist', 'prompts')).sort()
assert.ok(prompts.length > 0, 'dist/prompts is empty on disk')
for (const file of prompts) assert.ok(packed.has(file), 'packed file missing: ' + file)

// 3) dist/index.js, dist/client.js and every static relative import are packed.
assert.ok(packed.has('dist/index.js'), 'packed dist/index.js is missing')
assert.ok(packed.has('dist/client.js'), 'packed dist/client.js is missing')
const indexFile = join(root, 'dist', 'index.js')
const source = readFileSync(indexFile, 'utf8')
const imports = [...source.matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g)].map(match => match[1])
assert.ok(imports.length > 0, 'no static imports found in dist/index.js')
for (const spec of imports) {
  const target = relative(root, join(dirname(indexFile), spec))
  assert.ok(packed.has(target), 'static import not packed: ' + spec + ' -> ' + target)
}
console.log('pack integrity ok: ' + packed.size + ' files, ' + libDirs.length + ' dist dirs, ' + prompts.length + ' prompts, ' + imports.length + ' imports')
