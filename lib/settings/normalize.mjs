// Settings normalization and Shanghai reflection schedule math.
import { STYLE_BOUNDARIES, STYLE_PRESET_PROMPTS } from '../prompts/chat.mjs'
import { isReflectionDate } from '../reflection/state.mjs'

export const WECHAT_CLAW_IMAGE_FIXED = Object.freeze({ inbound: true, outbound: true })
export const REFLECTION_SETTINGS_DEFAULTS = Object.freeze({
  enabled: false,
  cadence: 'daily',
  time: '23:40',
  weekday: 1,
})
export const REFLECTION_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/
export const REFLECTION_WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
export const REFLECTION_DAY_MS = 24 * 60 * 60 * 1000

const now = () => Date.now()

export function normalizeRelaySettings(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const number = Number(raw.maxChars)
  return { maxChars: Number.isFinite(number) && number >= 0 ? Math.floor(number) : 400 }
}

export const STYLE_SETTINGS_DEFAULTS = Object.freeze({
  enabled: false,
  preset: 'concise',
  custom: '',
})
export const STYLE_PRESETS = Object.freeze(['concise', 'warm', 'formal', 'playful'])
const STYLE_CUSTOM_LIMIT = 300

function styleCustomLength(value) {
  return Array.from(String(value === null || value === undefined ? '' : value)).length
}

/** Normalise the three stored style fields; unknown fields and invalid values never persist. */
export function normalizeStyleSettings(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const preset = STYLE_PRESETS.includes(raw.preset) ? raw.preset : STYLE_SETTINGS_DEFAULTS.preset
  const custom = Array.from(String(raw.custom === null || raw.custom === undefined ? '' : raw.custom)).slice(0, STYLE_CUSTOM_LIMIT).join('')
  return {
    enabled: raw.enabled === true,
    preset,
    custom,
  }
}

/** The complete Voice section, or '' when the style is off. This is the only source of the text. */
export function voicePrompt(value) {
  const style = normalizeStyleSettings(value)
  if (!style.enabled) return ''
  // A custom style fully replaces the preset text; it is not appended to it.
  // The fixed boundaries below still apply because they are the content
  // contract, not a default style.
  const voice = style.custom || STYLE_PRESET_PROMPTS[style.preset]
  const lines = [
    voice,
    '边界（固定写死，与预设无关）：',
    ...STYLE_BOUNDARIES.map(line => '- ' + line),
  ]
  return lines.join('\n')
}

/** Keep unknown reflection fields while normalising the fields the plugin owns. */
export function normalizeReflectionSettings(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const next = { ...REFLECTION_SETTINGS_DEFAULTS, ...raw }
  next.enabled = raw.enabled === true
  next.cadence = raw.cadence === 'weekly' ? 'weekly' : 'daily'
  next.time = typeof raw.time === 'string' && REFLECTION_TIME_PATTERN.test(raw.time) ? raw.time : REFLECTION_SETTINGS_DEFAULTS.time
  next.weekday = Number.isInteger(raw.weekday) && raw.weekday >= 1 && raw.weekday <= 7 ? raw.weekday : REFLECTION_SETTINGS_DEFAULTS.weekday
  // Reflection now follows Ria's default model. Drop the retired per-run model
  // override keys from old state so they cannot be read or written again.
  for (const key of ['model', 'provider', 'reasoningEffort']) delete next[key]
  return next
}

/**
 * Optional approval shortcut for managed Executors. Disabled by default. state owns
 * its own risk policy (lib/core/risk.mjs); this whitelist is independent of the
 * host approval UI and applies to automatic decisions only.
 */
export function normalizeApprovalAutoAllow(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const tools = Array.isArray(raw.tools)
    ? [...new Set(raw.tools.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))].slice(0, 20)
    : []
  return { enabled: raw.enabled === true, tools }
}

/** Asia/Shanghai has no DST, so a fixed +08:00 shift is exact. */
function shanghaiDateParts(ms) {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000)
  const weekday = shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay()
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday,
  }
}

function shanghaiDayNumber(parts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day) / REFLECTION_DAY_MS
}

