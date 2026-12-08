import { describeDataset, hydrateDatasets } from './core/datasetAnalyzer'
import type { ActionRecord, ChatMessage } from './types'

/**
 * 喂给 LLM 的"跨轮上下文"在这里统一出口（orchestrator / 报告生成 / 分析代码生成都从这里拿，不各自裁剪）。
 *
 * 分层（对应业界 Codex / Claude Code / Manus 的共同做法，全部领域无关，不出现任何业务字段）：
 *  - 近期轮次：消息原文 + 该轮 Action Record（"上一轮到底做了什么"，含失败）。
 *  - 远期轮次：超 token 预算时先把旧 Action Record 清成"调用+句柄"（可恢复压缩：数据在数据集仓库里随时可取），
 *    还超就把最旧的几轮交给 summarize 压成一段 handoff 摘要。
 *  - Working Set：当前对话涉及的数据集句柄（id/来源/行数/字段/是否还活着），每轮从数据集仓库现读、放在
 *    最新一条用户消息之前。它不经过任何摘要，所以压缩再多轮句柄也不丢。
 * 这些都是"信息"不是"约束"：是否复用某份数据集仍由模型自己判断，只是它终于有依据判断。
 */

/** 历史部分的 token 预算（估算值）。远小于模型窗口：注意力是稀缺资源，不是窗口塞满才算用完 */
export const HISTORY_TOKEN_BUDGET = 20_000
/** 最近这几条 assistant 消息的 Action Record 保持完整，更早的先被清成"仅调用+句柄" */
const FULL_ACTION_RECENT_ASSISTANTS = 4
/** 摘要之后至少原样保留最近这几条消息 */
const MIN_RECENT_MESSAGES = 6
/** 摘要切点的对齐步长（消息条数，4 轮问答）：见 buildLlmContext 里的说明 */
const SUMMARY_CUT_STEP = 8
/** Working Set 最多列这么多份数据集句柄（最近的优先），更早的只报个数 */
const MAX_WORKING_SET_ITEMS = 12
const MAX_FIELDS_PER_ITEM = 40

/** 中文为主的文本 1 个 token 大约 1~1.5 个字符，按 1.5 保守估算（宁可早触发） */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 1.5)
}

function renderAction(action: ActionRecord, compact: boolean): string {
  if (compact && !action.failed) return `- ${action.tool}${action.datasetId ? ` → 数据集 ${action.datasetId}` : ''}`
  return `- ${action.tool}(${action.args}) → ${action.failed ? '失败：' : ''}${action.summary}`
}

function formatMessageForLlm(message: ChatMessage, compactActions: boolean): ChatMessage {
  const actions = message.metadata?.actions
  if (!actions?.length) return { role: message.role, content: message.content }
  const trace = `[本轮执行的动作]\n${actions.map((a) => renderAction(a, compactActions)).join('\n')}`
  return { role: message.role, content: `${message.content}\n\n${trace}` }
}

export type SummarizeFn = (messages: ChatMessage[]) => Promise<string>

export type LlmContext = {
  /** 要放进对话的历史消息（已按预算分层处理，末尾是最新一条用户消息） */
  history: ChatMessage[]
  /** 当前对话的数据集句柄说明，没有数据集时为 undefined。放在最新用户消息之前 */
  workingSet: string | undefined
}

/** 这场对话里出现过的全部数据集 id（按出现顺序去重）——取全量 messages 而不是窗口内的，句柄不能随历史被裁掉 */
export function conversationDatasetIds(messages: ChatMessage[]): string[] {
  return [...new Set(messages.flatMap((m) => m.metadata?.datasetIds ?? []))]
}

function conversationDatasetTitles(messages: ChatMessage[]): Map<string, string> {
  return new Map(messages.flatMap((m) => Object.entries(m.metadata?.datasetTitles ?? {})))
}

function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  return `${Math.round(minutes / 60)} 小时前`
}

/** 纯渲染：不碰存储，方便单测。sizes 里没有的 id 视为已过期 */
export function renderWorkingSet(
  datasetIds: string[],
  titles: Map<string, string>,
  lookup: (datasetId: string) => ReturnType<typeof describeDataset>,
  /** 分析产出的结果数据集（区别于原始明细）：用户说"导出分析数据"时模型靠这个标记认出指哪几份 */
  analysisIds: ReadonlySet<string> = new Set(),
  now = Date.now(),
): string | undefined {
  if (!datasetIds.length) return undefined
  const shown = datasetIds.slice(-MAX_WORKING_SET_ITEMS)
  const omitted = datasetIds.length - shown.length
  const lines = shown.map((id) => {
    const description = lookup(id)
    const title = [analysisIds.has(id) ? '分析结果' : '', titles.get(id) ?? ''].filter(Boolean).join('：') || undefined
    if (!description) return `- ${id}${title ? `｜${title}` : ''}｜已过期（要用得重新取数）`
    const fields = Object.keys(description.fieldDescriptions)
    const fieldText = fields.length > MAX_FIELDS_PER_ITEM ? `${fields.slice(0, MAX_FIELDS_PER_ITEM).join('、')}…共${fields.length}个` : fields.join('、')
    return `- ${id}｜${title ?? '数据集'}｜来源：${description.origin ?? '未记录'}｜${description.rowCount} 行｜${formatAge(now - description.createdAt)}取得｜字段=[${fieldText}]`
  })
  return (
    '当前对话里已有的数据集（Working Set；"来源"是它产出时的工具+入参，据此判断它覆盖的范围——' +
    '范围够用就直接对它调用 analyze_dataset，不要重新取数；范围不够、已过期，或用户要的是"现在/最新"而它取得太久了，才重新取）：\n' +
    (omitted > 0 ? `（更早的 ${omitted} 份未列出）\n` : '') +
    lines.join('\n')
  )
}

