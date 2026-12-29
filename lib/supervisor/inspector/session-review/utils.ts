/** Shared pure helpers: redaction, text extraction, and formatting. */

import type { StrippedUserNoise, TruncateResult } from './types.ts'

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})/g, '[REDACTED_KEY]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})/g, '[REDACTED_GH_TOKEN]'],
  [/\b(xox[baprs]-[A-Za-z0-9-]{10,})/g, '[REDACTED_SLACK_TOKEN]'],
  [/\b(AIza[0-9A-Za-z_-]{30,})/g, '[REDACTED_API_KEY]'],
  [/(Authorization\s*[:=]\s*Bearer\s+)([^\s"'`]+)/gi, '$1[REDACTED_TOKEN]'],
  [/(\bBearer\s+)([A-Za-z0-9._-]{20,})/g, '$1[REDACTED_TOKEN]'],
  [/((?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD)["']?\s*[:=]\s*["']?)([^\s"',}\]\n]{8,})/gi, '$1[REDACTED]'],
]

export function redactText(text: string, enabled = true): string {
  if (!enabled || typeof text !== 'string' || text.length === 0) return text
  let out = text
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep)
  }
  return out
}

export function truncateDetailed(text: string | null | undefined, maxChars: number): TruncateResult {
  if (typeof text !== 'string') return { text: '', truncated: false, originalChars: 0 }
  const originalChars = text.length
  if (!maxChars || maxChars <= 0 || originalChars <= maxChars) {
    return { text, truncated: false, originalChars }
  }
  const headChars = Math.max(1, Math.ceil(maxChars * 0.6))
  const tailChars = Math.max(0, maxChars - headChars)
  const omitted = originalChars - headChars - tailChars
  if (omitted <= 0) return { text, truncated: false, originalChars }
  const marker = ' ...[omitted ' + omitted + ' chars]... '
  if (headChars + marker.length + tailChars >= originalChars) {
    return { text, truncated: false, originalChars }
  }
  const head = text.slice(0, headChars)
  const tail = tailChars > 0 ? text.slice(originalChars - tailChars) : ''
  return { text: head + marker + tail, truncated: true, originalChars }
}

export function truncate(text: string | null | undefined, maxChars: number): string {
  return truncateDetailed(text, maxChars).text
}

export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (block && typeof block === 'object') {
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text)
      } else if (b.type === 'image') {
        parts.push('[image]')
      }
    }
  }
  return parts.join('\n')
}

export function extractReasoningContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object') {
      const b = block as Record<string, unknown>
      if ((b.type === 'reasoning' || b.type === 'thinking') && typeof b.text === 'string') {
        parts.push(b.text)
      } else if ((b.type === 'reasoning' || b.type === 'thinking') && typeof b.thinking === 'string') {
        parts.push(b.thinking)
      }
    }
  }
  return parts.join('\n')
}

export function stripUserNoiseDetailed(raw: unknown): {
  text: string
  stripped: StrippedUserNoise | null
} {
  if (typeof raw !== 'string') return { text: '', stripped: null }
  let systemReminders = 0
  let timeHeaders = 0
  let s = raw
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, () => {
    systemReminders += 1
    return ''
  })
  for (const re of [
    /Time sampled while preparing turn[^\n]*\n?/g,
    /Browser time zone for this request:[^\n]*\n?/g,
    /Elapsed since the preceding model-visible message:[^\n]*\n?/g,
  ]) {
    s = s.replace(re, () => {
      timeHeaders += 1
      return ''
    })
  }
  const stripped: StrippedUserNoise | null =
    systemReminders > 0 || timeHeaders > 0
      ? {
          ...(systemReminders > 0 ? { systemReminders } : {}),
          ...(timeHeaders > 0 ? { timeHeaders } : {}),
        }
      : null
  return { text: s.trim(), stripped }
}

export function stripUserNoise(raw: unknown): string {
  return stripUserNoiseDetailed(raw).text
}

export function safeParseJson(raw: unknown): unknown {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return { _raw: raw }
  }
}

export function parseTimeMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms)) return ms
  }
  return undefined
}

export function toIso(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

const SHELL_META_LINE_RE = /^(?:\[(?:stderr|stdout)\]|\[exit code:\s*-?\d+\]|File sandbox:)/i

export function normalizeErrorSignature(text: string, exitCode?: number | null): string {
  if (!text) {
    return typeof exitCode === 'number' ? `exit_code_${exitCode} (no output)` : 'unknown_error'
  }
  const allLines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0)
  const contentLines = allLines.filter(l => !SHELL_META_LINE_RE.test(l))

  if (contentLines.length === 0) {
    return typeof exitCode === 'number' ? `exit_code_${exitCode} (no output)` : 'unknown_error'
  }

  if (contentLines.length === 1 && contentLines[0] === '(no output)') {
    return typeof exitCode === 'number' ? `exit_code_${exitCode} (no output)` : '(no output)'
  }

  let coreLine = contentLines[0] ?? ''
  if (contentLines.some(l => l.startsWith('Traceback (most recent call last):'))) {
    // Pick the final exception line rather than the generic Traceback header
    coreLine = contentLines[contentLines.length - 1] ?? coreLine
  } else {
    // If output starts with stdout lines followed by a [stderr] block, prefer the first line inside [stderr]
    const stderrIdx = allLines.findIndex(l => /^\[stderr\]$/i.test(l))
    if (stderrIdx >= 0) {
      for (let i = stderrIdx + 1; i < allLines.length; i++) {
        const candidate = allLines[i]
        if (candidate !== undefined && !SHELL_META_LINE_RE.test(candidate)) {
          coreLine = candidate
          break
        }
      }
    }
  }

  return coreLine
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/\/tmp\/[\w./-]+/g, '/tmp/<PATH>')
    .replace(/\/(?:home|Users|var|etc|opt|usr)\/[\w./-]+/g, '<PATH>')
    .replace(/line \d+/gi, 'line <N>')
    .replace(/:\d+:\d+/g, ':<L>:<C>')
    .replace(/\b\d{4,}\b/g, '<NUM>')
    .slice(0, 140)
}
