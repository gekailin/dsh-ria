// Pure structured-report parsing helpers shared by onboarding and reflection appliers.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return false
  return date.toISOString().slice(0, 10) === value
}

function findMatchingBrace(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function parseObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  const end = findMatchingBrace(text, start)
  if (end < 0) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function codeFenceCandidates(text: string): string[] {
  const out: string[] = []
  const pattern = /```(?:json)?\s*([\s\S]*?)```/gi
  let match = pattern.exec(text)
  while (match !== null) {
    const content = match[1]
    if (typeof content === 'string' && content.trim().length > 0) out.push(content)
    match = pattern.exec(text)
  }
  return out
}

/**
 * Extracts the first JSON object from a model reply, accepting both a raw body and
 * Markdown-fenced blocks. Returns null when no object can be parsed.
 */
export function extractStructuredObject(text: string | null | undefined): Record<string, unknown> | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  for (const candidate of codeFenceCandidates(trimmed)) {
    const parsed = parseObject(candidate)
    if (parsed !== null) return parsed
  }
  return parseObject(trimmed)
}
