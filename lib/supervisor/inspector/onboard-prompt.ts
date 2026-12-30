import { ONBOARD_TICKET_MARKER } from './markers.ts'

export type OnboardMode = 'full' | 'sessions_only' | 'degraded_transcript'

export interface OnboardPromptInput {
  mode: OnboardMode
  locator: { driverId: string; cwd: string }
  workspaceName?: string | null
  workspaceOverview?: string | null
  onboardedHead?: string | null
  /** Latest head observed by the driver (or null when the driver cannot expose one). */
  workspaceHead?: string | null
  sessionIds?: readonly string[]
  /** True only for a local driver that offers a strong read-only inspector. */
  localFsAllowed?: boolean
  reason?: string
}

export { ONBOARD_TICKET_MARKER }

export const INSPECTOR_SESSION_REVIEW_WORKFLOW = '渐进式会话复盘工作流（仅使用已挂载的 ria_inspector_* 只读工具）：1) ria_inspector_list_sessions 浏览/筛选会话并查看 Ria 纳管画像；2) ria_inspector_session_summary 查看规模、耗时、Token/缓存、工具画像、异常结局与父子谱系；3) ria_inspector_diagnose 做工具失败聚类、/tmp 缺失、异常中断、文件热点、后台等待、重试 6 类确定性诊断；4) ria_inspector_turn_outline（长会话可传 compact: true，每页至多 200 轮）或 ria_inspector_search_events 定位关键轮次；5) ria_inspector_read_turns 以 messages / tools / full 粒度下钻 1–10 轮。'

export function onboardModeLabel(mode: OnboardMode): string {
  if (mode === 'full') return '完整摸底（仓库 + 会话）'
  if (mode === 'sessions_only') return '增量会话画像（保持既有仓库画像）'
  return '降级会话回查画像（禁止本地 FS）'
}

