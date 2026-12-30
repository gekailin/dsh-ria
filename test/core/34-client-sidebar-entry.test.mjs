import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = fileURLToPath(new URL('../..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(pkg.exports['./client'], './dist/client.js')
assert.equal(pkg.dsh?.client?.platform, 'web')
assert.deepEqual(Array.from(pkg.dsh?.client?.inject ?? []), [
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-workspace',
])

const source = readFileSync(join(root, 'dist', 'client.js'), 'utf8')
assert.match(source, /window\.__ModuleLoader__\.load\(/)
assert.match(source, /id: "dsh-ria"/)
assert.match(source, /sidebar\.panellist/)
assert.match(source, /key: PANEL_ID/)
assert.match(source, /\/chat\/ensure/)

function makeReact() {
  const hooks = []
  let hookIndex = 0
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], next => { hooks[index] = typeof next === 'function' ? next(hooks[index]) : next }]
    },
    useEffect(effect) {
      const cleanup = effect()
      if (typeof cleanup === 'function') hooks.push(cleanup)
    },
    resetHooks() { hookIndex = 0 },
  }
}

let loaded
let fetchImpl = async () => { throw new Error('fetch not stubbed') }
const react = makeReact()
const sandbox = {
  window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
  console: { error() {} },
  fetch: (...args) => fetchImpl(...args),
}
vm.runInNewContext(source, sandbox, { filename: 'dist/client.js' })
assert.ok(loaded, 'the browser module must register itself')
assert.equal(loaded.id, 'dsh-ria')

const mod = loaded.factory(id => {
  if (id === 'react') return react
  throw new Error('unexpected client import: ' + id)
})
assert.deepEqual(Array.from(mod.inject), ['slots', 'sessions', 'uiWorkspace'])
assert.equal(typeof mod.apply, 'function')

const registrations = []
let fetchCalls = []
let refreshCalls = 0
let sessionsSnapshot = { phase: 'pending', byId: {} }
const opened = []
fetchImpl = async (url, init) => {
  fetchCalls.push({ url, init })
  return { ok: true, json: async () => ({ chatSessionId: 'session-ria-test' }) }
}
const ctx = {
  slots: {
    inject(name, register) {
      assert.ok(name === 'main' || name === 'sidebar.panellist', 'unexpected slot ' + name)
      return register()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
  sessions: {
    list: { getSnapshot: () => sessionsSnapshot },
    async refresh() {
      refreshCalls += 1
      sessionsSnapshot = { phase: 'ready', byId: { 'session-ria-test': { id: 'session-ria-test' } } }
    },
  },
  uiWorkspace: {
    openSession(sessionId) { opened.push(sessionId) },
  },
}
mod.apply(ctx)

const mainRegs = registrations.filter(entry => entry.options.name === 'main')
const sideRegs = registrations.filter(entry => entry.options.name === 'sidebar.panellist')
assert.equal(mainRegs.length, 3, 'chat, dashboard and settings main panels must be registered')
assert.equal(sideRegs.length, 3, 'chat, dashboard and settings sidebar entries must be registered')
assert.deepEqual(mainRegs.map(entry => entry.options.key).sort(), ['ria', 'ria-dashboard', 'ria-settings'])
const mainReg = mainRegs.find(entry => entry.options.key === 'ria')
const sideReg = sideRegs.find(entry => entry.options.id === 'ria')
const dashboardSideReg = sideRegs.find(entry => entry.options.id === 'ria-dashboard')
const settingsSideReg = sideRegs.find(entry => entry.options.id === 'ria-settings')
assert.ok(mainReg, 'the Ria main panel must be registered')
assert.equal(mainReg.options.key, 'ria')
assert.ok(sideReg, 'the Ria sidebar entry must be registered')
assert.equal(sideReg.options.id, 'ria')
assert.equal(sideReg.options.order, 100)
assert.equal(sideReg.options.label(), '阿汐・Ria')
assert.ok(dashboardSideReg, 'the Ria dashboard sidebar entry must be registered')
assert.equal(dashboardSideReg.options.order, 101)
assert.equal(dashboardSideReg.options.label(), 'Ria 看板')
assert.ok(settingsSideReg, 'the Ria settings sidebar entry must be registered')
assert.equal(settingsSideReg.options.order, 102)
assert.equal(settingsSideReg.options.label(), 'Ria 设置')
for (const entry of [dashboardSideReg, settingsSideReg]) {
  const tree = entry.component({ size: 18, active: false })
  const content = tree.type(tree.props)
  assert.equal(content.type, 'span')
  const iconTree = content.children[0]
  const icon = iconTree.type(iconTree.props)
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 18)
}

// The sidebar entry renders the legacy Ria icon inside the slot's square.
const sideTree = sideReg.component({ size: 18, active: false })
const sideContent = sideTree.type(sideTree.props)
assert.equal(sideContent.type, 'span')
const iconTree = sideContent.children[0]
const icon = iconTree.type(iconTree.props)
assert.equal(icon.type, 'svg')
assert.equal(icon.props.width, 18)
const docsIcon = readFileSync(join(root, 'docs', 'icon.svg'), 'utf8')
const docsPath = /d="([^"]+)"/.exec(docsIcon)?.[1]
assert.ok(docsPath, 'docs/icon.svg must carry the Ria mark path')
assert.equal(icon.children[0].props.d, docsPath)

// Selecting the panel mounts the Launcher: ensure -> refresh -> openSession.
react.resetHooks()
const mainTree = mainReg.component({})
const launcherTree = mainTree.type(mainTree.props)
assert.equal(launcherTree.children[0], '正在打开阿汐・Ria…')
await new Promise(resolve => setImmediate(resolve))
assert.equal(fetchCalls.length, 1)
assert.equal(fetchCalls[0].url, '/plugins/dsh-ria/api/chat/ensure')
assert.equal(fetchCalls[0].init.method, 'POST')
assert.equal(fetchCalls[0].init.credentials, 'same-origin')
assert.equal(fetchCalls[0].init.headers['x-dsh-ria'], '1')
assert.equal(refreshCalls, 1)
assert.deepEqual(opened, ['session-ria-test'])

console.log('client sidebar entry ok')
