import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RiaStore } from '../lib/store/ria-store.mjs'

const roots = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ria-store-reload-'))
  roots.push(dir)
  return dir
}
const reload = dir => new RiaStore(dir)
const store = dir => new RiaStore(dir)

try {
  // The reported field: write true, destroy A, reload B from the same directory.
  {
    const dir = tempDir()
    const a = store(dir)
    a.setSettings({ chatDebugTools: { enabled: true } })
    assert.equal(a.settings().chatDebugTools.enabled, true, 'same-instance read')
    const b = reload(dir)
    assert.equal(b.settings().chatDebugTools.enabled, true, 'reload must keep true')
  }

  // Reverse case: the test is not a constant-true assertion.
  {
    const dir = tempDir()
    const a = store(dir)
    a.setSettings({ chatDebugTools: { enabled: false } })
    const b = reload(dir)
    assert.equal(b.settings().chatDebugTools.enabled, false, 'reload must keep false')
  }

  // The live authority is state.json in SQLite mode; load it directly too.
  {
    const dir = tempDir()
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      settings: { chatDebugTools: { enabled: true }, advisorTimeoutMs: 123456, advisorMaxTokens: 2048 },
    }, null, 2))
    const loaded = reload(dir)
    assert.equal(loaded.settings().chatDebugTools.enabled, true, 'state.json chatDebugTools')
    assert.equal(loaded.settings().advisorTimeoutMs, 123456, 'state.json advisorTimeoutMs')
    assert.equal(loaded.settings().advisorMaxTokens, 2048, 'state.json advisorMaxTokens')
  }

  // Table-driven audit: write -> destroy -> reload for each settings value.
  const cases = [
    ['chatDebugTools', { chatDebugTools: { enabled: true } }, s => s.chatDebugTools.enabled, true],
    ['advisorTimeoutMs', { advisorTimeoutMs: 123456 }, s => s.advisorTimeoutMs, 123456],
    ['advisorMaxTokens', { advisorMaxTokens: 2048 }, s => s.advisorMaxTokens, 2048],
    ['contextAssist', { contextAssist: true }, s => s.contextAssist, true],
    ['reflection', { reflection: { enabled: true, cadence: 'weekly', time: '23:40', weekday: 3 } }, s => [s.reflection.enabled, s.reflection.cadence, s.reflection.weekday], [true, 'weekly', 3]],
  ]
  for (const [name, patch, read, want] of cases) {
    const dir = tempDir()
    const a = store(dir)
    a.setSettings(patch)
    const b = reload(dir)
    assert.deepEqual(read(b.settings()), want, name + ' must survive reload')
  }

  console.log('ria-store reload persistence ok')
} finally {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
}
