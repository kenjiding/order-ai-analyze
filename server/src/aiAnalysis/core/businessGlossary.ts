import { iMileStrToMs, type AusTz } from '../../imile/ausTimezone'
import { computeBefore11ThresholdMs, isBefore11Exit } from '../../imile/before11Exit'
import { isDispatch24hMet, resolveDispatch24hWindowRule, type Dispatch24hWaybillRow } from '../../vendorAnalysis/dispatch24hAggregate'

/**
 * 内部业务术语与口径登记表——唯一事实来源。
 *
 * 两件事：
 * 1. **认词 → 指路**：用户问"滞留""长尾单""本地件"时，这张表告诉大脑模型这个词指什么、该调哪个取数能力。
 * 2. **可执行口径**：指标类术语带 `definition`。模型调 analyze_dataset 时在 metricTerms 里列出这次用到的
 *    口径（可以好几条），系统就把这些口径原文交给写分析代码的那一步，填了 `compute` 的口径还会作为
 *    `metrics["术语名"](rows)` 注入代码沙箱（见 codeGenReducer 的 metrics 参数）。
 *
 * 为什么口径写在这里、而不是写死成代码里的字段/能力：业务逻辑会不断增加，每加一个指标就枚举一个能力
 * 或一个算好的字段，能力数和上下文都会跟着膨胀，而且只能回答"已经被枚举过"的问法。口径化之后，
 * 新增一个同族指标（5D、次日 10 点前出仓…）的成本是这张表里加一条，不是加一个能力。
 *
 * `definition` 刻意是结构化的而不是一整段散文：四个必填子字段就是模型最容易自由发挥的四个地方
 * （挑错时间字段、分母算错、把空值当未达标、工作日没跳周末）。少填一个，护栏测试会失败。
 */

/**
 * 达标率类口径统一的返回形状——固定形状才能被数值评测逐单比对（见 metricEval），也是 `compute` 函数
 * 注入沙箱后 `metrics[术语名](rows)` 的返回值形状（见 codeGenReducer 提示词）。
 * 只有离线评测会把它当"输出格式要求"渲染进口径原文；线上 analyze_dataset 不要求模型照这个格式返回——
 * 线上问法是自由的（按供应商拆、多个指标合成综合分…），模型在代码里按需取用这几个字段。
 */
export const RATE_OUTPUT_SHAPE =
  '返回格式必须是 { met: 达标数, unmet: 未达标数, unknown: 判定不了的条数, total: met+unmet, ' +
  'rate: met/total 保留4位小数, perRow: { "<运单号>": "Y"|"N"|"" } }。' +
  'perRow 每一单都要有，达标 "Y"、未达标 "N"、判定不了 ""。total 为 0 时 rate 填 0。'

export type MetricVerifyResult = { ok: true } | { ok: false; detail: string }

