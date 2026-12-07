import { runRenderCodeGen } from '../renderCodeGen'
import type { AiVisualization } from '../../../../shared/aiAnalysis/visualization'
import { fillMissingFieldDescriptions } from './datasetAnalyzer'
import type { CollectedCapabilityResult } from './capability'

/**
 * 要不要配一张图表，不是模型在数据收集阶段要操心的事——那时候它还没开始想"最终答案该怎么说"，
 * 让它在那个节点提前预判"这个问题最后需不需要图"，既容易漏判（忙着查数据，忘了还有这件事），
 * 也容易被用户的措辞带偏（"我要可视化图"这种话到底是闲聊还是业务请求，纯靠关键词/模型自觉判断
 * 本身就不稳）。真正可靠的信号只有一个：收集到的数据本身是不是"一批可比较的记录"——这是结构性
 * 事实，跟模型怎么想、用户怎么说无关。所以这里改成跟 composeFinalReport 同一个收尾动作触发的
 * 确定性检查：有没有可视化，完全由数据形状决定，不经过任何模型判断或关键词匹配。
 */

const MIN_CHARTABLE_ROWS = 2
const MAX_CHARTABLE_ROWS = 200

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断一段值本身像不像"一批可对比记录"：一批对象组成的数组（比如 [{dimension:'2D',...}, ...]），
 * 或者一个"键 -> 对象"的映射（比如 {"2D":{...}, "3D":{...}}，键本身当成一个新字段 key 展开）。
 * 不认就返回 undefined，不递归——递归交给调用方 tryExtractChartableRows 控制深度。
 */
function matchChartableShape(value: unknown): Array<Record<string, unknown>> | undefined {
  if (Array.isArray(value) && value.length >= MIN_CHARTABLE_ROWS && value.every(isPlainObject)) {
    return value as Array<Record<string, unknown>>
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length >= MIN_CHARTABLE_ROWS && entries.every(([, v]) => isPlainObject(v))) {
      // 展开顺序故意把 key 放在 value 后面——如果 value 本身也有个叫 key 的字段，必须是这里的
      // 分组标识（"2D"/"3D"...）赢，不能被 value 自己的同名字段悄悄覆盖掉
      return entries.map(([key, v]) => ({ ...(v as Record<string, unknown>), key }))
    }
  }
  return undefined
}

/**
 * 几个候选数组的"字段集合"（所有行的 key 取并集后排序拼接）完全一样，就判定成"同一批数据被拆成
 * 了几份"（比如 met/unmet 各 5 条，每行都是 {waybillNo}）；字段集合不一样就是"不同维度各自独立"
 * （比如 byRegion 的 {a} 和 bySupplier 的 {b}）。这是个精确的二元判断，不是"相似度打分"——
 * 不需要调阈值，字段集合要么一样要么不一样，没有中间态。
 */
function fieldSetSignature(rows: Array<Record<string, unknown>>): string {
  const keys = new Set<string>()
  for (const row of rows) for (const key of Object.keys(row)) keys.add(key)
  return [...keys].sort().join('\u0000')
}

/**
 * 纯函数，单测用：判断一段任意结果像不像"一批可对比记录"，尽力转成行数组。
 * analyze_dataset 的产出是模型自己写的 analyze() 函数决定的任意 JSON 形状，没有固定 schema——
 * 这是整个检测天然不可能 100% 可靠的根源，所以分两层应对：
 * 1) 显式契约优先：codeGenReducer.ts 的 system prompt 已经要求模型"有可对比记录就放进 rows
 *    字段"，这是一个明确、受控的约定，命中就直接信任，不用再猜外层长什么样子；
 * 2) 兜底的结构探测：模型没遵守约定时（没按提示加 rows，或者这段结果来自别的、不受这份 prompt
 *    约束的产出），退回猜测——顶层本身是不是"一批可对比记录"；不是的话，往外层对象的下一层字段
 *    里找（只找一层，不无限递归——再深的嵌套字段大概率是某一行自己的明细，比如 worstDrivers，
 *    不是"这次要对比展示的主数据"，不能跟真正的主数据抢着被选中）。
 *
 * 下一层如果有多个候选字段：字段集合相同的先合并成一组（每行打上来自哪个字段的 key 标记，
 * 跟"键->对象"映射那条分支展开 key 是同一个约定）——这是为了"问达标和不达标各5个订单号"这类
 * 问法踩过的真实坑：模型答案写成 { met:[5条], unmet:[5条] } 两个并列数组，字段集合完全一样
 * （都是 {waybillNo}），如果只认行数最多的那个会把另一半真实数据直接丢掉，图表上"不达标"
 * 变成 0 不是算错，是上游数据没传全。字段集合不一样的维持老规则：互不合并，挑行数最多的那组
 * （防的是 bySupplier 的行数被某一行自带的 worstDrivers 抢走）。
 * 两层都没命中才返回 undefined——不会强行可视化。
 */
