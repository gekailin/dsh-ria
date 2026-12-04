import { join } from 'node:path'
import { advisorPrompt, chatPrompt, executorPrompt } from '../core/prompts.ts'
import { isChatRole } from '../roles/roles.ts'
import { isCoManaged } from '../roles/co-managed.ts'
import { ESCALATION_POLICIES } from '../core/risk.ts'
import { CHAT_IMAGE_LIMIT, REVIEW_EVENT_TYPES, EXECUTOR_PRESET_WHITELIST, text } from '../core/shared.ts'
import { ToolGuard } from './tool-guard.ts'
import { recordInvalidToolInput, validateToolInput } from './input-validation.ts'

// Tool registration moved verbatim from controller.mjs: same tool names, same
// registration order, same restrictions.

const TOOL_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function defineTool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: TOOL_OUTPUT,
    execute: (args, exec) => execute(args, exec),
  }
}

export function isDeprecatedToolAlias(name) {
  // Chat tool aliases (chat_*/chatbot_*) were removed: only ria_chat_* is
  // registered now, so a stale name must surface as a missing tool instead of
  // silently resolving. Other legacy families (ticket_/sage_/session_*) keep
  // their compatibility aliases.
  return /^(ticket_|sage_|session_list$|session_events$)/.test(String(name || ''))
}

