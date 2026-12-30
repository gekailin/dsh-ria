// Scripted ACP v1 agent for deterministic AcpDriver tests.
// Speaks newline-delimited JSON-RPC on stdio. Behavior is selected by prompt text
// so each test can exercise normal, hang, permission, cancel and exit paths.
import { createInterface } from 'node:readline'

const env = process.env
const supportsImages = env.FAKE_ACP_IMAGE !== '0'
const supportList = env.FAKE_ACP_NO_LIST !== '1'
const includeModes = env.FAKE_ACP_MODES === '1'
const includeModel = env.FAKE_ACP_NO_MODEL !== '1'
const includeModeOption = env.FAKE_ACP_NO_MODES !== '1'
const protocolVersion = env.FAKE_ACP_PROTOCOL_VERSION ? Number(env.FAKE_ACP_PROTOCOL_VERSION) : 1

let nextSessionNumber = 1
let nextClientRequestId = 1000
let lastPermissionRequestId = 0
const sessions = new Map()
const pendingPrompts = new Map()
const pendingClientRequests = new Map()

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function sendUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

function sendClientRequest(method, params) {
  const id = nextClientRequestId
  nextClientRequestId += 1
  const promise = new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject })
  })
  if (method === 'session/request_permission') lastPermissionRequestId = id
  send({ jsonrpc: '2.0', id, method, params })
  return { id, promise }
}

function makeConfigOptions() {
  const options = []
  if (includeModel) {
    options.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'opencode/model-a',
      options: [
        { value: 'opencode/model-a', name: 'OpenCode / Model A' },
        { value: 'opencode/model-b', name: 'OpenCode / Model B' },
        { value: 'other/model-c', name: 'Other / Model C' },
      ],
    })
  }
  if (includeModeOption) {
    options.push({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'build',
      options: [
        { value: 'build', name: 'Build', description: 'Writes code' },
        { value: 'plan', name: 'Plan', description: 'Read-only agent' },
      ],
    })
  }
  return options
}

function makeModes() {
  if (!includeModes) return undefined
  return {
    currentModeId: 'build',
    availableModes: [
      { id: 'build', name: 'Build', description: 'Writes code' },
      { id: 'plan', name: 'Plan', description: 'Read-only agent' },
    ],
  }
}

function createSession(sessionId, cwd, title) {
  const session = {
    sessionId,
    cwd,
    title: title ?? `Fake ${sessionId}`,
    configOptions: makeConfigOptions(),
    modes: makeModes(),
  }
  sessions.set(sessionId, session)
  return session
}

function sessionResult(session) {
  return {
    ...(session.modes === undefined ? {} : { modes: session.modes }),
    configOptions: session.configOptions,
  }
}

function promptText(params) {
  const prompt = Array.isArray(params?.prompt) ? params.prompt : []
  let text = ''
  let images = 0
  for (const block of prompt) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
    if (block?.type === 'image') images += 1
  }
  return { text, images }
}

async function runPrompt(id, params) {
  const sessionId = params?.sessionId
  const session = sessions.get(sessionId)
  if (!session) {
    respondError(id, -32004, 'unknown session')
    return
  }
  const { text, images } = promptText(params)
  if (text.includes('HANG')) {
    sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working-before-hang ' } })
    pendingPrompts.set(id, {
      sessionId,
      kind: text.includes('HANG_DELAY') ? 'delay' : 'hang',
      cancelCount: 0,
    })
    return
  }
  if (text.includes('ERROR')) {
    respondError(id, -32010, 'fake prompt failure')
    return
  }
  sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
  if (text.includes('EXIT')) {
    sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-before-exit' } })
    process.stdout.write('', () => { process.exit(1) })
    return
  }
  if (text.includes('PERMISSION')) {
    sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm ' } })
    const request = sendClientRequest('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'call-1', title: 'Run risky tool', kind: 'execute', status: 'pending' },
      options: [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always-1', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
        { optionId: 'never-1', name: 'Reject always', kind: 'reject_always' },
      ],
    })
    if (text.includes('PERMISSION_PEER_CANCEL')) {
      send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: request.id } })
    }
    try {
      const result = await request.promise
      const outcome = result?.outcome ?? {}
      const label = outcome.outcome === 'selected' ? String(outcome.optionId) : 'cancelled'
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission=${label}` } })
    } catch (error) {
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission=error:${error?.message ?? String(error)}` } })
    }
  } else {
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `echo:${text}|images=${images}` },
    })
  }
  let stopReason = 'end_turn'
  if (text.includes('LIMIT')) stopReason = 'max_turn_requests'
  else if (text.includes('MAXTOKENS')) stopReason = 'max_tokens'
  else if (text.includes('REFUSAL')) stopReason = 'refusal'
  respond(id, { stopReason })
}

