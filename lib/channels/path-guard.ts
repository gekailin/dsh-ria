import { realpathSync, statSync } from 'node:fs'
import { basename, extname, sep } from 'node:path'
import { appendDailyLog } from '../storage/daily-logs.ts'

const MAX_BYTES = 20 * 1024 * 1024

const SENSITIVE_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.git'])

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\..*/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /^id_ecdsa/i,
  /^credentials/i,
  /secret/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /\.kubeconfig$/i,
  /^state\.sqlite/i,
]

const SAFE_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'zip', 'gz', 'tar', '7z', 'rar',
  'txt', 'md', 'csv', 'json', 'html', 'xml', 'yml', 'yaml', 'log',
  'png', 'jpg', 'jpeg', 'gif', 'webp',
])

export interface ChannelPathGuardOptions {
  riaRoot: string
  channelId?: string
  now?: () => number
  retentionDays?: number
}

export type ChannelPathGuardResult =
  | { ok: true; realPath: string; fileName: string; bytes: number }
  | { ok: false; reason: string }

function auditDenied(options: ChannelPathGuardOptions, filePath: string, reason: string): void {
  try {
    appendDailyLog(
      options.riaRoot,
      'audit',
      {
        event: 'channel.send_denied',
        ...(options.channelId === undefined ? {} : { channelId: options.channelId }),
        filePath,
        reason,
      },
      options.now ? options.now() : Date.now(),
      options.retentionDays ?? 90,
    )
  } catch {
    // The guard must still reject when audit logging itself is unavailable.
  }
}

/**
 * Resolve symlinks, then enforce the outbound channel blacklist, regular-file
 * and size rules. Every rejection is audited and fail-closed.
 */
export function validateOutboundPath(
  rawPath: string,
  options: ChannelPathGuardOptions,
): ChannelPathGuardResult {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    const reason = '路径为空'
    auditDenied(options, String(rawPath), reason)
    return { ok: false, reason }
  }
  let realPath: string
  try {
    realPath = realpathSync(rawPath)
  } catch {
    const reason = '文件不存在或无法解析路径'
    auditDenied(options, rawPath, reason)
    return { ok: false, reason }
  }
  let stat
  try {
    stat = statSync(realPath)
  } catch {
    const reason = '无法读取文件状态'
    auditDenied(options, rawPath, reason)
    return { ok: false, reason }
  }
  if (!stat.isFile()) {
    const reason = '只允许发送常规文件'
    auditDenied(options, realPath, reason)
    return { ok: false, reason }
  }
  const segments = realPath.split(sep).filter(segment => segment.length > 0)
  for (const segment of segments) {
    if (SENSITIVE_DIRS.has(segment.toLowerCase())) {
      const reason = `命中敏感目录段：${segment}`
      auditDenied(options, realPath, reason)
      return { ok: false, reason }
    }
  }
  const fileName = basename(realPath)
  for (const pattern of SENSITIVE_FILE_PATTERNS) {
    if (pattern.test(fileName)) {
      const reason = '命中敏感文件名'
      auditDenied(options, realPath, reason)
      return { ok: false, reason }
    }
  }
  if (stat.size > MAX_BYTES) {
    const reason = '文件超过 20 MiB 上限'
    auditDenied(options, realPath, reason)
    return { ok: false, reason }
  }
  const extension = extname(fileName).replace(/^\./, '').toLowerCase()
  if (!SAFE_EXTENSIONS.has(extension)) {
    const reason = `扩展名不在允许清单：${extension || '(无)'}`
    auditDenied(options, realPath, reason)
    return { ok: false, reason }
  }
  return { ok: true, realPath, fileName, bytes: stat.size }
}

export const CHANNEL_OUTBOUND_MAX_BYTES = MAX_BYTES
export const CHANNEL_OUTBOUND_EXTENSIONS: ReadonlySet<string> = SAFE_EXTENSIONS