type ContextOptions = {
  /** 超预算后把最旧的几轮压成一段 handoff 摘要；不传就退化成只清 Action Record、再不够就直接裁掉最旧消息 */
  summarize?: SummarizeFn
}

/** 渲染一批消息并估算体量：最近 FULL_ACTION_RECENT_ASSISTANTS 条 assistant 保留完整 Action Record */
function render(messages: ChatMessage[], compactOlder: boolean): ChatMessage[] {
  const assistantIndexes = messages.flatMap((m, i) => (m.role === 'assistant' ? [i] : []))
  const recentAssistants = new Set(assistantIndexes.slice(-FULL_ACTION_RECENT_ASSISTANTS))
  return messages.map((m, i) => formatMessageForLlm(m, compactOlder && !recentAssistants.has(i)))
}

/** 摘要失败不能让整轮分析瘫掉，但必须可见（规则 12）：打日志，并在上下文里明说"更早的对话被省略了" */
async function summarizeOrFlag(summarize: SummarizeFn, messages: ChatMessage[]): Promise<string> {
  try {
    return await summarize(messages)
  } catch (err) {
    console.error('[contextManager] 旧对话摘要失败，改为直接省略', err)
    return '（更早的对话因超出上下文预算已被省略，摘要生成失败；如果问题依赖更早的内容，请向用户确认。）'
  }
}

const sizeOf = (messages: ChatMessage[]) => messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)

export async function buildLlmContext(messages: ChatMessage[], options: ContextOptions = {}): Promise<LlmContext> {
  const datasetIds = conversationDatasetIds(messages)
  // 生产是多核 cluster：这些数据集可能是在别的 worker 上登记的，先补水，Working Set 才读得到真实状态
  await hydrateDatasets(datasetIds)
  const workingSet = renderWorkingSet(datasetIds, conversationDatasetTitles(messages), (id) => describeDataset(id), new Set(messages.flatMap((m) => m.metadata?.analysisDatasetIds ?? [])))

  let kept = messages
  let rendered = render(kept, false)
  if (sizeOf(rendered) > HISTORY_TOKEN_BUDGET) {
    // 第一档：旧 Action Record 清成"调用+句柄"。可恢复，几乎不丢信息
    rendered = render(kept, true)
  }
  if (sizeOf(rendered) > HISTORY_TOKEN_BUDGET && kept.length > MIN_RECENT_MESSAGES) {
    // 第二档：最旧的消息压成 handoff 摘要，最近的原样保留。切点落在 user 消息前，保证摘要后紧跟一条 user
    // 切点按 SUMMARY_CUT_STEP 对齐：对话每多一轮切点不变，被摘要的那段前缀就不变，摘要缓存才命中、
    // 送给模型的前缀也稳定；每几轮才重新摘要一次。对话还短（对齐后为 0）时退回"只留最近 MIN_RECENT_MESSAGES 条"
    const target = kept.length - MIN_RECENT_MESSAGES
    let cut = Math.floor(target / SUMMARY_CUT_STEP) * SUMMARY_CUT_STEP || target
    while (cut > 0 && kept[cut]!.role !== 'user') cut -= 1
    if (cut > 0) {
      const old = kept.slice(0, cut)
      const summary = options.summarize ? await summarizeOrFlag(options.summarize, render(old, true)) : undefined
      kept = kept.slice(cut)
      rendered = render(kept, true)
      if (summary) rendered = [{ role: 'user', content: `[更早对话的摘要（交接说明）]\n${summary}` }, ...rendered]
    }
  }
  return { history: rendered, workingSet }
}

/** 报告生成这类"干净上下文"子步骤用：只要最近几轮的问答原文（不带 Action Record），让"这些/再/其他"这类指代可解 */
export function renderRecentTurns(messages: ChatMessage[], maxTurns = 3, maxCharsPerMessage = 1_500): string {
  const withoutLatest = messages.slice(0, -1)
  const recent = withoutLatest.slice(-maxTurns * 2)
  const clip = (text: string) => (text.length > maxCharsPerMessage ? `${text.slice(0, maxCharsPerMessage)}…（已截断）` : text)
  return recent.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${clip(m.content)}`).join('\n')
}