export type MetricDefinition = {
  /** 判定规则：怎么算达标、怎么算未达标 */
  rule: string
  /** 必须用哪些字段。必填——deliveryTime/signDate 是墨尔本时间，xxxLocal 是站点所在州当地时间，挑错就错得看不出来 */
  fields: string[]
  /** 分母是什么。必填 */
  denominator: string
  /** 空值/判定不了的怎么处理。必填——空不等于未达标，这是最常见的算错方式 */
  unknown: string
  /**
   * 用户问"今天/昨天/某天/某个日期范围"时，按哪个字段的日期部分判断一单是否"属于那天"。必填——
   * 这是模型现场写代码时最容易自由发挥、而且错了也看不出来的一处：同一个口径，不加这条约束的话，
   * 模型有时按 scanDate（到件时间）筛"昨天"，有时按 deliveryTime（派件时间）筛，问法稍微换一下
   * （单独问 vs 跟别的指标组合问、按日期拆 vs 按供应商拆）锚定字段就会跟着换，导致同一个站点同一个
   * "昨天"在不同问题里算出不同的基础单量（真实测试踩过：94/97/101/102 四种结果）。
   * 这个字段只回答"筛选当天范围用哪个字段"，跟窗口计算本身用哪个字段起算是两件事——多数口径两者刚好
   * 是同一个字段（比如 24H派签的到件日锚点），但概念不同，所以单独声明，不跟 fields 混在一起。
   */
  dateAnchorField: string
  /** 涉及工作日/日历推导的才填（周六日不算工作日；不考虑公共假期和周末临时开仓） */
  workday?: string
  /** 输出格式要求，达标率类直接用 RATE_OUTPUT_SHAPE。只有离线评测会渲染它（见 renderMetricDefinition） */
  outputShape?: string
  /**
   * 判定必须精确、不接受模型现场发挥时填（逃生舱）。填了之后它会作为 `metrics["术语名"](rows)` 注入
   * analyze_dataset 的代码沙箱：模型现场写的分析代码可以在**任意分组/筛选后的那批行**上调用它——按供应商
   * 拆、按日期拆、几个指标合成一个综合分，全部在同一份代码里算完，判定本身仍是这个确定性函数，不是模型
   * 重新发明的公式。刻意挂在口径上而不是挂在能力上：这样"某个指标改成代码算"的成本是给这条口径填一个
   * 函数，不是新建一个能力，否则又退回"每个指标一个能力"的老路。
   *
   * 它**不是**"跳过模型直接出答案"的快捷通道：以前是那样设计的（算整体 → 把逐单判定回写进数据集的一个
   * 共享列 → 再追问一次按维度拆），结果每个指标都得"算一次 + 拆一次"，多个指标并行时还会互相覆盖那一列，
   * 一个多指标问题被拆成七八次分析。现在问题永远由模型写代码回答，口径函数只是它手边的一个确定性工具。
   *
   * 24H派签/2D/3D/4D/11点出仓已经填了（见下面的 computeTimeWindowMet/computeBefore11ExitMet）；
   * ND（5D及以上）故意没填——窗口小时数由用户问法决定，这个签名拿不到那个数字，模型按口径原文自己写。
   */
  compute?: (rows: Record<string, string>[]) => unknown
  /**
   * 预留：填了就在模型算完之后旁路校验。校验不通过**不应该**让整个回答失败，
   * 而是给出数字 + 明确标注校验未通过（失败要可见，不是静默吞掉）。现在一条都不填——
   * 填了 compute 的几条已经不需要它（模型根本不参与计算），两者是互斥的两条路不是叠加。
   */
  verify?: (rows: Record<string, string>[], actual: unknown) => MetricVerifyResult
}

export type BusinessGlossaryTerm = {
  term: string
  description: string
  /** 指标类术语的可执行口径；认词类术语（本地件、滞留…）不填 */
  definition?: MetricDefinition
  /** 回答这个术语需要哪个/哪些能力，大脑模型据此判断该调用什么 */
  relatedCapabilityIds: string[]
  /** pending：还没有能力/口径能回答，必须调用 report_unsupported，不能自己编一个口径去猜 */
  status: 'ready' | 'pending'
}

/** 把结构化口径拼成交给写代码那个模型的原文。withOutputShape 只给离线评测用（要逐单比对固定形状）；
 * 线上问法是自由的，不能让口径里的"必须返回 perRow"去约束一个按供应商拆分的答案。 */
export function renderMetricDefinition(definition: MetricDefinition, withOutputShape = false): string {
  return [
    `判定规则：${definition.rule}`,
    `必须使用的字段：${definition.fields.join('、')}`,
    `分母：${definition.denominator}`,
    `判定不了（未知）的处理：${definition.unknown}`,
    `问"今天/昨天/某天/某个日期范围"时，筛选"属于那天"的运单必须用这个字段的日期部分：${definition.dateAnchorField}，不要换用口径里出现的其它时间字段筛选当天范围`,
    ...(definition.workday ? [`工作日规则：${definition.workday}`] : []),
    ...(withOutputShape && definition.outputShape ? [definition.outputShape] : []),
  ].join('\n')
}

export function findGlossaryTerm(term: string): BusinessGlossaryTerm | undefined {
  const normalized = term.trim()
  return BUSINESS_GLOSSARY.find((t) => t.term === normalized)
}

/** 有口径的术语才能被 analyze_dataset 的 metricTerms 引用 */
export function findMetricDefinition(term: string | undefined): MetricDefinition | undefined {
  return term ? findGlossaryTerm(term)?.definition : undefined
}

