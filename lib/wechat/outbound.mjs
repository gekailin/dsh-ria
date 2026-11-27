// Compatibility re-export shim. Canonical implementation lives in
// lib/channels/shared/outbound.mjs.
export {
  OUTBOUND_KINDS,
  Outbound,
  PauseError,
  chunk,
  protectChunkBoundary,
} from '../channels/shared/outbound.mjs'
