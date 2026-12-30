import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const root = fileURLToPath(new URL("../..", import.meta.url))
const source = readFileSync(join(root, "dist", "client.js"), "utf8")
const API = "/plugins/dsh-ria/api"

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function sameDeps(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (!Object.is(left[index], right[index])) return false
  }
  return true
}

function createMiniReact() {
  const stateSlots = []
  const refSlots = []
  const effectSlots = []
  let hookIndex = 0
  let rendering = false
  let dirty = false
  let mounted = false
  let Component = null
  let props = null
  let tree = null
  let effectCandidates = []

  const React = {
    createElement(type, elementProps, ...children) {
      return { type, props: elementProps ?? {}, children }
    },
    useState(initial) {
      const index = hookIndex
      hookIndex += 1
      if (!(index in stateSlots)) stateSlots[index] = typeof initial === "function" ? initial() : initial
      const setState = next => {
        const value = typeof next === "function" ? next(stateSlots[index]) : next
        if (Object.is(value, stateSlots[index])) return
        stateSlots[index] = value
        if (!mounted) return
        if (rendering) dirty = true
        else render()
      }
      return [stateSlots[index], setState]
    },
    useEffect(effect, deps) {
      const index = hookIndex
      hookIndex += 1
      effectCandidates.push({ index, effect, deps })
    },
    useRef(initial) {
      const index = hookIndex
      hookIndex += 1
      if (!(index in refSlots)) refSlots[index] = { current: initial }
      return refSlots[index]
    },
  }

  function render() {
    if (!Component) return
    rendering = true
    dirty = false
    hookIndex = 0
    effectCandidates = []
    tree = Component(props)
    const candidates = effectCandidates.slice()
    for (const candidate of candidates) {
      const previous = effectSlots[candidate.index]
      const changed = previous === undefined || candidate.deps === undefined || !sameDeps(previous.deps, candidate.deps)
      if (!changed) continue
      if (previous && typeof previous.cleanup === "function") {
        try { previous.cleanup() } catch { /* ignore */ }
      }
      const result = candidate.effect()
      effectSlots[candidate.index] = { deps: candidate.deps, cleanup: typeof result === "function" ? result : null }
    }
    rendering = false
    if (dirty) {
      dirty = false
      render()
    }
  }

  function cleanupAll() {
    for (const slot of effectSlots) {
      if (slot && typeof slot.cleanup === "function") {
        try { slot.cleanup() } catch { /* ignore */ }
      }
    }
  }

  return {
    React,
    mount(component, initialProps = {}) {
      Component = component
      props = initialProps
      mounted = true
      render()
      return {
        tree: () => tree,
        async flush() {
          for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
        },
        unmount() {
          mounted = false
          cleanupAll()
          Component = null
          props = null
          tree = null
          stateSlots.length = 0
          refSlots.length = 0
          effectSlots.length = 0
          effectCandidates = []
          hookIndex = 0
          rendering = false
          dirty = false
        },
      }
    },
  }
}