export function tryExtractChartableRows(result: unknown): Array<Record<string, unknown>> | undefined {
  if (isPlainObject(result) && Array.isArray(result.rows)) {
    const explicit = matchChartableShape(result.rows)
    if (explicit) return explicit
  }
  const direct = matchChartableShape(result)
  if (direct) return direct
  if (!isPlainObject(result)) return undefined

  const candidates = Object.entries(result)
    .map(([key, value]) => ({ key, rows: matchChartableShape(value) }))
    .filter((c): c is { key: string; rows: Array<Record<string, unknown>> } => Boolean(c.rows))
  if (!candidates.length) return undefined

  const groupsBySignature = new Map<string, typeof candidates>()
  for (const candidate of candidates) {
    const signature = fieldSetSignature(candidate.rows)
    const group = groupsBySignature.get(signature)
    if (group) group.push(candidate)
    else groupsBySignature.set(signature, [candidate])
  }

  const mergedGroups = [...groupsBySignature.values()].map((group) =>
    group.length === 1 ? group[0].rows : group.flatMap(({ key, rows }) => rows.map((row) => ({ ...row, key }))),
  )
  return mergedGroups.reduce((best, cur) => (cur.length > best.length ? cur : best))
}

/**
 * 纯函数：取出 analyze_dataset 结果里模型按约定附带的 rowsLabels（见 codeGenReducer.ts 系统提示规则 9）——
 * rows 里的字段名是模型现场写代码时自己起的（比如分组统计的 total/passRate），只有它自己知道这些字段
 * 分别是什么意思，必须在算出结果的当时就把"字段名 → 中文短标签"的映射带出来，后面才能用这份映射生成
 * 看得懂的表头（见 datasetExport.ts），不是靠事后猜字段名拼出语义。模型没按约定带、或者带的形状不对，
 * 就返回空对象——调用方会退回用原始字段名，不强求。
 */
export function extractRowsLabels(result: unknown): Record<string, string> {
  if (!isPlainObject(result) || !isPlainObject(result.rowsLabels)) return {}
  const entries = Object.entries(result.rowsLabels).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return Object.fromEntries(entries)
}

/** capability 的 items / analyze_dataset 产出的字段值不保证都是扁平的字符串/数字——比如
 * dispatch24hSummary.ts 的 worstDrivers 就是一个嵌套对象数组，裸用 String() 会变成毫无意义的
 * "[object Object]"，静默丢失信息（违反规则 12）；嵌套结构改用 JSON.stringify，至少保留可读内容。 */
export function toStringRows(items: Array<Record<string, unknown>>): Record<string, string>[] {
  return items.map((item) => {
    const row: Record<string, string> = {}
    for (const [key, value] of Object.entries(item)) {
      row[key] = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
    }
    return row
  })
}

/**
 * 纯函数：把一次分析的结果变成"能导出的表"——跟 tryExtractChartableRows（要不要画图）是两个问题：
 * 画图要求"一批可比较的记录（≥2 行）"，导出不挑形状，**任何分析结果都得有一份可导出的数据**。
 * 以前登记结果数据集复用了画图那条判断，于是单行汇总、`{ met, unmet, rate }` 这类对象结果根本没有
 * datasetId，用户说"把分析数据导出"时这些结果不存在、挑不到，只剩恰好长得像表格的那一份（规则 12）。
 * 取法：明确的 rows → 画图那套结构探测 → 一批对象 → 单个对象当一行；标量/空值没有表可导，返回 undefined。
 */