const WINDOW_FROM_SCAN_DATE = {
  fields: ['scanDate（入站时间，墨尔本本地时间）', 'signDate（签收时间，墨尔本本地时间）'],
  denominator: '达标数 + 未达标数，不含判定不了的',
  unknown:
    'scanDate 为空就是判定不了。scanDate 有值但 signDate 为空（还没签收）要看现在是不是已经超过' +
    '"scanDate+这条口径的窗口小时数"这个时间点：还没超过算判定不了（可能还在路上，不能说它错）；' +
    '已经超过算未达标（时效早就过了还没签收，不是"不知道"，是真的没达标）',
  dateAnchorField: 'scanDate（入站时间，取日期部分当入站日）',
  outputShape: RATE_OUTPUT_SHAPE,
} as const

/**
 * 以下几个 compute 函数是 24H派签/2D/3D/4D/11点出仓 这几条"公式写死、不接受模型现场发挥"的口径的
 * 确定性实现——填进对应口径的 `compute` 字段后，会作为 `metrics["术语名"](rows)` 注入分析代码的沙箱，
 * 判定由它做，模型只决定"在哪批行上调用、结果怎么拆/合"。
 *
 * ND（5D及以上）没有填：它的窗口小时数 N 由用户问法里的数字决定（问 5D 就是 N=5），`compute` 的
 * 签名只有 `rows`，拿不到 N，没法在这里写成一个固定函数——模型按口径原文现场写。
 *
 * **24H派签/11点出仓必须跟生产"24小时派签率告警"/"11点出仓率告警（滞留告警）"用同一套判定——
 * 直接复用它们的判定原语（isDispatch24hMet/isBefore11Exit），不是另起一套自己猜的逻辑。**
 * 这两个告警都不检查"窗口/截止时间是否已经过期"：还没签收/还没派件就直接算未达标，这是故意的
 * ——它们推的是"此刻的实时进度"，不是终局判定（真正等窗口到期才判终值的是 dispatch24hStats/ 的
 * 结算任务，另一套系统）。之前这里按"是否已过截止时间"区分"判定不了"和"未达标"，是我自己编的
 * 规则，跟生产两个告警的口径不一致，已经改掉。
 */

function buildRateResult(perRow: Record<string, 'Y' | 'N' | ''>) {
  let met = 0
  let unmet = 0
  let unknown = 0
  for (const mark of Object.values(perRow)) {
    if (mark === 'Y') met++
    else if (mark === 'N') unmet++
    else unknown++
  }
  const total = met + unmet
  return { met, unmet, unknown, total, rate: total === 0 ? 0 : Number((met / total).toFixed(4)), perRow }
}

/**
 * 2D/3D/4D 共用：签收时间减入站时间 <= windowHours 小时算达标。这三个没有对应的生产告警可以照抄，
 * 继续用之前这套独立实现——还没签收时看是否已经超过"入站时间+窗口小时数"这个截止点，没超过算
 * 判定不了（可能还在路上），超过了才算未达标，跟 24H派签/11点出仓现在"直接算未达标、不管过没过
 * 截止时间"的口径不是同一套（那两条已改成跟生产告警一致，见上面两个 compute 函数的注释）。
 */
function computeTimeWindowMet(rows: Record<string, string>[], windowHours: number) {
  const perRow: Record<string, 'Y' | 'N' | ''> = {}
  const now = Date.now()
  for (const row of rows) {
    const waybillNo = row.waybillNo?.trim()
    if (!waybillNo) continue
    const start = row.scanDate?.trim()
    const end = row.signDate?.trim()
    if (!start) {
      perRow[waybillNo] = '' // 连起点都没有，算不出截止时间在哪，真判定不了
      continue
    }
    const deadlineMs = iMileStrToMs(start) + windowHours * 3_600_000
    perRow[waybillNo] = end ? (iMileStrToMs(end) <= deadlineMs ? 'Y' : 'N') : now > deadlineMs ? 'N' : ''
  }
  return buildRateResult(perRow)
}

/** 'YYYY-MM-DD' 加一天（纯日历运算，不涉及时区——入站/签收时间本来就都是墨尔本本地时间字符串） */
function nextCalendarDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
}

