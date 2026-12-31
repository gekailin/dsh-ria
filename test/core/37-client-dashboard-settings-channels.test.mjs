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

// Minimal DOM for the sidebar-row chip injection. It supports the exact
// selectors/operations client.js uses: querySelector/closest for the row
// title/trailing spans, append/insert/remove, event listeners and observers.
function createFakeDom() {
  const observers = []

  function matches(element, selector) {
    if (selector === "button") return element.tagName === "BUTTON"
    const contains = /^\[([a-zA-Z0-9_-]+)\*=(?:"([^"]*)"|'([^']*)'|([^\]]+))\]$/.exec(selector)
    if (contains) {
      const value = contains[2] ?? contains[3] ?? contains[4]
      return String(element.getAttribute(contains[1]) ?? "").includes(value)
    }
    const equals = /^\[([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\]]+))\]$/.exec(selector)
    if (equals) {
      const value = equals[2] ?? equals[3] ?? equals[4]
      return String(element.getAttribute(equals[1]) ?? "") === value
    }
    return false
  }

  class FakeElement {
    constructor(tag, namespaceURI = null) {
      this.tagName = String(tag).toUpperCase()
      this.namespaceURI = namespaceURI
      this.attributes = new Map()
      this.children = []
      this.parentElement = null
      this.style = {}
      this.listeners = new Map()
      this.textContent = ""
      this.title = ""
    }
    get nextElementSibling() {
      if (!this.parentElement) return null
      const siblings = this.parentElement.children
      const index = siblings.indexOf(this)
      return index >= 0 ? siblings[index + 1] ?? null : null
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)) }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      this.children.push(child)
      return child
    }
    insertBefore(child, before) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      const index = before === null ? -1 : this.children.indexOf(before)
      if (index < 0) this.children.push(child)
      else this.children.splice(index, 0, child)
      return child
    }
    removeChild(child) {
      const index = this.children.indexOf(child)
      if (index >= 0) {
        this.children.splice(index, 1)
        child.parentElement = null
      }
      return child
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this)
    }
    addEventListener(type, listener) {
      const list = this.listeners.get(type) ?? []
      list.push(listener)
      this.listeners.set(type, list)
    }
    removeEventListener(type, listener) {
      const list = this.listeners.get(type)
      if (!list) return
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    }
    dispatch(type, event = {}) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
    }
    matches(selector) { return matches(this, selector) }
    closest(selector) {
      let node = this
      while (node) {
        if (node.matches(selector)) return node
        node = node.parentElement
      }
      return null
    }
    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches(selector)) return child
        const found = child.querySelector(selector)
        if (found) return found
      }
      return null
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.target = null
      this.disconnected = false
      observers.push(this)
    }
    observe(target, options) {
      this.target = target
      this.options = options
    }
    disconnect() { this.disconnected = true }
    trigger() { if (!this.disconnected) this.callback([]) }
  }

  const document = {
    createElement(tag) { return new FakeElement(tag) },
    createElementNS(namespaceURI, tag) { return new FakeElement(tag, namespaceURI) },
  }

  return { document, MutationObserver: FakeMutationObserver, observers }
}

