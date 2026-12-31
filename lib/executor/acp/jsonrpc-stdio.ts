// Minimal ACP JSON-RPC 2.0 transport over newline-delimited stdio.
// The transport owns only process piping, request/response correlation and
// lifecycle cleanup. ACP methods and session semantics live in AcpDriver.
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

export type JsonRpcId = number | string

export class AcpRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpRpcError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

export interface AcpStdioOptions {
  command: string
  args?: readonly string[]
  env?: NodeJS.ProcessEnv
}

export interface AcpStdioHooks {
  onNotification(method: string, params: unknown): void
  onRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown>
  onClosed(reason: string): void
  onStderr?(chunk: string): void
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Remove common credential shapes from stderr text before it reaches logs or errors. */
export function redactSensitiveStderr(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(--token(?:\s+|=))("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|api[_-]?key|key)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\b(api[_-]?key\s*[=:]\s*)([^\s"']+)/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
}

/** Redact, trim and bound a stderr summary. */
export function summarizeStderr(text: string, maxChars = 2000): string | undefined {
  const trimmed = redactSensitiveStderr(text).trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length <= maxChars ? trimmed : `…${trimmed.slice(-(maxChars - 1))}`
}

export class AcpStdioConnection {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly reader: ReturnType<typeof createInterface>
  private readonly hooks: AcpStdioHooks
  private readonly pending = new Map<JsonRpcId, PendingRequest>()
  private nextRequestId = 1
  private closed = false
  private closeReason = ''
  private stderrTail = ''

  constructor(options: AcpStdioOptions, hooks: AcpStdioHooks) {
    this.hooks = hooks
    this.child = spawn(options.command, [...(options.args ?? [])], {
      env: options.env ?? process.env,
      stdio: 'pipe',
      windowsHide: true,
    })
    this.child.stderr.setEncoding('utf8')
    this.reader = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    this.reader.on('line', line => { this.handleLine(line) })
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8000)
      try { this.hooks.onStderr?.(chunk) } catch { /* stderr hooks never break the stream */ }
    })
    this.child.on('error', error => { this.fail(`ACP agent process error: ${error.message}`) })
    this.child.on('close', (code, signal) => {
      const detail = [code === null ? undefined : `code=${code}`, signal === null ? undefined : `signal=${signal}`].filter(part => part !== undefined).join(', ')
      this.fail(`ACP agent process exited${detail.length > 0 ? ` (${detail})` : ''}`)
    })
    this.child.stdout.on('close', () => { this.fail('ACP agent stdout closed') })
    this.child.stdin.on('error', error => { this.fail(`ACP agent stdin error: ${error.message}`) })
  }

  get isClosed(): boolean {
    return this.closed
  }

  get lastStderr(): string {
    return this.stderrTail.trim()
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AcpRpcError(-32000, `ACP connection closed: ${this.closeReason}`))
    }
    const id = this.nextRequestId
    this.nextRequestId += 1
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  close(): void {
    this.fail('ACP connection closed')
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) return
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      this.fail('ACP agent stdin closed')
      return
    }
    const encoded = JSON.stringify(message)
    try {
      this.child.stdin.write(`${encoded}\n`)
    } catch (error) {
      this.fail(`ACP agent write failed: ${errorMessage(error)}`)
    }
  }

  private handleLine(raw: string): void {
    const line = raw.trim()
    if (line.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    const message = asRecord(parsed)
    if (!message) return
    const idValue = message.id
    const methodValue = message.method
    if (typeof methodValue === 'string') {
      if (isJsonRpcId(idValue)) {
        void this.dispatchIncomingRequest(methodValue, message.params, idValue)
      } else {
        try { this.hooks.onNotification(methodValue, message.params) } catch { /* notification failures must not break the stream */ }
      }
      return
    }
    if (!isJsonRpcId(idValue)) return
    const pending = this.pending.get(idValue)
    if (!pending) return
    this.pending.delete(idValue)
    const errorRecord = asRecord(message.error)
    if (errorRecord) {
      const code = typeof errorRecord.code === 'number' ? errorRecord.code : -32603
      const text = typeof errorRecord.message === 'string' ? errorRecord.message : 'ACP request failed'
      pending.reject(new AcpRpcError(code, text, errorRecord.data))
      return
    }
    pending.resolve(message.result)
  }

  private async dispatchIncomingRequest(method: string, params: unknown, id: JsonRpcId): Promise<void> {
    try {
      const result = await this.hooks.onRequest(method, params, id)
      if (this.closed) return
      this.write({ jsonrpc: '2.0', id, result: result === undefined ? null : result })
    } catch (error) {
      if (this.closed) return
      if (error instanceof AcpRpcError) {
        this.write({
          jsonrpc: '2.0',
          id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data === undefined ? {} : { data: error.data }),
          },
        })
        return
      }
      this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: errorMessage(error) } })
    }
  }

  private fail(reason: string): void {
    if (this.closed) return
    this.closed = true
    const stderr = summarizeStderr(this.stderrTail)
    const suffix = stderr === undefined ? '' : `; stderr: ${stderr}`
    const fullReason = `${reason}${suffix}`
    this.closeReason = fullReason
    const error = new AcpRpcError(-32000, `ACP connection closed: ${fullReason}`)
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    try { this.reader.close() } catch { /* reader already closed */ }
    try { this.child.stdin.destroy() } catch { /* stdin already closed */ }
    try { if (!this.child.killed) this.child.kill('SIGTERM') } catch { /* process already gone */ }
    try { this.hooks.onClosed(fullReason) } catch { /* driver cleanup failures are isolated */ }
  }
}