/**
 * 本地件次日签收：只统计 clientCodeBrand==='local' 的运单（其它运单不进 perRow，也就不进分母）；
 * 入站日 D 取 scanDate 的日期部分，截止点是 D 次日的 23:59:59（日历日，不是滚动 24 小时——
 * 周一 23:00 入站、周二 22:00 签收是达标的）。没签收时跟 2D/3D/4D 同一约定：截止点过了才算未达标，
 * 还没到就是判定不了（可能还在路上）。
 */
function computeLocalNextDaySigned(rows: Record<string, string>[]) {
  const perRow: Record<string, 'Y' | 'N' | ''> = {}
  const now = Date.now()
  for (const row of rows) {
    const waybillNo = row.waybillNo?.trim()
    if (!waybillNo || row.clientCodeBrand?.trim() !== 'local') continue
    const scan = row.scanDate?.trim()
    if (!scan) {
      perRow[waybillNo] = '' // 连入站日都没有，算不出截止点，真判定不了
      continue
    }
    const deadlineMs = iMileStrToMs(`${nextCalendarDay(scan.slice(0, 10))} 23:59:59`)
    const end = row.signDate?.trim()
    perRow[waybillNo] = end ? (iMileStrToMs(end) <= deadlineMs ? 'Y' : 'N') : now > deadlineMs ? 'N' : ''
  }
  return buildRateResult(perRow)
}

/**
 * 24H派签：直接复用 vendorAnalysis/dispatch24hAggregate.ts 的 isDispatch24hMet——跟
 * "24小时派签率告警"同一个判定原语，窗口规则按到件日 D（scanDate 的日期部分）解析
 * （周五/周末到件会延到下个能派送日，不是死板的 +24h，见 resolveDispatch24hWindowRule 的注释）。
 */
function computeDispatch24hMet(rows: Record<string, string>[]) {
  const perRow: Record<string, 'Y' | 'N' | ''> = {}
  const ruleCache = new Map<string, ReturnType<typeof resolveDispatch24hWindowRule>>()
  for (const row of rows) {
    const waybillNo = row.waybillNo?.trim()
    if (!waybillNo) continue
    const arriveDate = row.scanDate?.trim().slice(0, 10)
    const tz = row.dispatchStationTz?.trim()
    if (!arriveDate || !tz) {
      perRow[waybillNo] = '' // 连到件日/站点时区都定不了，没法定窗口规则，真判定不了
      continue
    }
    const cacheKey = `${arriveDate}::${tz}`
    let rule = ruleCache.get(cacheKey)
    if (!rule) {
      rule = resolveDispatch24hWindowRule(arriveDate, tz as AusTz)
      ruleCache.set(cacheKey, rule)
    }
    perRow[waybillNo] = isDispatch24hMet(row as Dispatch24hWaybillRow, rule) ? 'Y' : 'N'
  }
  return buildRateResult(perRow)
}

/**
 * 11点出仓：直接复用 imile/before11Exit.ts 的 computeBefore11ThresholdMs/isBefore11Exit——
 * 跟"11点出仓率告警（滞留告警）"同一个判定原语。
 */
function computeBefore11ExitMet(rows: Record<string, string>[]) {
  const perRow: Record<string, 'Y' | 'N' | ''> = {}
  for (const row of rows) {
    const waybillNo = row.waybillNo?.trim()
    if (!waybillNo) continue
    const arriveDate = row.firstDsArriveDate?.trim().slice(0, 10)
    const tz = row.dispatchStationTz?.trim()
    if (!arriveDate || !tz) {
      perRow[waybillNo] = '' // 连到件日/站点时区都定不了，算不出截止时刻，真判定不了
      continue
    }
    const thresholdMs = computeBefore11ThresholdMs(arriveDate, tz as AusTz)
    perRow[waybillNo] = isBefore11Exit(row.deliveryTime, thresholdMs) ? 'Y' : 'N'
  }
  return buildRateResult(perRow)
}