function handleCancel(sessionId) {
  for (const [id, pending] of [...pendingPrompts.entries()]) {
    if (pending.sessionId !== sessionId) continue
    if (pending.kind === 'delay') {
      pending.cancelCount += 1
      if (pending.cancelCount < 2) continue
    }
    pendingPrompts.delete(id)
    respond(id, { stopReason: 'cancelled' })
  }
}

async function handleRequest(id, method, params) {
  if (method === 'initialize') {
    respond(id, {
      protocolVersion,
      agentInfo: { name: 'Fake ACP', version: '0.1.0' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: supportsImages, embeddedContext: true },
        sessionCapabilities: {
          ...(supportList ? { list: {} } : {}),
          delete: {},
          close: {},
          resume: {},
        },
      },
      _meta: { steering: { supported: true } },
    })
    return
  }
  if (method === 'session/new') {
    const sessionId = `ses_fake_${nextSessionNumber}`
    nextSessionNumber += 1
    const session = createSession(sessionId, params?.cwd ?? process.cwd())
    respond(id, { sessionId, ...sessionResult(session) })
    return
  }
  if (method === 'session/list') {
    if (!supportList) {
      respondError(id, -32601, 'session/list is not supported')
      return
    }
    respond(id, {
      sessions: [...sessions.values()].map(session => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        title: session.title,
        updatedAt: new Date(0).toISOString(),
      })),
    })
    return
  }
  if (method === 'session/resume' || method === 'session/load') {
    const session = sessions.get(params?.sessionId)
    if (!session) {
      respondError(id, -32004, 'unknown session')
      return
    }
    respond(id, sessionResult(session))
    return
  }
  if (method === 'session/set_config_option') {
    const session = sessions.get(params?.sessionId)
    if (!session) {
      respondError(id, -32004, 'unknown session')
      return
    }
    const option = session.configOptions.find(item => item.id === params?.configId)
    if (!option) {
      respondError(id, -32602, 'unknown config option')
      return
    }
    option.currentValue = params?.value
    if (option.id === 'mode' && session.modes) session.modes.currentModeId = String(params?.value)
    respond(id, { configOptions: session.configOptions })
    return
  }
  if (method === 'session/set_mode') {
    const session = sessions.get(params?.sessionId)
    if (!session) {
      respondError(id, -32004, 'unknown session')
      return
    }
    if (session.modes) session.modes.currentModeId = String(params?.modeId)
    const option = session.configOptions.find(item => item.id === 'mode')
    if (option) option.currentValue = params?.modeId
    respond(id, {})
    return
  }
  if (method === 'session/close') {
    sessions.delete(params?.sessionId)
    respond(id, {})
    return
  }
  if (method === 'session/delete') {
    sessions.delete(params?.sessionId)
    respond(id, {})
    return
  }
  if (method === 'session/prompt') {
    void runPrompt(id, params)
    return
  }
  respondError(id, -32601, `unhandled method ${String(method)}`)
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
reader.on('line', rawLine => {
  const line = rawLine.trim()
  if (line.length === 0) return
  let message
  try { message = JSON.parse(line) } catch { return }
  if (typeof message?.method === 'string') {
    if (message.id === undefined) {
      if (message.method === 'session/cancel') handleCancel(message.params?.sessionId)
      return
    }
    void handleRequest(message.id, message.method, message.params)
    return
  }
  if (message?.id !== undefined) {
    const pending = pendingClientRequests.get(message.id)
    if (!pending) return
    pendingClientRequests.delete(message.id)
    if (message.error) pending.reject(new Error(String(message.error.message)))
    else pending.resolve(message.result)
  }
})
reader.on('close', () => { process.exit(0) })

if (env.FAKE_ACP_PRELOAD === '1') {
  createSession('ses_preloaded', env.FAKE_ACP_CWD || process.cwd(), 'Preloaded fake session')
}
