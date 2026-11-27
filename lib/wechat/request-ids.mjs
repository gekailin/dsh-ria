// Compatibility re-export: canonical request-id definitions live in
// lib/channels/request-ids.mjs so core and channels never depend on lib/wechat/.
export {
  WECHAT_REQUEST_PREFIX,
  RIA_REQUEST_PREFIX,
  HOST_REQUEST_PREFIX,
  isWechatRequestId,
  isRiaRequestId,
  isHostRequestId,
} from '../channels/request-ids.mjs'