function createMiniReact(options = {}) {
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
    if (typeof options.bindRefs === "function") options.bindRefs(tree)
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

function createFakeSidebar(document) {
  const entry = document.createElement("div")
  entry.setAttribute("class", "aa_panelEntry")
  const row = document.createElement("button")
  row.setAttribute("class", "aa_panelRow")
  entry.appendChild(row)
  const glyph = document.createElement("span")
  glyph.setAttribute("class", "aa_panelGlyph")
  row.appendChild(glyph)
  const title = document.createElement("span")
  title.setAttribute("class", "aa_panelTitle")
  title.textContent = "阿汐・Ria"
  row.appendChild(title)
  const trailing = document.createElement("span")
  trailing.setAttribute("class", "aa_panelTrailing")
  trailing.style.marginLeft = "auto"
  row.appendChild(trailing)
  const unpin = document.createElement("button")
  unpin.setAttribute("class", "aa_panelUnpin")
  entry.appendChild(unpin)
  return {
    entry,
    row,
    glyph,
    title,
    trailing,
    unpin,
    group() {
      return row.children.find(child => child.getAttribute("data-ria-chip-group") === "1") ?? null
    },
    chip(action) {
      const group = this.group()
      if (!group) return null
      return group.children.find(child => child.getAttribute("data-action") === action) ?? null
    },
  }
}

function loadClient(options = {}) {
  let loaded
  let fetchImpl = async () => { throw new Error("fetch not stubbed") }
  const timers = new Map()
  let timerSeq = 1
  const keyListeners = new Map()
  const fakeDom = createFakeDom()
  const document = fakeDom.document
  document.addEventListener = function (type, listener) {
    const list = keyListeners.get(type) ?? []
    list.push(listener)
    keyListeners.set(type, list)
  }
  document.removeEventListener = function (type, listener) {
    const list = keyListeners.get(type)
    if (!list) return
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
  }
  const sidebar = options.sidebar ? createFakeSidebar(document) : null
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
    MutationObserver: fakeDom.MutationObserver,
  }
  vm.runInNewContext(source, sandbox, { filename: "dist/client.js" })
  const mini = createMiniReact({
    bindRefs(tree) {
      if (!sidebar) return
      if (tree && tree.props && tree.props.ref && typeof tree.props.ref === "object") {
        tree.props.ref.current = sidebar.glyph
      }
    },
  })
  const mod = loaded.factory(id => {
    if (id === "react") return mini.React
    throw new Error("unexpected client import: " + id)
  })
  const registrations = []
  const settingsNavCalls = []
  const sessionOpened = []
  const sessionRefreshCalls = []
  const settingsNavigation = {
    open(target) { settingsNavCalls.push(target) },
  }
  const ctx = {
    slots: {
      inject(_name, register) { return register() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    sessions: {
      list: { getSnapshot: () => ({ phase: "ready", byId: { "session-ria-test": { id: "session-ria-test" } } }) },
      async refresh() { sessionRefreshCalls.push("refresh") },
    },
    uiWorkspace: {
      openSession(sessionId) { sessionOpened.push(sessionId) },
    },
    // Cordis rejects a direct property read without declaring it in inject;
    // the inject-free accessor is ctx.get(). Keep the mock equally strict so a
    // regression back to ctx.settingsNavigation fails here.
    get(name) {
      if (name === "settingsNavigation") return settingsNavigation
      return undefined
    },
    get settingsNavigation() {
      throw new Error('cannot get property "settingsNavigation" without inject')
    },
  }
  mod.apply(ctx)
  return {
    ctx,
    registrations,
    settingsNavCalls,
    sessionOpened,
    sessionRefreshCalls,
    mini,
    timers,
    sidebar,
    observers: fakeDom.observers,
    setFetch(impl) { fetchImpl = impl },
    triggerSidebarMutation() {
      for (const observer of fakeDom.observers) observer.trigger()
    },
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
  const main = registrationOf(client, "main", undefined)
  const element = main.component({})
  return client.mini.mount(element.type, element.props)
}

function mountSidebarEntry(client) {
  const side = registrationOf(client, "sidebar.panellist", "ria")
  const entry = side.component({ size: 18, active: false })
  return client.mini.mount(entry.type, entry.props)
}

function clickSidebarChip(client, action) {
  const chip = client.sidebar.chip(action)
  assert.ok(chip, "missing sidebar chip " + action)
  const event = { prevented: false, stopped: false }
  chip.dispatch("click", {
    preventDefault() { event.prevented = true },
    stopPropagation() { event.stopped = true },
  })
  return event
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

function sampleTicketDetail() {
  return {
    ticketId: "T-dash",
    topicId: "topic-1",
    topicTitle: "Sample Topic",
    goal: "Sample Ticket Goal",
    acceptance: "Sample Acceptance",
    status: "done",
    version: 4,
    origin: "ria",
    driverId: "dsh",
    workspaceCwd: "/tmp/sample",
    workspaceName: "Sample Workspace",
    accessMode: "write",
    inspector: false,
    planId: "P-dash",
    planTitle: "Sample Plan",
    planNotes: "Plan note",
    executorId: "exec-dash",
    preferredExecutorId: "exec-dash",
    latestReply: "sample reply",
    resolution: { outcome: "done", summary: "query done", reason: null, deliverables: ["/tmp/sample/out.txt"] },
    blockerCode: null,
    blockerMessage: null,
    retryNote: null,
    reviewedAt: 1100,
    reviewedBy: "user",
    finishedAt: 1000,
    createdAt: 900,
    updatedAt: 1000,
    attemptCount: 1,
    attempts: [{
      attemptNo: 1,
      executorId: "exec-dash",
      trigger: "initial",
      startedAt: 900,
      finishedAt: 1000,
      outcome: "done",
      error: "attempt error",
      summary: "attempt summary",
    }],
  }
}

function sampleTicketLog() {
  return {
    ticketId: "T-dash",
    total: 2,
    truncated: false,
    events: [
      { seq: 1, type: "ticket.created", actor: "ria", at: 900, summary: "创建工单 · driver=dsh" },
      { seq: 2, type: "ticket.settled", actor: "system", at: 1000, summary: "结算为 done · 摘要：query done" },
    ],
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
  const client = loadClient({ sidebar: true })
  const calls = []
  client.setFetch(async (url, init = {}) => {
    calls.push({ url, method: (init.method || "GET").toUpperCase() })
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
  assert.equal(calls.some(call => call.url === API + "/chat/session"), false,
    "sidebar chips must not depend on the current Chat session")
  assert.equal(calls.some(call => call.url === API + "/chat/ensure"), false,
    "opening the dashboard main panel must not ensure or open the Chat session")
  assert.equal(client.sessionOpened.length, 0)
  assert.equal(client.sessionRefreshCalls.length, 0)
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
  assert.equal(dashboardPage.props.style.maxWidth, undefined, "dashboard must fill the main content area")
  assert.equal(
    findElement(mounted.tree(), element => element.props && element.props["data-ria-dashboard-overlay"] === "1"),
    null,
    "dashboard must render in the main panel without a shell overlay",
  )
  let resolveRefresh
  client.setFetch(async url => {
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

// 1b. Clicking a ticket row opens the detail dialog; logs stay collapsed and load lazily.
{
  const client = loadClient({ sidebar: true })
  const calls = []
  client.setFetch(async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    calls.push({ url, method })
    if (url === API + "/dashboard") return response(sampleDashboard())
    if (url === API + "/dashboard/tickets/T-dash") return response(sampleTicketDetail())
    if (url === API + "/dashboard/tickets/T-dash/log") return response(sampleTicketLog())
    throw new Error("unexpected fetch " + method + " " + url)
  })
  const mounted = await mountRiaDashboard(client)
  await client.flush()
  const row = findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-row"] === "T-dash")
  assert.ok(row, "ticket rows must be selectable")
  assert.equal(row.props.tabIndex, 0)
  row.props.onClick()
  await client.flush()
  const modal = findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-detail"] === "1")
  assert.ok(modal, "ticket row click must open the detail dialog")
  assert.equal(modal.props.role, "dialog")
  assert.equal(modal.props["aria-modal"], "true")
  let text = textOf(mounted.tree())
  assert.match(text, /工单详情/)
  assert.match(text, /Sample Ticket Goal/)
  assert.match(text, /Sample Acceptance/)
  assert.match(text, /exec-dash/)
  assert.match(text, /Sample Workspace/)
  assert.match(text, /Sample Plan/)
  assert.match(text, /sample reply/)
  assert.match(text, /query done/)
  assert.match(text, /attempt error/)
  assert.equal(calls.some(call => call.url === API + "/dashboard/tickets/T-dash/log"), false,
    "ticket logs must not load until the log section is expanded")
  let toggle = button(mounted.tree(), "toggle-ticket-log")
  assert.equal(toggle.props["aria-expanded"], "false")
  assert.equal(textOf(mounted.tree()).includes("ticket.created"), false)
  toggle.props.onClick()
  await client.flush()
  assert.equal(calls.filter(call => call.url === API + "/dashboard/tickets/T-dash/log").length, 1)
  text = textOf(mounted.tree())
  assert.match(text, /ticket.created/)
  assert.match(text, /创建工单/)
  toggle = button(mounted.tree(), "toggle-ticket-log")
  assert.equal(toggle.props["aria-expanded"], "true")
  toggle.props.onClick()
  await client.flush()
  assert.equal(calls.filter(call => call.url === API + "/dashboard/tickets/T-dash/log").length, 1,
    "collapsing cached logs must not refetch")
  button(mounted.tree(), "toggle-ticket-log").props.onClick()
  await client.flush()
  assert.equal(calls.filter(call => call.url === API + "/dashboard/tickets/T-dash/log").length, 1,
    "re-expanding cached logs must not refetch")
  button(mounted.tree(), "close-ticket-detail").props.onClick()
  await client.flush()
  assert.equal(
    findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-detail"] === "1"),
    null,
  )
  // The overlay dismisses the dialog too.
  row.props.onClick()
  await client.flush()
  const overlay = findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-overlay"] === "1")
  assert.ok(overlay)
  overlay.props.onClick()
  await client.flush()
  assert.equal(
    findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-detail"] === "1"),
    null,
  )
  // Escape closes the dialog via the document keydown listener.
  row.props.onClick()
  await client.flush()
  client.dispatchKey("Escape")
  await client.flush()
  assert.equal(
    findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-detail"] === "1"),
    null,
  )
  mounted.unmount()
}

// 1c. Ticket dialog surfaces loading, retryable errors, and missing-field placeholders.
{
  const client = loadClient({ sidebar: true })
  let failDetail = true
  let failLog = true
  client.setFetch(async url => {
    if (url === API + "/dashboard") return response(sampleDashboard())
    if (url === API + "/dashboard/tickets/T-dash") {
      if (failDetail) return response({ error: "详情读取失败" }, false, 500)
      const detail = sampleTicketDetail()
      detail.acceptance = null
      detail.latestReply = null
      return response(detail)
    }
    if (url === API + "/dashboard/tickets/T-dash/log") {
      if (failLog) return response({ error: "日志读取失败" }, false, 500)
      return response(sampleTicketLog())
    }
    throw new Error("unexpected fetch " + url)
  })
  const mounted = await mountRiaDashboard(client)
  await client.flush()
  const row = findElement(mounted.tree(), element => element.props && element.props["data-ria-ticket-row"] === "T-dash")
  assert.ok(row)
  row.props.onClick()
  assert.match(textOf(mounted.tree()), /正在加载工单详情/)
  await client.flush()
  assert.match(textOf(mounted.tree()), /工单详情加载失败：详情读取失败/)
  failDetail = false
  button(mounted.tree(), "retry-ticket-detail").props.onClick()
  await client.flush()
  let text = textOf(mounted.tree())
  assert.match(text, /Sample Ticket Goal/)
  assert.match(text, /（未填写）/)
  assert.match(text, /（暂无回复）/)
  button(mounted.tree(), "toggle-ticket-log").props.onClick()
  assert.match(textOf(mounted.tree()), /正在加载日志/)
  await client.flush()
  assert.match(textOf(mounted.tree()), /日志加载失败：日志读取失败/)
  failLog = false
  button(mounted.tree(), "retry-ticket-log").props.onClick()
  await client.flush()
  assert.match(textOf(mounted.tree()), /创建工单/)
  mounted.unmount()
}

// 2. Dashboard surfaces fetch errors and offers retry.
{
  const client = loadClient({ sidebar: true })
  client.setFetch(async url => {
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

// 4. The "阿汐・Ria" main entry mounts the dashboard; its sidebar row exposes
// chat/settings chips while expanded and hides them on collapse.
{
  const client = loadClient({ sidebar: true })
  const calls = []
  let ensureCalls = 0
  client.setFetch(async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase()
    calls.push({ url, method })
    if (url.endsWith("/dashboard")) return response(sampleDashboard())
    if (url.endsWith("/chat/ensure") && method === "POST") {
      ensureCalls += 1
      return response({ chatSessionId: "session-ria-test" })
    }
    throw new Error("unexpected fetch " + method + " " + url)
  })
  assert.equal(client.registrations.some(entry => entry.options.name === "conversation.session.header.actions"), false,
    "chips must not be registered as Chat header actions")
  assert.equal(client.registrations.some(entry => entry.options.name === "shell.overlay" && entry.options.id === "ria-dashboard"), false,
    "dashboard must be a main panel, not a shell overlay")

  const dashboardMounted = await mountRiaDashboard(client)
  assert.match(textOf(dashboardMounted.tree()), /正在加载看板/)
  await client.flush()
  assert.match(textOf(dashboardMounted.tree()), /Ria 看板/)
  assert.equal(calls.some(call => call.url === API + "/dashboard" && call.method === "GET"), true)
  assert.equal(calls.some(call => call.url === API + "/chat/ensure"), false)
  dashboardMounted.unmount()

  const sidebarMounted = mountSidebarEntry(client)
  const group = client.sidebar.group()
  assert.ok(group, "chips must be injected into the expanded sidebar row")
  assert.equal(group.parentElement, client.sidebar.row)
  assert.equal(
    client.sidebar.row.children.indexOf(group),
    client.sidebar.row.children.indexOf(client.sidebar.trailing) - 1,
    "chips must sit immediately before the row trailing slot that reserves the unpin button area",
  )
  assert.match(group.style.cssText, /margin-left:auto/)
  assert.equal(
    client.sidebar.trailing.style.marginLeft,
    "0",
    "the trailing slot must yield its auto margin so it can reserve space for the unpin button",
  )
  assert.equal(
    client.sidebar.entry.children.map(child => child.getAttribute("class")).join(","),
    "aa_panelRow,aa_panelUnpin",
    "DSH's unpin button must remain a sibling after the row, not covered by chips",
  )
  client.triggerSidebarMutation()
  assert.equal(
    client.sidebar.row.children.filter(child => child.getAttribute("data-ria-chip-group") === "1").length,
    1,
    "repeated mutations must not duplicate the chip group",
  )
  // a rerender that moves our node after the trailing slot must be corrected
  client.sidebar.row.appendChild(group)
  client.triggerSidebarMutation()
  assert.equal(
    client.sidebar.row.children.indexOf(client.sidebar.group()),
    client.sidebar.row.children.indexOf(client.sidebar.trailing) - 1,
    "observer must put chips back before the unpin-reserving trailing slot",
  )
  assert.equal(client.sidebar.chip("open-dashboard"), null)
  assert.equal(group.children[0].getAttribute("data-action"), "open-chat")
  assert.equal(group.children[1].getAttribute("data-action"), "open-settings")
  assert.equal(client.sidebar.chip("open-chat").getAttribute("aria-label"), "打开 Ria 聊天")
  assert.equal(client.sidebar.chip("open-settings").getAttribute("aria-label"), "打开 Ria 设置")

  // Collapsed sidebar has no row title: remove the group, then restore it.
  client.sidebar.title.remove()
  client.triggerSidebarMutation()
  assert.equal(client.sidebar.group(), null, "collapsed sidebar must hide the chips")
  assert.equal(
    client.sidebar.trailing.style.marginLeft,
    "auto",
    "collapsed cleanup must restore DSH's trailing auto margin",
  )
  client.sidebar.row.insertBefore(client.sidebar.title, client.sidebar.trailing)
  client.triggerSidebarMutation()
  assert.ok(client.sidebar.group(), "chips return when the sidebar expands again")
  assert.equal(
    client.sidebar.row.children.indexOf(client.sidebar.group()),
    client.sidebar.row.children.indexOf(client.sidebar.trailing) - 1,
  )
  assert.equal(client.sidebar.trailing.style.marginLeft, "0")

  const settingsEvent = clickSidebarChip(client, "open-settings")
  assert.equal(settingsEvent.prevented, true)
  assert.equal(settingsEvent.stopped, true, "clicking a chip must not select the sidebar row")
  assert.equal(client.settingsNavCalls.length, 1)
  assert.equal(client.settingsNavCalls[0].section, "ria")

  // First chat click ensures the Chat id, then the unknown-session open path
  // refreshes once and retries. A concurrent click shares the in-flight open;
  // later clicks reuse the cached id without another ensure or catalog refresh.
  let sessionsKnown = false
  let refreshCalls = 0
  const sessionOpened = []
  client.ctx.sessions.refresh = async () => {
    refreshCalls += 1
    sessionsKnown = true
  }
  client.ctx.uiWorkspace.openSession = sessionId => {
    if (!sessionsKnown) throw new Error("sessions.retain: unknown session " + sessionId)
    sessionOpened.push(sessionId)
  }
  const chatEvent = clickSidebarChip(client, "open-chat")
  assert.equal(chatEvent.prevented, true)
  assert.equal(chatEvent.stopped, true)
  clickSidebarChip(client, "open-chat")
  await client.flush()
  assert.equal(ensureCalls, 1, "concurrent chat chip clicks must share one /chat/ensure")
  assert.equal(refreshCalls, 1, "only an unknown session may trigger one catalog refresh")
  assert.equal(sessionOpened.length, 1)
  assert.equal(sessionOpened[0], "session-ria-test")
  clickSidebarChip(client, "open-chat")
  await client.flush()
  assert.equal(ensureCalls, 1, "the cached chatSessionId must avoid another /chat/ensure")
  assert.equal(refreshCalls, 1, "opening a known session must not refresh the catalog again")
  assert.equal(sessionOpened.length, 2)
  assert.equal(calls.some(call => call.url === API + "/chat/session"), false)

  sidebarMounted.unmount()
  assert.equal(client.sidebar.group(), null, "unmounting the sidebar entry must clean up injected chips")
  assert.equal(client.sidebar.trailing.style.marginLeft, "auto")
  assert.ok(client.observers.length >= 1)
  assert.ok(client.observers.every(observer => observer.disconnected), "sidebar observers must be disconnected on unmount")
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
