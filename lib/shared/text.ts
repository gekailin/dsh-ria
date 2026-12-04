// Shared text helpers for new code.
/** Unicode code-point safe truncation with an optional suffix. */
export function clip(value, maxChars, suffix = '…') {
  const text = String(value === null || value === undefined ? '' : value)
  const chars = [...text]
  const limit = Number.isSafeInteger(maxChars) && maxChars >= 0 ? maxChars : 0
  if (chars.length <= limit) return text
  return chars.slice(0, limit).join('') + suffix
}

/**
 * Head+tail sampling for long inputs whose conclusion lives at the end.
 *
 * clip() keeps only the head, so a closing sentence ("conclusion: done") is the
 * first thing to disappear from a long reply. This keeps the final `tail`
 * characters intact and marks the omitted middle with an explicit count, so a
 * reader (an LLM judge) can tell "sampled" apart from "unfinished".
 * Short inputs pass through untouched.
 * @param {*} value - input text.
 * @param {{head?: number, tail?: number}} [options] - character budgets.
 * @returns {string} the original text, or head + marker + tail.
 */
export function clipHeadTail(value, { head = 3000, tail = 1500 }: Record<string, any> = {}) {
  const text = String(value === null || value === undefined ? '' : value)
  const chars = [...text]
  const h = Number.isSafeInteger(head) && head > 0 ? head : 0
  const t = Number.isSafeInteger(tail) && tail > 0 ? tail : 0
  if (chars.length <= h + t) return text
  const omitted = chars.length - h - t
  return chars.slice(0, h).join('') + '\n…[中间省略 ' + omitted + ' 字符]…\n' + chars.slice(chars.length - t).join('')
}

/** Character and UTF-8 byte counts; callers must not use .length directly. */
export function measureText(value) {
  const text = String(value === null || value === undefined ? '' : value)
  return {
    chars: [...text].length,
    bytes: Buffer.byteLength(text, 'utf8'),
  }
}

/** Detect a supported image from its magic bytes; null when unknown. */
export function imageMediaType(bytes) {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 6 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif'
  if (buffer.length >= 12 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'image/webp'
  return null
}

/** Tokenize latin words and CJK bigrams for lightweight text search. */
export function tokenize(value) {
  const tokens = new Set()
  const body = String(value == null ? '' : value).toLowerCase()
  for (const word of body.match(/[a-z0-9][a-z0-9_.#-]*/g) || []) {
    if (word.length >= 2) tokens.add(word)
  }
  for (const run of body.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2))
  }
  return tokens
}

/** Deep-clone a JSON-serializable value. */
export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

/** Redact common API tokens, keys, and credential assignments from free text. */
export function redactSecrets(value, { replacement = '[redacted]' }: Record<string, any> = {}) {
  return String(value == null ? '' : value)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer ' + replacement)
    .replace(/\b(?:sk-|ghp_|xox[bap]-)[A-Za-z0-9_-]{8,}/g, replacement)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, replacement)
    .replace(/((?:"?(?:[A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|cookie|authorization)[A-Za-z0-9_]*)"?\s*[:=]\s*))(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1' + replacement)
}

/** Abort-aware sleep helper shared across channels and transport loops. */
export function sleep(ms, signal = null) {
  return new Promise<void>((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    function cleanup() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    function onAbort() {
      cleanup()
      reject(signal.reason || new Error('aborted'))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}