function loadClient() {
  let loaded
  let fetchImpl = async () => { throw new Error("fetch not stubbed") }
  const timers = new Map()
  let timerSeq = 1
  const keyListeners = new Map()
  const document = {
    addEventListener(type, listener) {
      const list = keyListeners.get(type) ?? []
      list.push(listener)
      keyListeners.set(type, list)
    },
    removeEventListener(type, listener) {
      const list = keyListeners.get(type)
      if (!list) return
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    },
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load(entry) { loaded = entry } },
      setTimeout(callback, delay) {
        const id = timerSeq
        timerSeq += 1
        timers.set(id, { callback, delay })
        return id
      },
      clearTimeout(id) { timers.delete(id) },
    },
    console: { error() {} },
    fetch: (...args) => fetchImpl(...args),
    document,
  }
  vm.runInNewContext(source, sandbox, { filename: "dist/client.js" })
  const mini = createMiniReact()
  const mod = loaded.factory(id => {
    if (id === "react") return mini.React
    throw new Error("unexpected client import: " + id)
  })
  const registrations = []
  const settingsNavCalls = []
  const ctx = {
    slots: {
      inject(_name, register) { return register() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    sessions: {},
    uiWorkspace: {},
    settingsNavigation: {
      open(target) { settingsNavCalls.push(target) },
    },
  }
  mod.apply(ctx)
  return {
    registrations,
    settingsNavCalls,
    mini,
    timers,
    setFetch(impl) { fetchImpl = impl },
    dispatchKey(key) {
      for (const listener of [...(keyListeners.get("keydown") ?? [])]) listener({ key })
    },
    async flush() {
      for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
    },
  }
}

function registrationOf(client, name, id) {
  const registration = client.registrations.find(entry => entry.options.name === name && entry.options.id === id)
  assert.ok(registration, "missing registration " + name + ":" + id)
  return registration
}

function settingsPage(client) {
  const registration = registrationOf(client, "settings.section", "ria")
  const element = registration.component({ id: "ria", close() {} })
  return { Page: element.type, props: element.props }
}

async function mountRiaDashboard(client) {
  const header = registrationOf(client, "conversation.session.header.actions", "ria-chat-actions")
  const headerElement = header.component({ sessionId: "session-ria-test" })
  const headerMounted = client.mini.mount(headerElement.type, headerElement.props)
  await client.flush()
  button(headerMounted.tree(), "open-dashboard").props.onClick()
  headerMounted.unmount()
  const overlay = registrationOf(client, "shell.overlay", "ria-dashboard")
  const overlayElement = overlay.component({})
  return client.mini.mount(overlayElement.type, overlayElement.props)
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === "boolean") return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node === "string" || typeof node === "number") {
    visit(null, String(node))
    return
  }
  if (typeof node.type === "function") {
    walk(node.type({ ...node.props, children: node.children }), visit)
    return
  }
  visit(node, undefined)
  for (const child of node.children ?? []) walk(child, visit)
}

function textOf(node) {
  const parts = []
  walk(node, (_element, text) => {
    if (text !== undefined && text.length > 0) parts.push(text)
  })
  return parts.join(" ")
}

function findElement(tree, predicate) {
  let found = null
  walk(tree, element => {
    if (found === null && element !== null && predicate(element)) found = element
  })
  return found
}

function button(tree, action, channel) {
  const found = findElement(tree, element =>
    element.type === "button"
    && element.props["data-action"] === action
    && (channel === undefined || element.props["data-channel"] === channel))
  assert.ok(found, "missing button " + action + " " + (channel || ""))
  return found
}

function field(tree, name) {
  const found = findElement(tree, element => element.props && element.props["data-field"] === name)
  assert.ok(found, "missing field " + name)
  return found
}

function response(body, ok = true, status = 200) {
  return { ok, status, json: async () => body }
}

function sampleDashboard() {
  return {
    workspaces: { total: 1, items: [{ workspaceId: "W-dash", name: "Sample Workspace", driverId: "dsh", cwd: "/tmp/sample", kind: "project", profileStatus: "ready", activeProfileTicketId: null, onboardedAt: 1000, updatedAt: 1000, overviewPreview: "Sample overview" }] },
    sessions: { total: 1, enrolled: 1, items: [{ executorId: "exec-dash", driverId: "dsh", title: "Sample Session", cwd: "/tmp/sample", mode: "observe", archived: false, enrolled: true, workspaceId: "W-dash", profiledAt: null, tags: ["backend"], updatedAt: 1000 }] },
    tickets: { total: 1, counts: { open: 0, running: 1, blocked: 0, done: 0, failed: 0, cancelled: 0 }, recent: [{ ticketId: "T-dash", topicId: "topic-1", goalPreview: "Sample Ticket", status: "running", inspector: false, executorId: "exec-dash", needsReview: false, resolutionOutcome: null, createdAt: 900, updatedAt: 1000 }] },
    topics: { total: 1, items: [{ topicId: "topic-1", title: "Sample Topic", ticketCount: 1, updatedAt: 1000 }] },
    plans: { total: 1, items: [{ planId: "P-dash", displayTitle: "Sample Plan", notesPreview: "Plan note", status: "active", triggerKind: null, ticketCount: 1, updatedAt: 1000 }] },
    cognitions: { total: 1, active: 1, pendingReview: 0, important: 1, items: [{ cognitionId: "C-dash", scope: "global", kind: "rule", source: "user", status: "active", important: true, title: "Sample Memory", updatedAt: 1000 }] },
  }
}

