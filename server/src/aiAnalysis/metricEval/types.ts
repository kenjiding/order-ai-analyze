/**
 * 数值评测集的类型。
 *
 * 为什么要这套东西：仓库里其它测试都是纯函数级的，没有任何"AI 按业务口径算出来的数字对不对"的回归。
 * agent 正在从「每个指标写死一个能力/字段」改成「给口径让 AI 自己写代码算」，这条路的风险不是"答不了"，
 * 而是"答错了还很自信"（挑错时间字段、把空值当未达标）。这套评测就是那把尺子：
 * 固定一批明细 + 事先用经过测试的代码算好的黄金标准，之后让 AI 按口径算，逐单比对。
 *
 * 黄金标准是**快照**：fixture JSON 里的 expected 不是运行时算出来的，而是在拆掉那些写死的计算之前
 * 生成好、入 git 的。拆完之后那些函数就不存在了，只有快照还在。
 */

/** 没有逐单判定的口径（两个总数相除这类）：逐个字段比数字 */
export type ScalarExpectation = Record<string, number> & { perRow?: undefined }

/** 单条口径在这批数据上的期望结果 */
export type MetricExpectation = {
  /** 达标数 */
  met: number
  /** 未达标数 */
  unmet: number
  /** 分母 = met + unmet，不含未知 */
  total: number
  /** 判定不了的条数（缺必要时间字段） */
  unknown: number
  /** met / total，保留 4 位小数 */
  rate: number
  /** 运单号 → 逐单判定，比对失败时能定位到具体哪一单，而不是只知道"总数不对" */
  perRow: Record<string, 'Y' | 'N' | ''>
}

export type MetricEvalFixture = {
  id: string
  capturedAt: string
  /** 这份 fixture 刻意覆盖了哪些边界，给以后看的人 */
  note: string
  /** 喂给 codeGenReducer 的字段说明，跟线上取数能力返回的同款 */
  fieldDescriptions: Record<string, string>
  /** 单份数据集的口径用 rows（等价于 datasets.d1） */
  rows?: Record<string, string>[]
  /** 要同时用几份数据集的口径（比如丢包率：分子、分母来自不同接口）用这个 */
  datasets?: Record<string, { fieldDescriptions: Record<string, string>; rows: Record<string, string>[] }>
  /** key 是口径 term（口径登记表里的稳定 id）；这份 fixture 不覆盖的口径不写 */
  expected: Record<string, MetricExpectation | ScalarExpectation>
}

/** 一次「某口径 × 某 fixture × 第几遍」的比对结果 */
export type MetricEvalRunResult = {
  fixtureId: string
  term: string
  attempt: number
  pass: boolean
  /** 不通过时说明差在哪：形状不符 / 哪个数字差多少 / 哪几单判错了 */
  detail: string
  /** AI 实际返回的结果，失败时打出来方便排查 */
  actual?: unknown
}