export const BUSINESS_GLOSSARY: BusinessGlossaryTerm[] = [
  {
    term: '问题件',
    description: '派件时遇到问题后上报的记录，运单数据里的 lastProblemDate/problemType/problemReason 字段就是问题上报时间/类型/原因。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '本地件',
    description:
      '包裹所属的 clientCode 命中"优先客户配置"名单（且不是 temu/shein 专属 clientCode）。运单数据里的 clientCodeBrand 字段为 ' +
      '"local" 即为本地件，这个字段同时也用来判断 shein/temu 包裹。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '24H派签',
    description:
      '跟生产"24小时派签率告警"同一套口径（不是简单的"签收减派件<=24小时"），按这条口径对 centerWaybillQuery ' +
      '取到的明细调用 analyze_dataset 统计；判定由 compute（见 vendorAnalysis/dispatch24hAggregate.ts 的 ' +
      'isDispatch24hMet）做，分析代码里直接调用它，不会让模型自己发明判定公式。',
    definition: {
      rule:
        '窗口按到件日 D（scanDate 的日期部分）定：D 的次日能派送（派送日历，默认排周末）→ 窗口是' +
        '"deliveryTime+24小时"（滚动）；D 的次日不能派送（周五/周末到件）→ 窗口固定延到下一个能派送日' +
        '的 23:59:59（本地时区）。窗口截止前签收，或者本次派送产生的问题件上报时间在窗口截止前，都算达标；' +
        '还没签收（且没有本次派送的问题件）直接算未达标，不检查窗口是否已经过期——跟生产告警同一个判断，' +
        '告警推的是"此刻的实时进度"，不是等窗口到期才判的终值',
      fields: [
        'scanDate（入站时间，到件日 D 取它的日期部分）',
        'deliveryTime（派件时间，墨尔本本地时间，滚动窗口=deliveryTime+24小时）',
        'signDate（签收时间，墨尔本本地时间）',
        'lastProblemDate（最新问题件上报时间，严格晚于 deliveryTime 才算"本次派送"产生的问题件）',
        'dispatchStationTz（派件网点所在州时区，解析窗口规则要用）',
      ],
      denominator: '达标数 + 未达标数，不含判定不了的',
      unknown: 'scanDate 或 dispatchStationTz 任一为空，没法定窗口规则，才算判定不了；deliveryTime/signDate 为空不算判定不了，按上面的规则直接出 Y/N',
      dateAnchorField: 'scanDate（入站时间，取日期部分当到件日 D）',
      outputShape: RATE_OUTPUT_SHAPE,
      compute: computeDispatch24hMet,
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '2D',
    description: '入站到签收不超过 48 小时。注意起点是入站时间，不是派件时间，不要套用 24H 派签的公式。',
    definition: {
      rule: '签收时间减入站时间 <= 48 小时（2 × 24）算达标，超过算未达标。起点是入站时间而不是派件时间，这点跟 24H 派签不同',
      ...WINDOW_FROM_SCAN_DATE,
      fields: [...WINDOW_FROM_SCAN_DATE.fields],
      compute: (rows) => computeTimeWindowMet(rows, 48),
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '3D',
    description: '入站到签收不超过 72 小时，口径同 2D，起点也是入站时间。',
    definition: {
      rule: '签收时间减入站时间 <= 72 小时（3 × 24）算达标，超过算未达标。起点是入站时间而不是派件时间',
      ...WINDOW_FROM_SCAN_DATE,
      fields: [...WINDOW_FROM_SCAN_DATE.fields],
      compute: (rows) => computeTimeWindowMet(rows, 72),
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '4D',
    description: '入站到签收不超过 96 小时，口径同 2D/3D，起点也是入站时间。',
    definition: {
      rule: '签收时间减入站时间 <= 96 小时（4 × 24）算达标，超过算未达标。起点是入站时间而不是派件时间',
      ...WINDOW_FROM_SCAN_DATE,
      fields: [...WINDOW_FROM_SCAN_DATE.fields],
      compute: (rows) => computeTimeWindowMet(rows, 96),
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '本地件次日签收',
    description:
      '本地件（clientCodeBrand 为 "local"）入站后，次日 23:59:59 之前签收。按入站日期的日历日算，不是"入站后 24 小时内"，' +
      '也不是派件时间起算。用户说"本地件次日签收率/次日达"指的就是它；只统计本地件，其它包裹不参与。',
    definition: {
      rule:
        '入站日 D 取 scanDate 的日期部分；截止点是 D 的次日 23:59:59（墨尔本时间，日历日，不是滚动 24 小时）。' +
        'signDate <= 截止点算达标，晚于截止点算未达标。只统计 clientCodeBrand 等于 "local" 的运单',
      fields: [
        'clientCodeBrand（"local" 才是本地件）',
        'scanDate（入站时间，墨尔本本地时间，取日期部分当入站日）',
        'signDate（签收时间，墨尔本本地时间）',
      ],
      denominator: '本地件中的达标数 + 未达标数，不含判定不了的；非本地件不参与统计',
      unknown:
        'scanDate 为空就是判定不了。scanDate 有值但 signDate 为空（还没签收）：现在已经超过截止点算未达标，还没超过算判定不了（可能还在路上）',
      dateAnchorField: 'scanDate（入站时间，取日期部分当入站日 D）',
      outputShape: RATE_OUTPUT_SHAPE,
      compute: computeLocalNextDaySigned,
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: 'ND（5D及以上）',
    description: '"N 天时效"的通用口径，跟 2D/3D/4D 完全同一套公式，只是窗口换成 N × 24 小时；N 由用户的问法决定。',
    definition: {
      rule:
        '签收时间减入站时间 <= N × 24 小时算达标，超过算未达标。N 取用户问法里的那个数字（问 5D 就是 N=5、120 小时）。' +
        '起点是入站时间而不是派件时间，不要套用 24H 派签那条以派件时间为起点的公式',
      ...WINDOW_FROM_SCAN_DATE,
      fields: [...WINDOW_FROM_SCAN_DATE.fields],
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '11点出仓',
    description:
      '跟生产"11点出仓率告警（滞留告警）"同一套口径：到件之后的第一个工作日 11 点前是否已派件。按这条口径对 ' +
      'centerWaybillQuery 取到的明细调用 analyze_dataset 统计；判定由 compute（见 imile/before11Exit.ts ' +
      '的 computeBefore11ThresholdMs/isBefore11Exit）做，分析代码里直接调用它，不会让模型自己发明判定公式。',
    definition: {
      rule:
        '到件日 D 取 firstDsArriveDate 的日期部分（前 10 个字符）；出仓日 O 是 D 之后的第一个工作日（派件站点' +
        '所在州当地时区）。deliveryTime <= "O 11:00" 算达标；还没派件（deliveryTime 为空）直接算未达标，' +
        '不检查 11 点这个时间点是否已经过去——跟生产告警同一个判断，告警推的是"此刻的实时进度"',
      fields: [
        'firstDsArriveDate（DS首次到件时间）',
        'deliveryTime（派件时间，墨尔本本地时间——跟 isBefore11Exit 一样内部按时区换算，不用先转成 deliveryTimeLocal 再比字符串）',
        'dispatchStationTz（派件网点所在州时区，解析出仓日 11:00 这个时间点要用）',
      ],
      denominator: '达标数 + 未达标数，不含判定不了的',
      unknown: 'firstDsArriveDate 或 dispatchStationTz 任一为空，没法确定出仓截止时刻，才算判定不了；deliveryTime 为空不算判定不了，直接算未达标',
      workday: '周六、周日不是工作日，要继续往后找；不考虑公共假期和周末临时开仓。所以周一到周四到件，O = 次日；周五、周六、周日到件，O = 下周一',
      dateAnchorField: 'firstDsArriveDate（DS首次到件时间，取日期部分当到件日 D）',
      outputShape: RATE_OUTPUT_SHAPE,
      compute: computeBefore11ExitMet,
    },
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '滞留',
    description:
      '站点在仓、按滞留天数区间统计的未妥投运单（催派口径，不是库内丢失异常判定）。问几天区间的滞留件用 stagnantWaybill 能力，' +
      '比如"3到6天滞留"就是 minDays=3、maxDays=6；"7天以上滞留"就是 minDays=7、不传 maxDays。' +
      '**这是"当前库存快照"指标，没有按某一天过滤的维度**（stagnantWaybill 能力只接受 minDays/maxDays，没有日期范围参数）：' +
      '问法里如果带了"昨天/今天/某天"这类日期限定词，不能悄悄按入库日期二次过滤后却不说明——要在回答里明确说清楚' +
      '"滞留本身是当前快照，下面统计的是当前全部滞留件"，日期限定词最多只能当成"入库日期分布"的背景参考维度。',
    relatedCapabilityIds: ['stagnantWaybill'],
    status: 'ready',
  },
  {
    term: '长尾单',
    description:
      '站点在仓、按入库日期算超过一定天数还没处理完的运单。问多少天以上算长尾单用 longTailOrders 能力，' +
      'minDays 必填，不传 maxDays 表示"大于等于 minDays 天"；这个能力只返回运单号，要看明细需要再调 centerWaybillQuery。' +
      '**这也是"当前库存快照"指标，没有按某一天过滤的维度**（minDays/maxDays 算的是"距今天还在仓里多少天"，不是' +
      '"哪天入库的"）：问法里如果带了"昨天/今天/某天"这类日期限定词，不能把 longTailOrders 结果再按入库日期二次' +
      '过滤后当成"那天的长尾单"回答——这样筛出来的样本跟"长尾"这个概念本身对不上（入库才一天的单几乎不可能命中' +
      '长尾的天数门槛）。遇到这种问法要明确告诉用户"长尾单是当前快照，不支持按天筛选"，并确认对方真正想问的是' +
      '当前快照还是别的东西（比如"某天入库、后来处理超时的单"是另一件事，不叫长尾单）。',
    relatedCapabilityIds: ['longTailOrders', 'centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '丢包',
    description:
      '已完结定责的丢包运单（也叫"丢失"），分"库内丢包/库内丢失"和"库外丢包/库外丢失"两种，按完结时间查，用 packageLossQuery 能力。' +
      '不含还没完结的疑似丢失件，也不是长尾单/滞留件。',
    relatedCapabilityIds: ['packageLossQuery'],
    status: 'ready',
  },
  {
    term: '丢包率',
    description:
      '某站点某时间范围内的丢包运单数除以同一站点同一时间范围的入站运单数。分子用 packageLossQuery 取，分母用 inboundScanQuery 取' +
      '（范围超过 7 天按周分段查），两者一起交给 analyze_dataset。',
    definition: {
      rule:
        '丢包率 = 丢包运单数 / 入站运单数。丢包运单数来自丢包明细数据集（有 closeTime/lossType 字段的那份），按 waybillNo 去重；' +
        '入站运单数来自入站扫描数据集（有 scanDate 字段的那些，分段查的几份要先拼起来），按 waybillNo 去重。' +
        '不要求丢包的运单出现在入站数据里，两边各数各的。问库内/库外时按 lossType 筛分子，分母不变；没指明时算合计。' +
        '没有丢包数据集、且取数结果明确说没有丢包记录时，分子是 0',
      fields: ['waybillNo（两份数据都按它去重计数）', 'lossType（库内丢失/库外丢失）', 'closeTime（完结时间）', 'scanDate（入站时间）'],
      denominator: '同一站点、同一时间范围内的入站运单数（按 waybillNo 去重）',
      unknown: '入站数据没取到或入站运单数为 0 时，丢包率无法计算，返回 null 并说明原因，不能当成 0',
      dateAnchorField: '丢包数据用 closeTime，入站数据用 scanDate',
      outputShape: '返回格式必须是 { lost: 丢包运单数, inbound: 入站运单数, rate: lost/inbound 保留6位小数 }',
    },
    relatedCapabilityIds: ['packageLossQuery', 'inboundScanQuery'],
    status: 'ready',
  },
  {
    term: 'shein包裹',
    description:
      'clientCode 命中项目唯一的 Shein 专属 clientCode 名单（shared/clientCode/platformClientCodes.ts）。' +
      '运单数据里的 clientCodeBrand 字段为 "shein" 即为 shein 包裹。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: 'temu包裹',
    description:
      'clientCode 命中项目唯一的 Temu 专属 clientCode 名单（shared/clientCode/platformClientCodes.ts）。' +
      '运单数据里的 clientCodeBrand 字段为 "temu" 即为 temu 包裹。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
]