export function extractExportableRows(result: unknown): { rows: Array<Record<string, unknown>>; labels: Record<string, string> } | undefined {
  if (!isPlainObject(result) && !Array.isArray(result)) return undefined
  const labels = extractRowsLabels(result)
  if (isPlainObject(result) && Array.isArray(result.rows) && result.rows.length && result.rows.every(isPlainObject)) {
    return { rows: result.rows as Array<Record<string, unknown>>, labels }
  }
  const chartable = tryExtractChartableRows(result)
  if (chartable) return { rows: chartable, labels }
  if (Array.isArray(result)) return result.length && result.every(isPlainObject) ? { rows: result as Array<Record<string, unknown>>, labels } : undefined
  const { rowsLabels: _labels, sheets: _sheets, ...single } = result
  return Object.keys(single).length ? { rows: [single], labels } : undefined
}

/**
 * 纯函数：取出 analyze_dataset 结果里模型按 codeGenReducer.ts 系统提示规则 10 给的多表契约——答案要
 * 拆成几张各自独立成表的清单时，模型会用 sheets 代替 rows/rowsLabels，这里按同一套 rows/rowsLabels
 * 解析规则（见 extractRowsLabels）逐表取出，不是另起一套新概念。调用方（orchestrator.ts）命中这个
 * 就登记成多表数据集（registerMultiSheetDataset），之后 export_dataset 会自动按表拆成多个 sheet。
 */
export function tryExtractSheets(result: unknown): Array<{ name: string; rows: Record<string, string>[]; fieldDescriptions: Record<string, string> }> | undefined {
  if (!isPlainObject(result) || !Array.isArray(result.sheets)) return undefined
  const sheets = result.sheets
    .filter((entry): entry is Record<string, unknown> => isPlainObject(entry) && typeof entry.name === 'string' && Array.isArray(entry.rows) && entry.rows.every(isPlainObject))
    .map((entry) => {
      const rows = toStringRows(entry.rows as Array<Record<string, unknown>>)
      return { name: entry.name as string, rows, fieldDescriptions: fillMissingFieldDescriptions(rows, extractRowsLabels(entry)) }
    })
  return sheets.length ? sheets : undefined
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * 纯函数，单测用：从本轮收集到的结果里挑一批"看起来像能画图的小结果"。倒着扫——最近一次调用
 * 最贴近这次问题（对应 orchestrator 系统提示规则 7），先找到先用。capability 的 kind:'analytics'
 * 结果直接用 items；analyze_dataset 的 kind:'content' 结果是模型自己写的 analyze() 函数产出的
 * 任意 JSON 文本，解析出来后走同一套"像不像一批可比较记录"的判断。挑不出来就是真的没什么好画
 * 的（比如回答只是一句话结论），不会强行可视化；行数超过上限也跳过，不把几千行塞进浏览器 payload。
 */
export function pickChartableRows(collected: CollectedCapabilityResult[]): Record<string, string>[] | undefined {
  for (let i = collected.length - 1; i >= 0; i -= 1) {
    const { result } = collected[i]
    const raw = result.kind === 'analytics' ? result.items : safeParseJson(result.content)
    const rows = tryExtractChartableRows(raw)
    if (rows && rows.length <= MAX_CHARTABLE_ROWS) return toStringRows(rows)
  }
  return undefined
}

/**
 * 收尾时的确定性可视化入口：数据形状支持才会真的发起一次 LLM 调用写渲染代码（rows 为 undefined
 * 时直接返回，不浪费 token），模型只负责"怎么画"，碰不到"要不要画"这个决定。
 */
export async function generateVisualization(
  rows: Record<string, string>[],
  question: string,
  emit?: (label: string) => Promise<void>,
): Promise<AiVisualization | undefined> {
  const fieldDescriptions = fillMissingFieldDescriptions(rows, {})
  const generated = await runRenderCodeGen(question, rows, fieldDescriptions, emit)
  if (!generated.ok) return undefined
  return { renderCode: generated.renderCode, data: rows, fallbackRows: rows.slice(0, 20) }
}