function sampleSettings() {
  return {
    observeAutoApprove: false,
    approvalPolicy: "default",
    contextAssist: false,
    allowHighRiskSessionOps: false,
    style: { enabled: false, preset: "warm", custom: "" },
    reflection: {
      enabled: false, cadence: "daily", time: "09:00", weekday: 1,
      audit: { experiences: "review", cognitionMaintenance: "suggest", checkSystemHealth: true, includeDevSuggestions: true, notifyChat: "always", archiveReport: true },
    },
    channels: { maxChars: 2000, paused: false },
    logRetentionDays: 90,
  }
}

function sampleChannels() {
  return [
    { channelId: "wechat-claw", phase: "stopped", connected: false, loggedIn: false, paused: false, updatedAt: 1000 },
    { channelId: "qq-bot", phase: "stopped", connected: false, loggedIn: false, paused: true, updatedAt: 1000 },
  ]
}

function mergePatch(target, patch) {
  for (const key of Object.keys(patch)) {
    const value = patch[key]
    if (value && typeof value === "object" && !Array.isArray(value)) {
      target[key] = mergePatch(target[key] || {}, value)
    } else {
      target[key] = value
    }
  }
  return target
}

function makeSettingsFetch(state) {
  return async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    const path = url.slice(API.length)
    const body = init.body === undefined ? undefined : JSON.parse(init.body)
    state.calls.push({ path, method, headers: init.headers || {}, body })
    if (path === "/settings" && method === "GET") return response(clone(state.settings))
    if (path === "/settings" && method === "PATCH") {
      if (state.failSettingsSave) return response({ error: "设置保存失败" }, false, 400)
      state.settings = mergePatch(clone(state.settings), body)
      return response(clone(state.settings))
    }
    if (path === "/channels" && method === "GET") return response({ channels: clone(state.channels) })
    if (path === "/channels/wechat-claw/pause" && method === "POST") {
      state.channels = state.channels.map(channel => channel.channelId === "wechat-claw" ? { ...channel, paused: body.paused } : channel)
      return response(clone(state.channels[0]))
    }
    if (path === "/channels/wechat-claw/login" && method === "POST") {
      return response({ channelId: "wechat-claw", phase: "pending", qrDataUrl: "data:image/png;base64,AA", message: "请扫码" })
    }
    if (path === "/channels/wechat-claw/login/poll" && method === "POST") {
      return response({ channelId: "wechat-claw", phase: "confirmed" })
    }
    if (path === "/channels/wechat-claw/logout" && method === "POST") return response({ ok: true })
    if (path === "/channels/qq-bot/reconnect" && method === "POST") return response({ ok: true })
    throw new Error("unexpected fetch " + method + " " + path)
  }
}

// 1. Dashboard renders the read-only aggregate returned by GET /dashboard.
{
  const client = loadClient()
  const calls = []
  client.setFetch(async (url, init = {}) => {
    calls.push({ url, method: (init.method || "GET").toUpperCase() })
    if (url.endsWith("/chat/session")) return response({ chatSessionId: "session-ria-test" })
    return response(sampleDashboard())
  })
  const mounted = await mountRiaDashboard(client)
  assert.match(textOf(mounted.tree()), /正在加载看板/)
  await client.flush()
  const text = textOf(mounted.tree())
  assert.match(text, /Ria 看板/)
  assert.match(text, /最近工单/)
  assert.match(text, /Sample Workspace/)
  assert.match(text, /Sample Session/)
  assert.match(text, /Sample Ticket/)
  assert.match(text, /Sample Topic/)
  assert.match(text, /Sample Plan/)
  assert.match(text, /Sample Memory/)
  assert.match(text, /重要/)
  assert.ok(calls.some(call => call.url === API + "/chat/session" && call.method === "GET"))
  const dashboardCall = calls.find(call => call.url === API + "/dashboard")
  assert.ok(dashboardCall)
  assert.equal(dashboardCall.method, "GET")
  const dashboardPage = findElement(mounted.tree(), element => element.props && element.props["data-ria-dashboard-page"] === "1")
  assert.ok(dashboardPage)
  assert.equal(dashboardPage.props.style.overflowY, "auto")
  assert.equal(dashboardPage.props.style.minHeight, 0)
  assert.equal(dashboardPage.props.style.height, "100%")
  assert.equal(dashboardPage.props.style.width, "100%")
  assert.equal(dashboardPage.props.style.boxSizing, "border-box")
  let resolveRefresh
  client.setFetch(async url => {
    if (url.endsWith("/chat/session")) return response({ chatSessionId: "session-ria-test" })
    if (url.endsWith("/dashboard")) {
      return new Promise(resolve => {
        resolveRefresh = () => resolve(response(sampleDashboard()))
      })
    }
    throw new Error("unexpected fetch " + url)
  })
  button(mounted.tree(), "refresh-dashboard").props.onClick()
  await client.flush()
  assert.match(textOf(mounted.tree()), /最近工单/, "refresh must keep the previous dashboard visible")
  assert.ok(resolveRefresh)
  resolveRefresh()
  await client.flush()
  assert.match(textOf(mounted.tree()), /Sample Ticket/)
  mounted.unmount()
}

