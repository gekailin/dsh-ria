// Optional real-agent smoke: RUN_OPENCODE_ACP_SMOKE=1 node test/optional/opencode-acp-smoke.mjs
// It exercises only handshake/session metadata (no model prompt, no token spend).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpDriver } from '../../dist/executor/acp/index.js'

const enabled = process.env.RUN_OPENCODE_ACP_SMOKE === '1'
const binary = process.env.OPENCODE_ACP_COMMAND ?? '/usr/share/opencode/opencode-cli'

if (!enabled) {
  console.log('opencode ACP smoke skipped: set RUN_OPENCODE_ACP_SMOKE=1 and provide opencode-cli to run it')
  process.exit(0)
}
if (!existsSync(binary)) {
  console.log(`opencode ACP smoke skipped: ${binary} is not installed in this environment`)
  process.exit(0)
}

const home = mkdtempSync(join(tmpdir(), 'dsh-ria-opencode-home-'))
const cwd = mkdtempSync(join(tmpdir(), 'dsh-ria-opencode-cwd-'))
const driver = new AcpDriver({
  name: 'opencode-smoke',
  command: binary,
  args: ['acp'],
  env: {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
  },
})

try {
  const before = await driver.listSessions()
  assert.equal(driver.capabilities.rawForward, false)
  assert.equal(driver.capabilities.supportsMidTurnSteer, false, 'ACP v1 baseline keeps supportsMidTurnSteer=false')
  const snapshot = await driver.create({
    cwd,
    title: 'Ria opencode ACP smoke',
    sandboxMode: 'workspace-write',
  })
  assert.equal(snapshot.driverId, 'acp:opencode-smoke')
  assert.ok(snapshot.executorId.startsWith('acp:opencode-smoke:'))
  assert.equal(snapshot.cwd, cwd)
  assert.equal(driver.capabilities.supportsReadOnlyInspector, true, 'opencode exposes a plan mode via configOptions')
  assert.equal(driver.capabilities.supportsImages, true, 'opencode advertises promptCapabilities.image')
  const probe = await driver.probe(snapshot.executorId)
  assert.equal(probe.status, 'idle')
  const after = await driver.listSessions()
  assert.ok(after.some(item => item.executorId === snapshot.executorId))
  console.log(JSON.stringify({
    ok: true,
    binary,
    capabilities: driver.capabilities,
    sessionsBefore: before.length,
    sessionsAfter: after.length,
    created: snapshot,
    probe,
  }, null, 2))
} finally {
  driver.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
}
