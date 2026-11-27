// Canonical request-id namespaces for Ria and all chat channels.
// Ria uses the prefix to tell which channel a queued user message came from;
// the matching channel resumes its own outbound mirror and the others pause
// theirs, so a reply is not duplicated across connected channels.

export const WECHAT_REQUEST_PREFIX = 'wx_'
export const RIA_REQUEST_PREFIX = 'ria_'
const LEGACY_RIA_REQUEST_PREFIX = 'host_'
export const HOST_REQUEST_PREFIX = LEGACY_RIA_REQUEST_PREFIX
export const WECHAT_CLAW_REQUEST_PREFIX = 'wc_'
export const QQ_REQUEST_PREFIX = 'qq_'

export function isWechatRequestId(value) {
  return typeof value === 'string' && value.startsWith(WECHAT_REQUEST_PREFIX)
}

/** True for ids minted by dsh-ria, including legacy host_ ids. */
export function isRiaRequestId(value) {
  return typeof value === 'string'
    && (value.startsWith(RIA_REQUEST_PREFIX) || value.startsWith(LEGACY_RIA_REQUEST_PREFIX))
}

/** @deprecated Use isRiaRequestId. Kept for older callers and stored ids. */
export function isHostRequestId(value) {
  return isRiaRequestId(value)
}

export function isWechatClawRequestId(value) {
  return typeof value === 'string' && value.startsWith(WECHAT_CLAW_REQUEST_PREFIX)
}

export function isQqRequestId(value) {
  return typeof value === 'string' && value.startsWith(QQ_REQUEST_PREFIX)
}

export function isForeignChannelRequestId(value, ownPrefix) {
  if (typeof value !== 'string' || !value) return false
  if (isRiaRequestId(value)) return false
  return !value.startsWith(ownPrefix)
}