// 2. Dashboard surfaces fetch errors and offers retry.
{
  const client = loadClient()
  client.setFetch(async url => {
    if (url.endsWith("/chat/session")) return response({ chatSessionId: "session-ria-test" })
    return response({ error: "看板加载失败" }, false, 500)
  })
  const mounted = await mountRiaDashboard(client)
  await client.flush()
  const text = textOf(mounted.tree())
  assert.match(text, /看板加载失败/)
  assert.match(text, /重试/)
  mounted.unmount()
}

// 3. Settings load, diff-save, error feedback, and channel operations.
{
  const client = loadClient()
  const state = { settings: sampleSettings(), channels: sampleChannels(), calls: [], failSettingsSave: false }
  client.setFetch(makeSettingsFetch(state))
  const page = settingsPage(client)
  const mounted = client.mini.mount(page.Page, page.props)
  assert.match(textOf(mounted.tree()), /正在加载设置/)
  assert.equal(mounted.tree().props["data-ria-settings-page"], "1")
  assert.equal(mounted.tree().props.style.overflowY, "auto")
  assert.equal(mounted.tree().props.style.minHeight, 0)
  await client.flush()
  let text = textOf(mounted.tree())
  assert.match(text, /Ria 设置/)
  assert.match(text, /基础设置/)
  assert.match(text, /通道管理/)
  assert.match(text, /微信 Claw/)
  assert.match(text, /QQ 机器人/)
  assert.match(text, /推送已暂停/)
  assert.ok(state.calls.some(call => call.path === "/settings" && call.method === "GET"))
  assert.ok(state.calls.some(call => call.path === "/channels" && call.method === "GET"))

  field(mounted.tree(), "observeAutoApprove").props.onChange({ target: { checked: true } })
  field(mounted.tree(), "logRetentionDays").props.onChange({ target: { value: "120" } })
  field(mounted.tree(), "style.custom").props.onChange({ target: { value: "稳重" } })
  button(mounted.tree(), "save-settings").props.onClick()
  await client.flush()
  const patchCall = state.calls.find(call => call.path === "/settings" && call.method === "PATCH")
  assert.ok(patchCall)
  assert.deepEqual(Object.keys(patchCall.body).sort(), ["logRetentionDays", "observeAutoApprove", "style"])
  assert.equal(patchCall.body.observeAutoApprove, true)
  assert.equal(patchCall.body.logRetentionDays, 120)
  assert.equal(patchCall.body.style.custom, "稳重")
  assert.equal(patchCall.headers["x-dsh-ria"], "1")
  assert.equal(patchCall.headers["content-type"], "application/json")
  assert.equal(field(mounted.tree(), "observeAutoApprove").props.checked, true)
  assert.match(textOf(mounted.tree()), /设置已保存/)
  field(mounted.tree(), "logRetentionDays").props.onChange({ target: { value: "" } })
  assert.equal(field(mounted.tree(), "logRetentionDays").props.value, 120, "clearing a number input must not coerce it to 0")

  state.failSettingsSave = true
  field(mounted.tree(), "style.custom").props.onChange({ target: { value: "失败" } })
  button(mounted.tree(), "save-settings").props.onClick()
  await client.flush()
  text = textOf(mounted.tree())
  assert.match(text, /设置保存失败/)
  assert.equal(field(mounted.tree(), "style.custom").props.value, "失败")

  button(mounted.tree(), "pause", "wechat-claw").props.onClick()
  await client.flush()
  const pauseCall = state.calls.find(call => call.path === "/channels/wechat-claw/pause" && call.method === "POST")
  assert.ok(pauseCall)
  assert.deepEqual(pauseCall.body, { paused: true })
  assert.ok(button(mounted.tree(), "resume", "wechat-claw"))

  button(mounted.tree(), "login", "wechat-claw").props.onClick()
  await client.flush()
  const qr = findElement(mounted.tree(), element => element.type === "img" && element.props.alt === "登录二维码")
  assert.ok(qr)
  assert.equal(qr.props.src, "data:image/png;base64,AA")
  assert.equal(client.timers.size, 0, "waiting login must not schedule automatic polling")
  button(mounted.tree(), "poll-login", "wechat-claw").props.onClick()
  await client.flush()
  assert.ok(state.calls.some(call => call.path === "/channels/wechat-claw/login/poll" && call.method === "POST"))
  assert.match(textOf(mounted.tree()), /通道登录成功/)
  assert.equal(client.timers.size, 0)

  button(mounted.tree(), "logout", "wechat-claw").props.onClick()
  await client.flush()
  assert.ok(state.calls.some(call => call.path === "/channels/wechat-claw/logout" && call.method === "POST"))
  assert.equal(findElement(mounted.tree(), element => element.type === "img" && element.props.alt === "登录二维码"), null)

  button(mounted.tree(), "reconnect", "qq-bot").props.onClick()
  await client.flush()
  assert.ok(state.calls.some(call => call.path === "/channels/qq-bot/reconnect" && call.method === "POST"))
  mounted.unmount()
}