function shanghaiDayFromNumber(dayNumber) {
  const date = new Date(dayNumber * REFLECTION_DAY_MS)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

function reflectionOccurrenceAt(parts, time) {
  const [hour, minute] = String(time).split(':').map(Number)
  return Date.UTC(parts.year, parts.month - 1, parts.day, hour - 8, minute, 0, 0)
}

function reflectionOccurrenceOffset(settings, at, direction) {
  const parts = shanghaiDateParts(at)
  const day = shanghaiDayNumber(parts)
  if (settings.cadence !== 'weekly') {
    let candidate = reflectionOccurrenceAt(parts, settings.time)
    if (direction > 0) return candidate > at ? candidate : candidate + REFLECTION_DAY_MS
    return candidate <= at ? candidate : candidate - REFLECTION_DAY_MS
  }
  const delta = direction > 0
    ? (settings.weekday - parts.weekday + 7) % 7
    : (parts.weekday - settings.weekday + 7) % 7
  let candidate = reflectionOccurrenceAt(shanghaiDayFromNumber(day + direction * delta), settings.time)
  if (direction > 0) {
    if (candidate <= at) candidate = reflectionOccurrenceAt(shanghaiDayFromNumber(day + delta + 7), settings.time)
  } else if (candidate > at) {
    candidate = reflectionOccurrenceAt(shanghaiDayFromNumber(day - delta - 7), settings.time)
  }
  return candidate
}

export function nextReflectionOccurrence(settings, at = now()) {
  return reflectionOccurrenceOffset(settings, at, 1)
}

export function previousReflectionOccurrence(settings, at = now()) {
  return reflectionOccurrenceOffset(settings, at, -1)
}

export const ADVISOR_TIMEOUT_DEFAULT_MS = 90_000
export const ADVISOR_TIMEOUT_MIN_MS = 5_000
export const ADVISOR_TIMEOUT_MAX_MS = 600_000
export const ADVISOR_MAX_TOKENS_DEFAULT = 8192
export const ADVISOR_MAX_TOKENS_MIN = 256
export const ADVISOR_MAX_TOKENS_MAX = 32_768

/** Bound the Advisor call timeout; a missing/invalid value keeps the default. */
export function normalizeAdvisorTimeoutMs(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return ADVISOR_TIMEOUT_DEFAULT_MS
  return Math.min(ADVISOR_TIMEOUT_MAX_MS, Math.max(ADVISOR_TIMEOUT_MIN_MS, Math.round(number)))
}

/** Bound the Advisor output cap; a missing/invalid value keeps the default. */
export function normalizeAdvisorMaxTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return ADVISOR_MAX_TOKENS_DEFAULT
  return Math.min(ADVISOR_MAX_TOKENS_MAX, Math.max(ADVISOR_MAX_TOKENS_MIN, Math.round(number)))
}

export function reflectionRrule(settings, at = now()) {
  const occurrence = nextReflectionOccurrence(settings, at)
  const parts = shanghaiDateParts(occurrence)
  const hour = String(settings.time).slice(0, 2)
  const minute = String(settings.time).slice(3, 5)
  const pad = value => String(value).padStart(2, '0')
  const start = String(parts.year) + pad(parts.month) + pad(parts.day) + 'T' + hour + minute + '00'
  const rule = settings.cadence === 'weekly'
    ? 'FREQ=WEEKLY;BYDAY=' + REFLECTION_WEEKDAYS[settings.weekday - 1]
    : 'FREQ=DAILY'
  return 'DTSTART;TZID=Asia/Shanghai:' + start + '\nRRULE:' + rule
}

export function reflectionDueAt(settings, forDate, at = now()) {
  if (!settings || typeof settings.time !== 'string') return null
  const value = forDate && isReflectionDate(forDate)
    ? reflectionOccurrenceAt({ year: Number(String(forDate).split('-')[0]), month: Number(String(forDate).split('-')[1]), day: Number(String(forDate).split('-')[2]) }, settings.time)
    : reflectionOccurrenceAt(shanghaiDateParts(at), settings.time)
  // An unparsable time (e.g. '') yields NaN; callers serialize this value, so
  // normalize to null instead of leaking a non-JSON number.
  return Number.isFinite(value) ? value : null
}
