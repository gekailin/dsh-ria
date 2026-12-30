export class FakeChatSession {
  constructor(id, cwd) {
    this.id = id
    this.header = { id, createdAt: 1000, cwd, agentPreset: 'standard' }
    this.seq = 0
    this.events = []
  }

  snapshotEvents(fromSeq = 0, toSeqExclusive = this.events.length) {
    return this.events.slice(fromSeq, toSeqExclusive)
  }

  append(type, data) {
    const event = { type, seq: this.seq++, time: 1000 + this.seq, data }
    this.events.push(event)
    return event
  }
}

export class FakeChatAgent {
  constructor(id, cwd) {
    this.id = id
    this.status = 'idle'
    this.session = new FakeChatSession(id, cwd)
    this.followups = []
    this.steers = []
    this.wakeCalls = 0
    this.steerError = null
    this.registeredTools = []
    this.registeredSections = []
    this.inheritedTools = new Set(['read', 'read_image', 'glob', 'grep'])
    this.restrictions = []
    this.restrictionHistory = []
    this.restrictError = null
    this.effectDisposers = []
    this.inbox = { nextTurn: [], nextStep: [] }
    this.model = { current: () => undefined, select: () => {} }
    const tools = {
      register: tool => {
        this.registeredTools.push(tool)
        return () => {
          const index = this.registeredTools.indexOf(tool)
          if (index >= 0) this.registeredTools.splice(index, 1)
        }
      },
      restrict: filter => {
        if (this.restrictError !== null) {
          const error = this.restrictError
          this.restrictError = null
          throw error
        }
        this.restrictions.push(filter)
        this.restrictionHistory.push(filter)
        return () => {
          const index = this.restrictions.indexOf(filter)
          if (index >= 0) this.restrictions.splice(index, 1)
        }
      },
      getRegistration: name => this.inheritedTools.has(name) ? { name } : undefined,
    }
    const systemPrompt = {
      section: spec => {
        this.registeredSections.push(spec)
        return () => {
          const index = this.registeredSections.indexOf(spec)
          if (index >= 0) this.registeredSections.splice(index, 1)
        }
      },
    }
    this.ctx = {
      tools,
      systemPrompt,
      effect: callback => {
        const result = callback()
        if (typeof result === 'function') this.effectDisposers.push(result)
        return result
      },
    }
  }

  disposeEffects() {
    for (const disposer of this.effectDisposers.splice(0).reverse()) {
      try { disposer() } catch { /* ignore */ }
    }
  }

  followup(message) {
    this.followups.push(message)
    this.inbox.nextTurn.push(message)
  }

  steer(message) {
    if (this.steerError !== null) throw new Error(this.steerError)
    this.steers.push(message)
    this.inbox.nextStep.push(message)
  }

  inject(message) {
    this.inbox.nextStep.push(message)
  }

  wake() {
    this.wakeCalls += 1
  }

  cancel() {}

  async runMaintenance(task) {
    return await task(new AbortController().signal)
  }
}

export class FakeChatHost {
  constructor(options = {}) {
    this.createCalls = []
    this.renameCalls = []
    this.flushCalls = 0
    this.eventReads = []
    this.sessions = new Map()
    this.agents = new Map()
    this.titles = new Map()
    this.archived = new Set()
    this.nextId = 1
    this.preset = options.preset ?? 'standard'
    this.hydratedEvents = options.hydratedEvents ?? []
    this.attachments = {
      saveImage: async input => ({
        attachmentId: 'img-' + (this.nextId++),
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 1,
        height: 1,
        ...(input.name === undefined ? {} : { name: input.name }),
      }),
      saveFile: async input => ({
        attachmentId: 'file-' + (this.nextId++),
        name: input.name ?? 'file',
        bytes: input.data.length,
      }),
    }
  }

  async createSession(request) {
    this.createCalls.push(request)
    const sessionId = 'session-chat-' + (this.sessions.size + 1)
    this.sessions.set(sessionId, { sessionId, archived: false })
    this.agents.set(sessionId, new FakeChatAgent(sessionId, request.cwd))
    return { sessionId }
  }

  async resolveAgent(sessionId) {
    return this.agents.get(sessionId)
  }

  getAgent(sessionId) {
    return this.agents.get(sessionId)
  }

  async listSessions() {
    return [...this.sessions.values()].map(session => {
      const agent = this.agents.get(session.sessionId)
      const lastPrompt = [...(agent?.session.events ?? [])].reverse().find(event =>
        event.type === 'user/message' && event.data?.source?.kind === 'user',
      )
      return {
        sessionId: session.sessionId,
        archived: session.archived || this.archived.has(session.sessionId),
        blank: !(agent?.session.events.some(event => event.type === 'turn/start') ?? false),
        ...(this.titles.has(session.sessionId) ? { title: this.titles.get(session.sessionId) } : {}),
        lastPromptAt: lastPrompt ? lastPrompt.time : null,
      }
    })
  }

  async renameSession(sessionId, title) {
    this.renameCalls.push({ sessionId, title })
    this.titles.set(sessionId, title)
  }

  async flushSession() {
    this.flushCalls += 1
  }

  async readSessionEvents(sessionId, options, signal) {
    this.eventReads.push({ sessionId, options, signal })
    return this.hydratedEvents
  }
}