// 4. Only the Ria Chat header exposes dashboard/settings chips; settings opens
// the DSH settings section and the dashboard opens/closes through the shell overlay.
{
  const client = loadClient()
  const calls = []
  client.setFetch(async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    calls.push({ url, method })
    if (url.endsWith("/chat/session")) return response({ chatSessionId: "session-ria-test" })
    if (url.endsWith("/dashboard")) return response(sampleDashboard())
    throw new Error("unexpected fetch " + method + " " + url)
  })
  const header = registrationOf(client, "conversation.session.header.actions", "ria-chat-actions")

  const otherElement = header.component({ sessionId: "session-other" })
  const otherMounted = client.mini.mount(otherElement.type, otherElement.props)
  await client.flush()
  assert.equal(findElement(otherMounted.tree(), element =>
    element.props && (element.props["data-action"] === "open-dashboard" || element.props["data-action"] === "open-settings")), null)
  otherMounted.unmount()

  const riaElement = header.component({ sessionId: "session-ria-test" })
  const riaMounted = client.mini.mount(riaElement.type, riaElement.props)
  await client.flush()
  const actions = findElement(riaMounted.tree(), element => element.props && element.props["data-ria-chat-actions"] === "1")
  assert.ok(actions)
  button(riaMounted.tree(), "open-settings").props.onClick()
  assert.equal(client.settingsNavCalls.length, 1)
  assert.equal(client.settingsNavCalls[0].section, "ria")
  button(riaMounted.tree(), "open-dashboard").props.onClick()
  riaMounted.unmount()

  const overlay = registrationOf(client, "shell.overlay", "ria-dashboard")
  const overlayElement = overlay.component({})
  const dashboardMounted = client.mini.mount(overlayElement.type, overlayElement.props)
  assert.match(textOf(dashboardMounted.tree()), /正在加载看板/)
  await client.flush()
  assert.match(textOf(dashboardMounted.tree()), /Ria 看板/)
  assert.ok(calls.some(call => call.url === API + "/dashboard" && call.method === "GET"))
  button(dashboardMounted.tree(), "close-dashboard").props.onClick()
  await client.flush()
  assert.equal(textOf(dashboardMounted.tree()), "")
  dashboardMounted.unmount()

  const reopenedHeader = header.component({ sessionId: "session-ria-test" })
  const reopenedHeaderMounted = client.mini.mount(reopenedHeader.type, reopenedHeader.props)
  await client.flush()
  button(reopenedHeaderMounted.tree(), "open-dashboard").props.onClick()
  reopenedHeaderMounted.unmount()
  const reopenedOverlay = overlay.component({})
  const reopenedDashboard = client.mini.mount(reopenedOverlay.type, reopenedOverlay.props)
  await client.flush()
  assert.match(textOf(reopenedDashboard.tree()), /Sample Ticket/)
  client.dispatchKey("Escape")
  await client.flush()
  assert.equal(textOf(reopenedDashboard.tree()), "")
  reopenedDashboard.unmount()
}