export function buildOnboardPrompt(input: OnboardPromptInput): string {
  const lines: string[] = []
  const localFsAllowed = input.localFsAllowed === true
  const mode = input.mode
  lines.push(`${ONBOARD_TICKET_MARKER} mode=${mode} driver=${input.locator.driverId} cwd=${input.locator.cwd}`)
  lines.push(`你是阿汐的只读工作区摸底 Inspector，本次模式：${mode}（${onboardModeLabel(mode)}）。`)
  lines.push('整个任务必须严格只读：不得修改任何文件、不得写入状态库、不得创建/取消/更新工单、不得调用 bash / write / edit / apply_patch 等任何写工具。')
  if (mode === 'degraded_transcript') {
    lines.push('可用只读工具：ria_session_list（列会话元数据）、ria_session_events（分页只读回查会话历史）、ria_inspector_storage_read（只读查询 ticket_events / cognition_events / plans / verify_log_projections 与日志）。')
  } else {
    lines.push('可用只读工具：ria_inspector_storage_read（只读查询 ticket_events / cognition_events / plans / verify_log_projections 与日志）与 6 个会话复盘只读工具（ria_inspector_list_sessions / ria_inspector_session_summary / ria_inspector_turn_outline / ria_inspector_read_turns / ria_inspector_diagnose / ria_inspector_search_events）。')
    lines.push(INSPECTOR_SESSION_REVIEW_WORKFLOW)
  }
  if (input.reason !== undefined && input.reason.trim().length > 0) {
    lines.push(`触发原因：${input.reason.trim()}`)
  }
  lines.push('')
  if (mode === 'full') {
    if (localFsAllowed) {
      lines.push(`- 本工作区属于本机驱动（driverId=${input.locator.driverId}），可在目标工作区 ${input.locator.cwd} 内使用只读 read / glob / grep 查看代码结构；不要读取工作区外的本机文件。`)
    } else {
      lines.push(`- 本工作区属于非本机或非同机部署的驱动（driverId=${input.locator.driverId}）：严禁访问 Master 本机文件系统、严禁读取本机同名路径、严禁拉起本机 DSH 会话或使用本机 read/glob/grep；只能在目标驱动/远端工作区 ${input.locator.cwd} 的只读视角内读取（若驱动提供只读工具），否则仅使用 ria_inspector_storage_read 与 ria_inspector_* 会话复盘只读工具回查目标会话。`)
    }
    lines.push('- 请梳理工作区整体画像：技术栈、目录结构、入口、构建/测试命令、约定与风险，并同时更新各纳管会话画像。')
  } else if (mode === 'sessions_only') {
    lines.push('- 工作区代码画像已有且仍新鲜：本次只做增量会话画像，不要重新读取仓库文件、不要触碰本地 FS。')
    lines.push('- 只能使用 ria_inspector_storage_read 与 ria_inspector_* 会话复盘只读工具回查下列会话的元数据与历史，并据此补充 sessionTags 与（如有必要的）会话总览。')
  } else {
    lines.push('- 目标驱动不具备强只读 Inspector 能力或不在本机：禁止使用 read / glob / grep / bash 等任何文件系统工具，严禁触碰 Master 本地 FS、严禁读取本机路径或本机同名目录。')
    lines.push('- 只能使用 ria_session_list / ria_session_events / ria_inspector_storage_read 只读回查目标会话历史与元信息，并基于会话内容输出会话画像；overview 只描述会话工作内容，绝不描述本机仓库。')
  }
  lines.push('')
  lines.push('工作区上下文：')
  lines.push(`- workspaceName: ${input.workspaceName ?? '（未命名）'}`)
  lines.push(`- driverId: ${input.locator.driverId}`)
  lines.push(`- cwd: ${input.locator.cwd}`)
  if (input.workspaceOverview !== undefined && input.workspaceOverview !== null && input.workspaceOverview.trim().length > 0) {
    lines.push(`- 既有 overview（可增量修订）：${input.workspaceOverview}`)
  }
  if (input.onboardedHead !== undefined && input.onboardedHead !== null && input.onboardedHead.trim().length > 0) {
    lines.push(`- 既有 onboardedHead: ${input.onboardedHead}`)
  }
  if (input.workspaceHead !== undefined && input.workspaceHead !== null && input.workspaceHead.trim().length > 0) {
    lines.push(`- 当前探测到的 Git HEAD: ${input.workspaceHead}（请在 JSON 的 onboardedHead 原样回填；若无法确认则省略该字段）`)
  }
  const sessionIds = input.sessionIds ?? []
  if (sessionIds.length > 0) {
    lines.push(`- 本次需要画像的会话 executorId：${sessionIds.join(', ')}`)
  } else {
    lines.push('- 本次需要覆盖该工作区全部受管会话（mode !== unfollowed 且未归档）。')
  }
  lines.push('')
  lines.push('输出规范：最终回复必须是且仅是一个 JSON 代码块（```json ... ```），禁止附带额外解释。结构：')
  lines.push('{')
  lines.push('  "overview": "工作区整体概览（必须非空；sessions_only/degraded_transcript 可侧重会话总览）",')
  lines.push('  "onboardedHead": "当前 Git HEAD（仅 full 模式且已提供/可确定时填写，否则省略该字段）",')
  lines.push('  "sessionTags": { "<executorId>": ["标签1", "标签2"] },')
  lines.push('  "cognitions": [')
  lines.push('    { "kind": "fact", "title": "简短标题", "body": "具体内容（仅项目级事实）" },')
  lines.push('    { "kind": "rule", "title": "简短标题", "body": "具体内容（仅项目级规范）" }')
  lines.push('  ]')
  lines.push('}')
  lines.push('')
  lines.push('硬约束：')
  lines.push('- sessionTags 只允许出现本工作区当前纳管且未取关/未归档的 executorId；不要给已取关会话打标签。')
  lines.push('- sessionTags 只写入自动标签（tags）；严禁写入或修改 posTags / negTags。')
  lines.push('- cognitions 只允许 kind=fact 或 kind=rule 的项目级条目；严禁设置 important，严禁覆盖、合并、废弃 source=user 条目，严禁与已有 active 条目重复标题。')
  lines.push('- 不要输出 important / posTags / negTags 等用户主权字段；任何自动流程无权修改它们。')
  lines.push('- 不得静默修复或重建任何投影/日志，只如实回报观察结果。')
  return lines.join('\n')
}
