import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { ReadonlyRiaStorage } from '../storage/storage.ts'
import { truncateUtf8 } from '../storage/rules.ts'
import type { Cognition, CognitionKind, CognitionScope, RiaSettings } from '../storage/types.ts'

const STYLE_DESCRIPTIONS: Record<RiaSettings['style']['preset'], string> = {
  concise: '说话简洁直接，先说结论再给证据，少用铺垫。',
  warm: '语气温暖友好，先承接用户处境，再给出清晰行动。',
  formal: '语气正式克制，用词准确，结构清楚。',
  playful: '语气轻松活泼，可适度幽默，但事实与结论必须准确。',
}

const KIND_ORDER: Record<CognitionKind, number> = {
  rule: 0,
  preference: 1,
  fact: 2,
  experience: 3,
}

export interface ChatAgentsMdSyncerOptions {
  riaRoot: string
  storage: ReadonlyRiaStorage
  getSettings: () => RiaSettings
  /** Hard budget for the generated projection; defaults to 48 KiB. */
  maxBytes?: number
}

export interface ChatAgentsMdSyncResult {
  path: string
  changed: boolean
  bytes: number
}

let tempCounter = 0

function writeAtomicProjection(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${++tempCounter}`
  let fd: number | null = null
  try {
    fd = openSync(tempPath, 'w', 0o600)
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    try { unlinkSync(tempPath) } catch { /* ignore */ }
    throw error
  }
}

function escapeInstructionBody(text: string): string {
  return text.replace(/<(\/?)system-reminder>/gi, '&lt;$1system-reminder>')
}

function scopeRank(scope: CognitionScope): number {
  if (scope === 'user') return 0
  if (scope === 'global') return 1
  return 2
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Projects low/medium-frequency mutable prompt sections into <riaRoot>/AGENTS.md.
 * DSH's native agent-instructions plugin then injects changes append-only and
 * re-injects the baseline after compaction, while the Chat system prompt stays static.
 */
export class ChatAgentsMdSyncer {
  readonly filePath: string
  private readonly storage: ReadonlyRiaStorage
  private readonly getSettings: () => RiaSettings
  private readonly maxBytes: number

  constructor(options: ChatAgentsMdSyncerOptions) {
    this.filePath = join(options.riaRoot, 'AGENTS.md')
    this.storage = options.storage
    this.getSettings = options.getSettings
    this.maxBytes = options.maxBytes ?? 48 * 1024
  }

  render(): string {
    const settings = this.getSettings()
    const cognitions = this.storage.listCognitions()
    const active = cognitions.filter(cognition => cognition.status === 'active')
    const important = active
      .filter(cognition => cognition.important && (cognition.scope === 'user' || cognition.scope === 'global'))
      .sort((a, b) => scopeRank(a.scope) - scopeRank(b.scope)
        || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
        || a.cognitionId.localeCompare(b.cognitionId))
    const ordinary = active
      .filter(cognition => !cognition.important && (cognition.scope === 'user' || cognition.scope === 'global'))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.cognitionId.localeCompare(b.cognitionId))
    const project = active
      .filter(cognition => cognition.scope.startsWith('project:'))
      .sort((a, b) => a.scope.localeCompare(b.scope) || a.cognitionId.localeCompare(b.cognitionId))
    const pendingCount = cognitions.filter(cognition => cognition.status === 'pending_review').length

    const header = [
      '# 阿汐运行时上下文（AGENTS.md）',
      '',
      '本文件由 dsh-ria 根据 state.sqlite 与 state.json 自动生成，请勿手工编辑；系统会在内容变化时自动同步。',
      '',
    ].join('\n')

    const styleSection = settings.style.enabled
      ? [
          '## 说话风格',
          `- 预设：${settings.style.preset} —— ${STYLE_DESCRIPTIONS[settings.style.preset]}`,
          '- 固定内容契约优先：风格只影响表达方式，不得改变事实、用户原话、工单结论、审批与安全边界；遇到冲突时如实转告优先。',
          ...(settings.style.custom.trim().length > 0
            ? [`- 自定义补充（≤300 字）：${escapeInstructionBody(settings.style.custom.trim().slice(0, 300))}`]
            : []),
          '',
        ].join('\n')
      : ''

    const settingsSection = [
      '## 当前运行时协作策略',
      `- observeAutoApprove: ${String(settings.observeAutoApprove)}`,
      `- approvalPolicy: ${settings.approvalPolicy}`,
      `- contextAssist: ${String(settings.contextAssist)}`,
      `- allowHighRiskSessionOps: ${String(settings.allowHighRiskSessionOps)}`,
      `- channels.paused: ${String(settings.channels.paused)}`,
      '',
    ].join('\n')

    const importantLines = important.map(cognition =>
      `- [${cognition.cognitionId}] (${cognition.scope}/${cognition.kind}) ${escapeInstructionBody(cognition.title)}\n  ${escapeInstructionBody(cognition.body)}`,
    )
    let importantSection = ['## 重要记忆（完整内联）', ...(importantLines.length === 0 ? ['- 暂无'] : importantLines), ''].join('\n')
    let fixed = header + styleSection + settingsSection + importantSection
    const omittedImportantNote = '\n- （预算不足，更多重要记忆请调用 ria_chat_query(view=\'cognitions\') 查看）\n'
    while (byteLength(fixed) > this.maxBytes && importantLines.length > 0) {
      importantLines.pop()
      importantSection = [
        '## 重要记忆（完整内联）',
        ...(importantLines.length === 0 ? ['- 暂无'] : importantLines),
        omittedImportantNote.trim(),
        '',
      ].join('\n')
      fixed = header + styleSection + settingsSection + importantSection
    }

    const sections: string[] = [fixed]
    const ordinaryLines = ordinary.map(cognition =>
      `- [${cognition.cognitionId}] (${cognition.scope}/${cognition.kind}) ${escapeInstructionBody(cognition.title)}：${escapeInstructionBody(cognition.body)}`,
    )
    let ordinaryOmitted = 0
    let ordinaryBlock = ''
    for (const line of ordinaryLines) {
      const next = ordinaryBlock.length === 0 ? line : ordinaryBlock + '\n' + line
      const candidate = [...sections, '## 其他活跃用户与全局记忆', next, ''].join('\n')
      if (byteLength(candidate) > this.maxBytes) { ordinaryOmitted += 1; continue }
      ordinaryBlock = next
    }
    sections.push(
      '## 其他活跃用户与全局记忆',
      ...(ordinaryBlock.length === 0 ? ['- 暂无'] : [ordinaryBlock]),
      ...(ordinaryOmitted > 0
        ? [`- （另有 ${ordinaryOmitted} 条未内联，请调用 ria_chat_query(view='cognitions') 查看）`]
        : []),
      '',
    )

    const workspaces = new Map(this.storage.listWorkspaces().map(workspace => [workspace.workspaceId, workspace]))
    const projectLines = project.map(cognition => {
      const workspaceId = cognition.scope.slice('project:'.length)
      const workspaceName = workspaces.get(workspaceId)?.name ?? workspaceId
      const importantMark = cognition.important ? '；重要' : ''
      return `- [${cognition.cognitionId}] (project:${workspaceName}/${cognition.kind}${importantMark}) ${escapeInstructionBody(cognition.title)}`
    })
    let projectOmitted = 0
    let projectBlock = ''
    for (const line of projectLines) {
      const next = projectBlock.length === 0 ? line : projectBlock + '\n' + line
      const candidate = [...sections, '## 项目认知索引（仅目录）', next, ''].join('\n')
      if (byteLength(candidate) > this.maxBytes) { projectOmitted += 1; continue }
      projectBlock = next
    }
    sections.push(
      '## 项目认知索引（仅目录）',
      ...(projectBlock.length === 0 ? ['- 暂无'] : [projectBlock]),
      ...(projectOmitted > 0
        ? [`- （另有 ${projectOmitted} 条未列出，请按 ria_chat_query(view='cognitions', filter={ scope: 'project:<workspaceId>' }) 查看）`]
        : []),
      '',
    )

    if (pendingCount > 0) {
      sections.push(
        `待审反思经验草稿：${pendingCount} 条（仅计数；请调用 ria_chat_query(view='cognitions', filter={ status: 'pending_review' }) 查看并经用户确认后处理）`,
        '',
      )
    }

    let content = sections.filter(section => section.length > 0).join('\n') + '\n'
    if (byteLength(content) > this.maxBytes) {
      content = truncateUtf8(content, this.maxBytes)
    }
    return content
  }

  /** Idempotent sync: identical content never touches the file (mtime/inode preserved). */
  sync(): ChatAgentsMdSyncResult {
    const content = this.render()
    const bytes = byteLength(content)
    if (existsSync(this.filePath)) {
      try {
        if (readFileSync(this.filePath, 'utf8') === content) {
          return { path: this.filePath, changed: false, bytes }
        }
      } catch { /* fall through to rewrite */ }
    }
    writeAtomicProjection(this.filePath, content)
    return { path: this.filePath, changed: true, bytes }
  }
}