// 5. Concurrent channel actions keep independent busy keys instead of overwriting one string.
{
  const client = loadClient()
  let resolvePause
  let resolveReconnect
  client.setFetch(async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    const path = url.slice(API.length)
    if (path === "/settings" && method === "GET") return response(clone(sampleSettings()))
    if (path === "/channels" && method === "GET") return response({ channels: clone(sampleChannels()) })
    if (path === "/channels/wechat-claw/pause" && method === "POST") {
      return new Promise(resolve => { resolvePause = () => resolve(response({ ok: true })) })
    }
    if (path === "/channels/qq-bot/reconnect" && method === "POST") {
      return new Promise(resolve => { resolveReconnect = () => resolve(response({ ok: true })) })
    }
    throw new Error("unexpected fetch " + method + " " + path)
  })
  const page = settingsPage(client)
  const mounted = client.mini.mount(page.Page, page.props)
  await client.flush()
  button(mounted.tree(), "pause", "wechat-claw").props.onClick()
  await client.flush()
  assert.equal(button(mounted.tree(), "pause", "wechat-claw").props.disabled, true)
  button(mounted.tree(), "reconnect", "qq-bot").props.onClick()
  await client.flush()
  assert.equal(button(mounted.tree(), "pause", "wechat-claw").props.disabled, true, "QQ action must not unlock in-flight WeChat action")
  assert.equal(button(mounted.tree(), "reconnect", "qq-bot").props.disabled, true)
  assert.ok(resolveReconnect)
  resolveReconnect()
  await client.flush()
  assert.equal(button(mounted.tree(), "pause", "wechat-claw").props.disabled, true, "finishing QQ must not unlock WeChat")
  assert.ok(resolvePause)
  resolvePause()
  await client.flush()
  assert.equal(button(mounted.tree(), "pause", "wechat-claw").props.disabled, false)
  mounted.unmount()
}

// 6. A late login poll response cannot overwrite logout or restart automatic polling.
{
  const client = loadClient()
  let resolvePoll
  client.setFetch(async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    const path = url.slice(API.length)
    if (path === "/settings" && method === "GET") return response(clone(sampleSettings()))
    if (path === "/channels" && method === "GET") return response({ channels: clone(sampleChannels()) })
    if (path === "/channels/wechat-claw/login" && method === "POST") {
      return response({ channelId: "wechat-claw", phase: "pending", qrDataUrl: "data:image/png;base64,AA", message: "请扫码" })
    }
    if (path === "/channels/wechat-claw/login/poll" && method === "POST") {
      return new Promise(resolve => {
        resolvePoll = () => resolve(response({ channelId: "wechat-claw", phase: "pending", qrDataUrl: "data:image/png;base64,BB", message: "仍待扫码" }))
      })
    }
    if (path === "/channels/wechat-claw/logout" && method === "POST") return response({ ok: true })
    throw new Error("unexpected fetch " + method + " " + path)
  })
  const page = settingsPage(client)
  const mounted = client.mini.mount(page.Page, page.props)
  await client.flush()
  button(mounted.tree(), "login", "wechat-claw").props.onClick()
  await client.flush()
  assert.equal(client.timers.size, 0)
  button(mounted.tree(), "poll-login", "wechat-claw").props.onClick()
  await client.flush()
  assert.ok(resolvePoll)
  assert.equal(button(mounted.tree(), "logout", "wechat-claw").props.disabled, false, "poll must not block logout")
  button(mounted.tree(), "logout", "wechat-claw").props.onClick()
  await client.flush()
  assert.equal(findElement(mounted.tree(), element => element.type === "img" && element.props.alt === "登录二维码"), null)
  resolvePoll()
  await client.flush()
  assert.equal(findElement(mounted.tree(), element => element.type === "img" && element.props.alt === "登录二维码"), null)
  assert.equal(client.timers.size, 0, "late poll response must not restart polling")
  mounted.unmount()
}

console.log("client dashboard/settings/channels ok")