export class ToolRegistry extends ToolGuard {
  [key: string]: any;
  /**
   * Read-only retrospective tools for reflection Executors. They live here (not
   * in the Advisor branch) because reviewing past sessions is execution work:
   * it reads logs, not repository code, and never prompts, appends to, updates
   * or renames a session.
   */
  registerSessionTools(register) {
    register('ria_session_list', 'Read-only retrospective tool: list sessions (never prompts, appends to, renames or otherwise modifies a session). Filter by id prefix, title/cwd substring, updatedAt range, running or agentAvailable. Subagent rows are excluded unless includeSubagents is true; archived rows are marked and kept unless includeArchived is false. Titles and cwd are redacted for tokens and credentials.', {
      type: 'object',
      properties: {
        idPrefix: { type: 'string', description: 'Case-insensitive session id prefix.' },
        titleContains: { type: 'string', description: 'Case-insensitive title substring.' },
        cwdContains: { type: 'string', description: 'Case-insensitive cwd substring.' },
        updatedAfter: { anyOf: [{ type: 'number' }, { type: 'string' }], description: 'Inclusive lower bound on updatedAt: epoch milliseconds or an ISO 8601 string.' },
        updatedBefore: { anyOf: [{ type: 'number' }, { type: 'string' }], description: 'Inclusive upper bound on updatedAt: epoch milliseconds or an ISO 8601 string.' },
        running: { type: 'boolean', description: 'Only sessions whose list row has this running value.' },
        agentAvailable: { type: 'boolean', description: 'Only sessions whose list row has this agent-availability value.' },
        includeSubagents: { type: 'boolean', description: 'Include subagent rows (origin=subagent or with a parentSessionId). Defaults to false.' },
        includeArchived: { type: 'boolean', description: 'Keep archived sessions and mark them archived. Defaults to true.' },
        limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum sessions to return, 1-50. Defaults to 20.' },
      },
      additionalProperties: false,
    }, (args, exec) => this.sessionList(args, exec))
    register('ria_session_events', 'Read-only retrospective tool: read a bounded, redacted summary of one session\'s event log (never prompts, appends to, updates, renames or otherwise modifies the session). sessionId accepts a unique prefix. Defaults to review-critical events: ' + REVIEW_EVENT_TYPES.join(', ') + ', plus any event type containing "error". Use types for exact names or prefix globs such as approval/* and turn/*. Reads backwards in bounded pages; limit caps the returned events, summaryChars caps each one-line summary, and truncated/more/nextThroughSeq continue with older events.', {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Exact session id or a unique id prefix.' },
        types: { type: 'array', items: { type: 'string' }, description: 'Event types to keep: exact names and prefix globs like approval/*. Omit for the review-critical default set.' },
        fromSeq: { type: 'number', description: 'Inclusive lower seq bound.' },
        toSeq: { type: 'number', description: 'Inclusive upper seq bound; defaults to the current log cursor.' },
        fromTime: { anyOf: [{ type: 'number' }, { type: 'string' }], description: 'Inclusive lower event time: epoch milliseconds or an ISO 8601 string.' },
        toTime: { anyOf: [{ type: 'number' }, { type: 'string' }], description: 'Inclusive upper event time: epoch milliseconds or an ISO 8601 string.' },
        limit: { type: 'number', minimum: 1, maximum: 200, description: 'Maximum events to return, 1-200. Defaults to 50.' },
        summaryChars: { type: 'number', minimum: 1, maximum: 300, description: 'Maximum characters per one-line summary, 1-300. Defaults to 160.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    }, (args, exec) => this.sessionEvents(args, exec))
  }

  install(agent, role) {
    if (!agent || this.installed.has(agent)) return
    const sessionId = String(agent.id)
    const installedRole = this.installedRoles.get(sessionId)
    if (installedRole) {
      if (installedRole === role) {
        this.retryRestriction(agent, role)
        return
      }
      throw new Error('session ' + sessionId + ' is already installed as ' + installedRole + ', not ' + role)
    }
    const pendingDisposers = []
    const visibleTools = () => {
      try {
        // Without the agent argument this is the deployment-global view, which
        // omits preset-scope tools entirely. Ask for this agent's view so an
        // earlier install attempt's scoped registrations are detected.
        const view = agent.ctx.tools.view(agent)
        return view && view.visible instanceof Map ? view.visible : null
      } catch { return null }
    }
    const registerOne = (name, description, parameters, execute) => {
      // A previous install attempt may have registered this role's tools and
      // failed before it could mark the session installed. Reuse the visible
      // registration instead of throwing duplicate-tool on the retry.
      const visible = visibleTools()
      if (visible && visible.has(name)) return
      const definition = defineTool(name, description, parameters, (args, exec) => {
        // Strict boundary: no handler sees unknown, missing or mistyped input.
        // The wrapper is per registration, so canonical tools and every
        // deprecated alias are validated under the name the caller used.
        const input = args === undefined ? {} : args
        const invalidInput = validateToolInput(name, parameters, input)
        if (invalidInput) {
          recordInvalidToolInput({
            stateDir: this.service && this.service.stateDir,
            sessionId,
            error: invalidInput,
            routerEvent: typeof this.routerEvent === 'function' ? event => this.routerEvent(event) : null,
            log: typeof this.log === 'function' ? (level, message) => this.log(level, message) : null,
          })
          return invalidInput
        }
        return execute(input, exec)
      })
      try {
        const dispose = agent.ctx.tools.register(definition)
        if (typeof dispose === 'function') pendingDisposers.push(dispose)
      } catch (error) {
        // The visible-tools probe can fail transiently while a preset is still
        // mounting. If the registration is in fact already there, reuse it
        // instead of failing the whole session on a duplicate-name error.
        const message = String(error && error.message ? error.message : error)
        if (!/already registered/i.test(message)) throw error
        const current = visibleTools()
        if (!current || !current.has(name)) throw error
        this.log('warn', 'reusing existing tool ' + name + ' on ' + sessionId)
      }
    }
    const aliasesFor = name => {
      const cut = prefix => name.slice(prefix.length)
      const aliases = []
      // ria_chat_* has no aliases: the Chat tool surface used to register each
      // tool three times (ria_chat_/chat_/chatbot_), which cost prompt tokens and
      // invited the model to pick a stale name. Only the canonical name remains.
      if (name.startsWith('ria_ticket_')) aliases.push('ticket_' + cut('ria_ticket_'))
      if (name.startsWith('ria_sage_')) aliases.push('sage_' + cut('ria_sage_'))
      if (name.startsWith('ria_session_')) aliases.push('session_' + cut('ria_session_'))
      return aliases
    }
    const register = (name, description, parameters, execute) => {
      registerOne(name, description, parameters, execute)
      for (const alias of aliasesFor(name)) {
        registerOne(alias, description + ' [deprecated alias of ' + name + ']', parameters, (args, exec) => {
          const ticketId = args && args.ticketId ? String(args.ticketId) : null
          this.log('warn', 'deprecated tool ' + alias + ' called by ' + sessionId + (ticketId ? ' for ' + ticketId : '') + '; use ' + name)
          this.routerEvent({
            event: 'tool.alias_warn',
            ticketId,
            sessionId,
            actor: role || 'tool',
            reason: 'deprecated tool alias',
            payload: { alias, replacement: name, caller: sessionId, ticketId },
          })
          return execute(args, exec)
        })
      }
    }
    const executor = role === 'executor' ? this.state.executor(sessionId) : null
    // A co-managed session is the user's own context. It has no ria_* tools and
    // must not receive the managed Executor prompt section; dispatch talks to it
    // only through the [WorkOrder] user message. This branch is deliberately
    // before every role registration and prompt section.
    if (role === 'executor' && isCoManaged(executor)) {
      this.installed.add(agent)
      this.installedRoles.set(sessionId, role)
      return
    }
    if (isChatRole(role)) {
      register('ria_chat_request', 'Create a tracked work ticket for a user request and hand it to the Advisor. Every ticket is a work ticket: the Advisor plans it and a Executor executes it. Answer simple questions directly instead; use this when the work needs follow-up, files, code, or a durable outcome. executorId/executorSeq can pin an explicit Executor; unavailable pinned Executors block on the user and are never automatically replaced.', {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'What the user wants, in their own words.' },
          acceptance: { type: 'string', description: 'How completion should be judged.' },
          workspace: { type: 'string', description: 'Optional absolute path of the project directory the work targets. Only set this when the user named an existing directory.' },
          escalationPolicy: { type: 'string', enum: ESCALATION_POLICIES, description: 'Optional per-ticket policy: auto-low-medium allows medium risks (e.g. plugin install) after approval-free risk grading.' },
          executorPreset: { type: 'string', description: 'Optional preset for a newly created work Executor (default ptc). Applies only when the ticket has to create a Executor; an idle Executor is reused with its existing preset. Allowed: ' + EXECUTOR_PRESET_WHITELIST.join(', ') + '.' },
          executorId: { type: 'string', description: 'Optional explicit managed Executor session id, work mode only. Mutually exclusive with executorSeq. May select an allowAutoDispatch=false Executor; if unavailable, the ticket blocks on the user and is never automatically reassigned.' },
          executorSeq: { type: 'integer', minimum: 1, description: 'Optional work Executor sequence number from ria_chat_executor_config get; mutually exclusive with executorId. Resolves to a fixed session id for this ticket, not a later replacement.' },
          preferredTags: { type: 'array', items: { type: 'string' }, description: 'Optional capability tags the user asked for. Merged with Advisor routing tags and used for deterministic Executor affinity.' },
          topicId: { type: 'string', description: 'Optional existing topic id to link as this ticket primary topic (weak association; never blocks dispatch).' },
          depends: { type: 'array', items: { type: 'string' }, description: 'Optional hard scheduling dependencies (ticket ids that must reach done before this ticket may dispatch).' },
          dependsOn: { type: 'array', items: { type: 'string' }, description: 'Alias of depends.' },
          follows: { type: 'array', items: { type: 'string' }, description: 'Optional semantic predecessor ticket ids (up to 5, never blocks dispatch; Advisor reads their goal and resolution summary as context).' },
          attachImages: { type: 'boolean', description: 'Attach the current user message images to the ticket/WorkOrder; defaults true. Set false to disable.' },
        },
        required: ['goal'],
        additionalProperties: false,
      }, (args, exec) => this.chatRequest(args, exec))
      register('ria_chat_status', 'Read active tickets and their latest progress. Pass ticketId for one ticket.', {
        type: 'object',
        properties: { ticketId: { type: 'string' } },
        additionalProperties: false,
      }, (args) => this.chatStatus(args))
      register('ria_chat_cognition_search', 'Read-only search over the long-term cognition store (cognition_entries in SQLite). The prompt only carries a short digest that may be truncated, so use this before relying on a rule: fetch the complete entry (body is never truncated) by keyword, scope or status. query matches body/cause/scope case-insensitively; scope matches exactly or by prefix (project:dsh-ria also matches project:dsh-ria*); status is active/disputed/retired. At least one of query, scope, status is required — a call with none is rejected. Results are ordered by updatedAt descending and come with total/truncated/limit/offset. Chat-only and strictly read-only: it never writes the store, never files proposals and never takes a decision.', {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords matched case-insensitively against body, cause and scope.' },
          scope: { type: 'string', description: 'Exact scope (e.g. user:agreement) or a prefix such as project:dsh-ria (matches project:dsh-ria*).' },
          status: { type: 'string', enum: ['active', 'disputed', 'retired'] },
          limit: { type: 'number', description: 'Page size, default 10, capped at 50.' },
          offset: { type: 'number', description: 'Rows to skip, default 0.' },
        },
        additionalProperties: false,
      }, (args) => this.chatCognitionSearch(args))
      register('ria_chat_executor_config', 'Inspect or change managed Executor role/routing configuration. get lists Executors with seq/title/cwd/executorType/preset/model/status/allowAutoDispatch. set changes allowAutoDispatch (false excludes automatic selection, but explicit ticket selection still works without bypassing safety checks), tags, roleNote, preset, or recreate. DSH has no live preset switch: a preset change returns executor_preset_requires_recreate unless recreate=true, which stops the old binding, creates a new Executor in the same cwd/type and archives the old session. Model/provider/reasoningEffort are Session settings owned by ria_chat_session_config; passing them here is a deprecated one-release compatibility path that forwards to that tool and emits tool.param_deprecated. Only the Chat may call this.', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set'] },
          executorId: { type: 'string', description: 'Exact Executor session id. Required for set unless seq is given.' },
          seq: { type: 'number', description: 'Executor sequence number from get.' },
          preset: { type: 'string', description: 'New preset for the Executor. Requires recreate=true to take effect. Allowed: ' + EXECUTOR_PRESET_WHITELIST.join(', ') + '.' },
          allowAutoDispatch: { type: 'boolean', description: 'Whether automatic selection may assign this Executor new tickets (default true). False requires explicit executorId/executorSeq selection; does not stop a current ticket. Applies immediately.' },
          model: { type: 'string', description: '[DEPRECATED] Use ria_chat_session_config set. Forwarded for one release and emits tool.param_deprecated.' },
          provider: { type: 'string', description: '[DEPRECATED] Use ria_chat_session_config set. Provider is only an auxiliary model disambiguator.' },
          reasoningEffort: { type: 'string', description: '[DEPRECATED] Use ria_chat_session_config set. Forwarded for one release.' },
          recreate: { type: 'boolean', description: 'For preset changes: stop the old binding and create a new Executor in the same cwd/type; the old session is archived.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Explicit capability tags for affinity routing (max 12, normalized). Pass [] to clear.' },
          roleNote: { type: 'string', description: 'One-line role note shown in the executor view (max 120 characters).' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.chatExecutorConfig(args, exec))
      register('ria_chat_co_manage', '协管 = 观察转述 + 派活执行。Co-management = observe/relay + dispatch. Register an ordinary session (add), update it (set), list it, or remove it. It keeps its own context/model/tools; automatic dispatch only offers tickets whose projectCwd is inside cwd and whose tags match when required. A dispatched WorkOrder starts with [WorkOrder #<ticketId>] and uses the full ticket state machine. Only the Chat may call it.', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'set', 'remove', 'list'] },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          cwd: { type: 'string', description: 'Absolute dispatch boundary; projectCwd must be inside it.' },
          allowDispatch: { type: 'boolean', description: 'Whether automatic dispatch may select this session (default true). false means observe/relay only; an explicit executor selection can still dispatch.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Capability tags for routing. When allowDispatch=true and tags are omitted, infer tags from session title and recent tasks/messages.' },
          roleNote: { type: 'string' },
          relay: {
            type: 'object',
            properties: { relayReplies: { type: 'boolean' }, relayQuestions: { type: 'boolean' }, rateLimit: { type: 'object', additionalProperties: true } },
            additionalProperties: false,
          },
          all: { type: 'boolean', description: 'remove only: mark every co-managed session inactive.' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.chatCoManage(args, exec))
      register('ria_chat_forward', 'Deliver ONE user-requested message verbatim to a co-managed/ordinary session. Pass exactly one of sessionId or title plus content. ONLY use this when the user explicitly asks to forward their own message verbatim; NEVER use it for Ria-initiated context supplements, background hints, reminders, or to work around context_assist_disabled (those belong to ria_chat_steer kind="assist" when settings.contextAssist=true). content is delivered unchanged (no ticket, no Advisor, no WorkOrder rewrite); target replies still use normal co-management relay. An ordinary unregistered session is auto-co-managed with allowDispatch=false first. Managed executors and role sessions are rejected. There is no arm/expiry/status/cancel phase: the call delivers and ends.', {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Exact co-managed/ordinary session id.' },
          title: { type: 'string', description: 'Unique session title. Exactly one of sessionId/title is required.' },
          content: { type: 'string', description: 'Exact text to deliver; passed through unchanged. Required.' },
        },
        required: ['content'],
        additionalProperties: false,
      }, (args, exec) => this.chatForward(args, exec))
      register('ria_chat_approval_decide', 'Decide ONE pending approval the way the GUI button does. Pass approvalId (from the approval notice) and decision=approve|deny; reason is required when denying. On approve the live approval request settles to allowed-once and the host approval/decided event moves the ticket back through blocked(waitingOn=approval) -> open -> working; on deny the ticket stays blocked and the failure is recorded. This only resolves that single waiver: it never changes sandboxMode or approvalPolicy (use ria_chat_grant for permissions) and never bypasses the risk policy. Unknown, already decided, expired and not-applicable approvals return readable errors.', {
        type: 'object',
        properties: {
          approvalId: { type: 'string', description: 'Approval id from the approval notice (approval/asked id).' },
          decision: { type: 'string', enum: ['approve', 'deny'], description: 'approve = allow this one call; deny = reject it.' },
          reason: { type: 'string', description: 'Why the approval was denied (required for deny).' },
        },
        required: ['approvalId', 'decision'],
        additionalProperties: false,
      }, (args, exec) => this.chatApprovalDecide(args, exec))
      register('ria_chat_answer', 'Answer a session (independent, co-managed, or managed Executor) that is waiting for a human reply to ask_user_question. Pass exactly one of sessionId or title plus answer; requestId is optional. It settles the live user-questions/request waterfall directly (or answers a continued timed question) so the blocked ask_user_question tool call resumes immediately. Returns an honest error when no live question is pending. Chat-only.', {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Exact session id of the waiting session.' },
          title: { type: 'string', description: 'Exact (unique) title of the waiting session.' },
          answer: { type: 'string', description: 'The answer text delivered to the session.' },
          requestId: { type: 'string', description: 'Optional correlation id for the delivery.' },
        },
        required: ['answer'],
        additionalProperties: false,
      }, (args, exec) => this.chatAnswer(args, exec))
      register('ria_chat_session_config', 'Inspect or change an ordinary top-level Session itself. get returns sessionId/title/cwd/model/provider/reasoningEffort/effective sandboxMode/approvalPolicy. set changes model/provider/reasoningEffort only (applies from the next turn; permissions stay with ria_chat_grant). rename changes the title through the normal session rename channel. Target a session by exact sessionId or unique title; an ambiguous title is rejected. The Chat itself and managed Executors are not editable here (use ria_chat_grant for permissions and ria_chat_executor_config for Executor role/routing).', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'rename'] },
          sessionId: { type: 'string', description: 'Exact ordinary top-level session id.' },
          title: { type: 'string', description: 'Target session title; must match exactly one session for actions that use title.' },
          model: { type: 'string', description: 'set only: new model id, validated against the DSH llm registry.' },
          provider: { type: 'string', description: 'set only: provider when the model id exists under several providers.' },
          reasoningEffort: { type: 'string', description: 'set only: reasoning effort for the selected model.' },
          newTitle: { type: 'string', minLength: 1, maxLength: 80, description: 'rename only: new title, 1-80 characters after trimming.' },
          reason: { type: 'string', description: 'set only: audit reason; defaults to a fixed value.' },
          sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Not accepted by this tool; permission changes go through ria_chat_grant.' },
          approvalPolicy: { type: 'string', enum: ['ask', 'never'], description: 'Not accepted by this tool; permission changes go through ria_chat_grant.' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.chatSessionConfig(args, exec))
      register('ria_chat_models', 'List the models currently available in this deployment. Read-only. Reads the DSH llm registry; if it cannot be read, returns the bundled fallback catalog and marks source=bundled-fallback with the reason. Use this before ria_chat_executor_config set when the exact model id is unknown.', {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Optional exact provider id filter.' },
          query: { type: 'string', description: 'Optional case-insensitive substring over model id and display name.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum models to return. Defaults to 50.' },
        },
        additionalProperties: false,
      }, (args, exec) => this.chatModels(args, exec))
      register('ria_chat_steer', 'Send a direction change (or optional context assist) to the Executor of a working ticket, via DSH native steer with a ria_steer_ rpcId. Pass kind="assist" when supplementing non-binding background context (requires settings.contextAssist=true; automatically wrapped with an optional-reference header). A running turn consumes it at the next step boundary (never interrupting a running tool); an idle Executor receives it immediately. Attribution gate: if the ticket is already closed, or its Executor now runs another ticket, the steer is dropped (steer.dropped_stale) and Chat is notified instead of reopening the old ticket or polluting the current one. A steer queued before turn/end defers settlement so it still completes inside its own ticket.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          message: { type: 'string' },
          kind: { type: 'string', enum: ['steer', 'assist'], description: 'steer (default): direction change; assist: optional background context supplement (requires settings.contextAssist=true).' },
        },
        required: ['ticketId', 'message'],
        additionalProperties: false,
      }, (args, exec) => this.chatSteer(args, exec))
      register('ria_chat_stop_ticket', 'Force-stop the Executor of a ticket. Only the Chat may call it. The ticket becomes cancelled with resolution.reason, its pending steer is discarded, and the running Executor turn is aborted when DSH supports it; if it cannot be aborted, the Executor is told at its next step boundary to end with a termination note (the current tool call is never interrupted). A repeated stop is idempotent; a done ticket is rejected and keeps its status.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string', description: 'Ticket to stop.' },
          reason: { type: 'string', description: 'Why the user wants it stopped; recorded in resolution.reason.' },
        },
        required: ['ticketId', 'reason'],
        additionalProperties: false,
      }, (args, exec) => this.chatStopTicket(args, exec))
      register('ria_chat_resume', 'Resume a ticket that is blocked on the user or the environment, retry a failed ticket, or reopen a cancelled one. Retry re-dispatches with the stored WorkOrder and skips completed progress; a cancelled ticket requires reopen:true.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          message: { type: 'string' },
          reopen: { type: 'boolean', description: 'Only for a cancelled ticket: explicitly reopen it as the user.' },
        },
        required: ['ticketId'],
        additionalProperties: false,
      }, (args, exec) => this.chatResume(args, exec))
      register('ria_chat_sessions', 'List the ordinary top-level DSH sessions the user can also open directly. Use this when the user asks to talk to, check on, or hand a message to another session. Managed Executors and Advisors are not listed; they are reached through tickets.', {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional title substring.' },
          limit: { type: 'number', description: 'Maximum sessions to return, 1-20. Defaults to 10.' },
        },
        additionalProperties: false,
      }, (args, exec) => this.chatSessions(args, exec))
      register('ria_chat_send_image', 'Send 1-5 local images to the current WeChat Claw reply target. Chat-only. Each path must be absolute, PNG/JPEG/WebP/GIF, at most 10MB; total at most 20MB. Uses the existing Claw encrypted CDN upload and serial image queue; returns a result for every path. No connection or paused channel is a readable error, never an implicit text-only send.', {
        type: 'object',
        properties: {
          paths: { type: 'array', minItems: 1, maxItems: CHAT_IMAGE_LIMIT, items: { type: 'string' }, description: 'Absolute paths of the local images to send.' },
          caption: { type: 'string', maxLength: 2000, description: 'Optional caption sent once before the first image.' },
        },
        required: ['paths'],
        additionalProperties: false,
      }, (args, exec) => this.chatSendImage(args, exec))
      register('ria_chat_send_file', 'Send 1-3 local files to the current WeChat Claw reply target. Chat-only. Each path must be absolute and a regular file; size is decided by the channel (Claw currently 20MB), and channel rejection text is returned verbatim. .env, *.pem, *.key, id_rsa*, .ssh/** and credentials* are rejected. Uses the existing Claw encrypted CDN upload and the same serial queue as images and text; returns a result for every path, and a partial success does not fail the whole call. No connection or paused channel is a readable error.', {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of 1-3 local files to send.' },
          caption: { type: 'string', description: 'Optional caption sent once before the files (max 2000 characters).' },
        },
        required: ['paths'],
        additionalProperties: false,
      }, (args, exec) => this.chatSendFile(args, exec))
      register('ria_chat_read', 'Read recent messages from an ordinary independent session, optionally only those after a cursor returned by a previous ria_chat_read. Use this to check a long-running session later.', {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string', description: 'Title text when the id is unknown; spacing and close spelling are tolerated, but ambiguity is rejected.' },
          afterSeq: { type: 'number', description: 'Only return messages with a sequence number greater than this.' },
          limit: { type: 'number', minimum: 1, description: 'Maximum messages to read (no fixed upper cap; the host limit applies). Defaults to 20.' },
        },
        additionalProperties: false,
      }, (args, exec) => this.chatRead(args, exec))
      register('ria_chat_grant', 'DEBUG/EMERGENCY ONLY: change one top-level session\'s sandbox mode or approval policy. Normal escalation goes through per-request risk approval (low may be auto-allowed, medium only under auto-low-medium, high/unknown always ask); never use this grant to bypass an approval or a blocked ticket. Call only when the user explicitly asks for it. A pure downgrade and an escalation both stay in effect until an explicit reset; there is no TTL and no automatic restore on ticket close or startup. Every set call is audited with grant_kind=debug|emergency. This changes session permissions only, not tools or model.', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['set', 'list', 'reset'] },
          sessionId: { type: 'string', description: 'Legacy session-only target for independent sessions. A ticket target resolves its current executor instead. The Chat itself is not eligible.' },
          ticketId: { type: 'string', description: 'Primary grant scope for managed work; authorization automatically follows its current executor. Defaults to the Executor\'s current ticket.' },
          sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
          approvalPolicy: { type: 'string', enum: ['ask', 'never'] },
          reason: { type: 'string', description: 'Why the user asked for this; required for set.' },
          kind: { type: 'string', enum: ['debug', 'emergency'], description: 'Why this bypass exists: debug (default) or emergency. Recorded as grant_kind in audit.jsonl.' },
          grantId: { type: 'string', description: 'Required for reset.' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.chatGrant(args, exec))

      register('ria_chat_new_session', 'Create a new ordinary DSH session (not a Chat/Advisor/Executor role session). Use only when the user explicitly asks to create a new regular session. Requires title (<=80 chars) and an existing cwd outside Ria state, ~/.dsh and system directories. Optional standard preset, first user message, initial model/provider/reasoningEffort, and initial sandboxMode/approvalPolicy. Initial model and permissions are applied once at creation; later permission changes still go through ria_chat_grant. Max 5 creations per minute.', {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Session title, 1-80 characters.' },
          cwd: { type: 'string', description: 'Existing absolute directory; must not be inside Ria state, ~/.dsh or system directories.' },
          preset: { type: 'string', description: 'Optional standard preset whitelist; defaults to standard.' },
          firstMessage: { type: 'string', description: 'Optional first ordinary user message sent after creation.' },
          model: { type: 'string', description: 'Optional initial model id; validated against the DSH llm registry.' },
          provider: { type: 'string', description: 'Optional provider when the model id exists under several providers.' },
          reasoningEffort: { type: 'string', description: 'Optional initial reasoning effort for the selected model.' },
          sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Optional initial sandbox mode, applied once at creation. Later changes go through ria_chat_grant.' },
          approvalPolicy: { type: 'string', enum: ['ask', 'never'], description: 'Optional initial approval policy, applied once at creation. Later changes go through ria_chat_grant.' },
        },
        required: ['title', 'cwd'],
        additionalProperties: false,
      }, (args, exec) => this.chatNewSession(args, exec))
      register('ria_chat_propose', 'Submit a user cognition proposal to Sage. Use when the user states a durable preference, agreement or decision that should be remembered. Does not write memory directly.', {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The proposed memory, concise and self-contained.' },
          body: { type: 'string', description: 'Alias of text; preferred for structured proposals.' },
          cause: { type: 'string', description: 'Why this proposal exists.' },
          kind: { type: 'string', enum: ['add', 'correct', 'retire'] },
          targetEntryId: { type: 'string', description: 'Required for correct/retire; existing cog_<numeric>.' },
          sources: { type: 'array', items: { type: 'object' }, description: 'Evidence pointers.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Optional supporting references.' },
          scope: { type: 'string', description: 'global or project key/workspace.' },
        },
        required: ['text'],
        additionalProperties: false,
      }, (args, exec) => this.chatPropose(args, exec))
      register('ria_chat_debug', 'Debug-only: read or change any session\'s model/permissions, archive/unarchive it, or force one compaction. Requires settings.chatDebugTools.enabled=true (default false) and, for set, confirm="user-requested" plus a reason; permission changes are permanent until explicitly reset; there is no TTL. Only the Chat may call it. Fields: model/provider/reasoningEffort (next turn), sandboxMode/approvalPolicy/archived (immediate), compaction (one-shot, replaces the current context with a summary). Archiving the Chat itself is refused. Every call is written to audit.jsonl.', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set'], description: 'get reads the current values; set changes one field, or model+provider/reasoningEffort together.' },
          model: { type: 'string', description: 'Multi-field set: model id; may be combined with provider/reasoningEffort.' },
          provider: { type: 'string', description: 'Multi-field set: provider paired with model.' },
          reasoningEffort: { type: 'string', description: 'Multi-field set: reasoning effort; may be combined with model/provider.' },
          target: { type: 'string', description: 'chat, sage, or an explicit session id (session-...). Defaults to chat.' },
          field: { type: 'string', enum: ['model', 'provider', 'reasoningEffort', 'sandboxMode', 'approvalPolicy', 'archived', 'compaction'], description: 'Field to change (set only). model/provider/reasoningEffort take effect next turn; sandboxMode/approvalPolicy/archived/immediate; compaction is one-shot.' },
          value: { type: 'string', description: 'New value (set only): model id, effort, policy, or true/false for archived. Omitted for compaction.' },
          confirm: { type: 'string', description: 'Must be exactly "user-requested".' },
          reason: { type: 'string', description: 'Why the user asked for this change; recorded in the audit log.' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.chatDebug(args, exec))
      register('ria_chat_reflect', 'Inspect reflection status or start a reflection run through the host reflection pipeline (mode=reflection ticket + read-only reflection Executor). Use action="status" to check recent/active runs, or action="run" to start one.', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'run'], description: 'status inspects current/last reflection run and schedule; run starts a reflection ticket.' },
          forDate: { type: 'string', description: 'Optional YYYY-MM-DD in Asia/Shanghai; defaults to today.' },
          trigger: { type: 'string', enum: ['manual', 'schedule'], description: 'manual (default) or schedule.' },
          force: { type: 'boolean', description: 'When true, run even if forDate was already completed.' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.chatReflect(args, exec))
    } else if (role === 'sage') {
      register('ria_sage_read', 'Read SQLite cognition views (summary, entries, entry, projects, inbox). Defaults to summary. Read-only.', {
        type: 'object',
        properties: {
          inbox: { type: 'boolean', description: 'List pending proposals.' },
          id: { type: 'string', description: 'Read one cognition entry by cog_<seq> id from SQLite.' },
          query: { type: 'string', description: 'Text search over SQLite cognition entries.' },
          scope: { type: 'string', description: 'Restrict SQLite cognition search to this scope.' },
          view: { type: 'string', enum: ['summary', 'entries', 'entry', 'projects', 'inbox'], description: 'SQLite view: summary, entries, entry, projects or inbox.' },
        },
        additionalProperties: false,
      }, (args, exec) => this.sageRead(args, exec))
      register('ria_sage_write', 'Write structured cognition entries, entry statuses, or project overviews into SQLite. Sage is the only writer.', {
        type: 'object',
        properties: {
          reason: { type: 'string' },
          source: { type: 'string' },
          action: { type: 'string', enum: ['upsert_entry', 'set_status', 'upsert_project'] },
          id: { type: 'string', description: 'Entry id for action=set_status.' },
          status: { type: 'string', enum: ['active', 'disputed', 'retired'] },
          supersededBy: { type: 'string' },
          project: {
            type: 'object',
            properties: {
              projectId: { type: 'string' }, name: { type: 'string' },
              workspaces: { type: 'array', items: { type: 'string' } },
              overview: { type: 'string' }, status: { type: 'string' },
            },
            required: ['projectId', 'name', 'workspaces'],
            additionalProperties: false,
          },
          entry: {
            type: 'object',
            description: 'Upsert this structured cognition entry into SQLite.',
            properties: {
              id: { type: 'string', description: 'Optional cog_<seq> id to update an existing entry; omitted creates a new entry.' },
              scope: { type: 'string' },
              kind: { type: 'string', enum: ['preference', 'agreement', 'overview', 'experience'] },
              status: { type: 'string', enum: ['active', 'disputed', 'retired'] },
              tags: { type: 'array', items: { type: 'string' } },
              body: { type: 'string' },
              cause: { type: 'string' },
              sources: { type: 'array', items: { type: 'object' } },
            },
            required: ['scope', 'body', 'cause', 'sources'],
            additionalProperties: false,
          },
        },
        anyOf: [{ required: ['entry'] }, { required: ['action'] }],
        additionalProperties: false,
      }, (args, exec) => this.sageWrite(args, exec))
      register('ria_sage_decide', 'Decide one pending cognition proposal. decision must be accepted, rejected, deferred or merged; rationale is required. merged requires targetEntryId naming an existing cognition entry. accepted automatically upserts the proposal body/cause/scope/sources as an entry in the same transaction. Repeating the same decision is idempotent; a different decision on a terminal proposal returns proposal_conflict. Only Sage may call this.', {
        type: 'object',
        properties: {
          proposalId: { type: 'string' },
          decision: { type: 'string', enum: ['accepted', 'rejected', 'deferred', 'merged'] },
          rationale: { type: 'string' },
          targetEntryId: { type: 'string', description: 'Required for merged; must be an existing cog_<seq> entry.' },
          entry: {
            type: 'object',
            description: 'Optional overrides for the cognition entry created/updated when decision=accepted.',
            properties: {
              id: { type: 'string' },
              scope: { type: 'string' },
              kind: { type: 'string', enum: ['preference', 'agreement', 'overview', 'experience'] },
              status: { type: 'string', enum: ['active', 'disputed', 'retired'] },
              tags: { type: 'array', items: { type: 'string' } },
              body: { type: 'string' },
              cause: { type: 'string' },
              sources: { type: 'array', items: { type: 'object' } },
            },
            additionalProperties: false,
          },
        },
        required: ['proposalId', 'decision', 'rationale'],
        additionalProperties: false,
      }, (args, exec) => this.sageDecide(args, exec))
      register('ria_sage_request', 'Ask Router to create a reflection or work request for research. This only creates a request; Router classifies, approves and dispatches.', {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['reflection', 'work'] },
          goal: { type: 'string' },
          acceptance: { type: 'string' },
          workspace: { type: 'string', description: 'Optional absolute workspace for a work-mode research ticket.' },
          relatedEntryIds: { type: 'array', items: { type: 'string' } },
          relatedProposalId: { type: 'string' },
        },
        required: ['goal'],
        additionalProperties: false,
      }, (args, exec) => this.sageRequest(args, exec))
      register('ria_sage_topic', 'Groom the two-level Project/Topic structure. Structure only: never changes ticket state, never dispatches, never stops a Executor. list shows topics with ticket progress; update edits title/brief; merge moves every link from sourceTopicId into targetTopicId and archives the source; archive is refused with topic_unfinished while the topic still has unfinished tickets.', {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'update', 'merge', 'archive'] },
          topicId: { type: 'string', description: 'Topic id for update/archive; also the target of merge when targetTopicId is not given.' },
          sourceTopicId: { type: 'string', description: 'merge: topic to fold into the target (its links move with it).' },
          targetTopicId: { type: 'string', description: 'merge: topic that keeps the merged links.' },
          title: { type: 'string', description: 'update: new short title.' },
          brief: { type: 'string', description: 'update: optional one-line direction brief.' },
          projectKey: { type: 'string', description: 'list: only topics of this project key.' },
          includeArchived: { type: 'boolean', description: 'list: include archived/merged topics. Defaults false.' },
        },
        required: ['action'],
        additionalProperties: false,
      }, (args, exec) => this.sageTopic(args, exec))
    } else if (role === 'advisor') {
      register('ria_ticket_read', 'Read one ticket, its WorkOrder, recent Executor reports and manager inbox.', {
        type: 'object',
        properties: { ticketId: { type: 'string' } },
        required: ['ticketId'],
        additionalProperties: false,
      }, (args, exec) => this.ticketRead(args, exec))
      register('ria_ticket_plan', 'Write the WorkOrder for a ticket. Steps must be directly executable by a Executor.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          summary: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          acceptance: { type: 'string' },
          artifacts: { type: 'array', items: { type: 'string' } },
          notes: { type: 'string' },
          experience: { type: 'array', items: { type: 'object' }, description: 'Optional Advisor-selected cognition experience: [{id,guidance}], max 4.' },
          cognitionProposal: {
            type: 'object',
            properties: {
              scope: { type: 'string' },
              text: { type: 'string' },
              evidence: { type: 'array', items: { type: 'string' } },
            },
            required: ['text'],
            additionalProperties: false,
            description: 'Optional memory proposal for Sage; not written to cognition directly.',
          },
          escalationPolicy: { type: 'string', enum: ESCALATION_POLICIES, description: 'Per-ticket escalation policy: strict (ask for every escalation), auto-low (auto-allow low risk; default), or auto-low-medium (also auto-allow medium risk). High/unknown always ask.' },
          depends: { type: 'array', items: { type: 'string' }, description: 'Optional hard scheduling dependencies (ticket ids).' },
          follows: { type: 'array', items: { type: 'string' }, description: 'Optional semantic predecessor ticket ids (up to 5; never blocks dispatch).' },
          routing: {
            type: 'object',
            properties: {
              tags: { type: 'array', items: { type: 'string' }, description: '1-4 capability tags this ticket needs (soft affinity only).' },
            },
            additionalProperties: false,
            description: 'Optional routing hints stored on the WorkOrder; Router merges them with the user\'s preferredTags.',
          },
        },
        required: ['ticketId', 'summary'],
        additionalProperties: false,
      }, (args, exec) => this.ticketPlan(args, exec))
      register('ria_ticket_dispatch', 'Dispatch a planned ticket to a managed Executor. An explicit executorSessionId overrides the ticket binding; otherwise executorId/executorSeq in ticket meta wins. Without a binding, automatic selection excludes allowAutoDispatch=false Executors. An unavailable specified Executor blocks the ticket on the user without replacement. A Executor can run one ticket at a time.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          executorSessionId: { type: 'string' },
        },
        required: ['ticketId'],
        additionalProperties: false,
      }, (args, exec) => this.ticketDispatch(args, exec))
      register('ria_ticket_block', 'Park a ticket on the user because information or a decision is missing.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          reason: { type: 'string' },
          question: { type: 'string' },
        },
        required: ['ticketId', 'reason'],
        additionalProperties: false,
      }, (args, exec) => this.ticketBlock(args, exec))
    } else if (role === 'executor') {
      register('ria_executor_report', 'Report a milestone, blocked question, completion, or failure for the current ticket. Progress does not close the ticket; done and failed do.', {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          status: { type: 'string', enum: ['progress', 'blocked', 'done', 'failed'] },
          summary: { type: 'string', description: 'What was done, or why it is blocked/failed.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Commands run, files changed, test results, links.' },
          question: { type: 'string', description: 'For blocked: the exact question for the user.' },
          next: { type: 'string', description: 'For progress: the next milestone.' },
          cognitionProposal: {
            type: 'object',
            properties: {
              scope: { type: 'string' },
              title: { type: 'string' },
              text: { type: 'string' },
              body: { type: 'string' },
              cause: { type: 'string' },
              kind: { type: 'string', enum: ['add', 'correct', 'retire'] },
              targetEntryId: { type: 'string' },
              sources: { type: 'array', items: { type: 'object' } },
              evidence: { type: 'array', items: { type: 'string' } },
            },
            required: ['text'],
            additionalProperties: false,
            description: 'Optional cognition proposal for Sage; not written to cognition directly.',
          },
        },
        required: ['ticketId', 'status'],
        additionalProperties: false,
      }, (args, exec) => this.executorReport(args, exec))
      // Retrospective tools belong to reflection Executors only. Ordinary work
      // Executors and the Advisor never see them.
      if (executor && executor.executorType === 'reflection') this.registerSessionTools(register)
    }
    const prompt = isChatRole(role)
      ? chatPrompt()
      : role === 'advisor'
        ? advisorPrompt()
        : role === 'sage'
          ? this.sageSystemPrompt(sessionId)
          : executorPrompt(executor || {})
    try {
      // systemPrompt.section() requires a finite order; omitting it throws after
      // the scoped tools are registered and leaves them behind on retry.
      if (agent.ctx && agent.ctx.systemPrompt && typeof agent.ctx.systemPrompt.section === 'function') {
        try {
          // DSH calls a function-valued text with section.text(context) on
          // every assembly (every model step). The Chat prompt therefore
          // re-reads cognition/chat/ each time, with no event or dedupe.
          const sectionText = isChatRole(role)
            ? (context) => this.chatSystemPrompt(prompt, context)
            : () => prompt
          const dispose = agent.ctx.systemPrompt.section({
            name: 'ria-state-' + role,
            order: 60,
            interpolate: false,
            text: sectionText,
          })
          if (typeof dispose === 'function') pendingDisposers.push(dispose)
        } catch (error) {
          // Same retry case for the prompt section; any other failure is real.
          if (!/already registered/i.test(String(error && error.message ? error.message : error))) throw error
        }
      }
      if (isChatRole(role)) {
        if (!agent.ctx.tools || typeof agent.ctx.tools.restrict !== 'function') {
          throw new Error('Chat cannot be restricted to its own tools')
        }
        agent.ctx.tools.restrict({ allow: [] })
      } else if (role === 'advisor') {
        if (!this.restrictToReadOnly(agent)) this.pendingRestrictions.set(sessionId, role)
      } else if (role === 'sage') {
        this.restrictSage(agent)
      } else if (role === 'executor') {
        const kind = executor && executor.executorType === 'reflection' ? 'reflection' : 'work'
        // A reflection Executor must never hold write tools, even if its preset
        // mounts them: keep only read/grep/glob.
        const applied = kind === 'reflection'
          ? this.restrictToReadOnly(agent, 'Reflection Executor')
          : this.restrictExecutor(agent)
        if (!applied) this.pendingRestrictions.set(sessionId, role)
      }
    } catch (error) {
      // Do not leave a half-installed role unstricted. Roll back the scoped
      // tools/prompt and let the caller retry or fail the session creation.
      for (const dispose of pendingDisposers.reverse()) {
        try { dispose() } catch { /* already disposed */ }
      }
      throw error
    }
    this.installed.add(agent)
    this.installedRoles.set(sessionId, role)
    for (const dispose of pendingDisposers) {
      this.disposers.push(dispose)
      this.service.disposers.push(dispose)
    }
  }

  /**
   * Apply a restriction that was queued because the preset's tools were not
   * mounted yet. Called when a session is resolved again and before its next
   * step, when the tool registry is complete.
   */
  retryRestriction(agent, role) {
    const sessionId = String(agent && agent.id)
    if (!sessionId || !this.pendingRestrictions.has(sessionId)) return
    let applied = false
    try {
      if (role === 'advisor') applied = this.restrictToReadOnly(agent)
      else if (role === 'executor') {
        const executor = this.state.executor(sessionId)
        applied = executor && executor.executorType === 'reflection'
          ? this.restrictToReadOnly(agent, 'Reflection Executor')
          : this.restrictExecutor(agent)
      }
    } catch (error) {
      this.log('warn', 'could not apply ' + role + ' restriction to ' + sessionId + ': ' + String(error && error.message ? error.message : error))
      return
    }
    if (applied) this.pendingRestrictions.delete(sessionId)
  }
}
