import { iMileStrToMs, type AusTz } from '../../imile/ausTimezone'
import { computeBefore11ThresholdMs, isBefore11Exit } from '../../imile/before11Exit'
import { isDispatch24hMet, resolveDispatch24hWindowRule, type Dispatch24hWaybillRow } from '../../vendorAnalysis/dispatch24hAggregate'

/**
 * 内部业务术语与口径登记表——唯一事实来源。
 *
 * 两件事：
 * 1. **认词 → 指路**：用户问"滞留""长尾单""本地件"时，这张表告诉大脑模型这个词指什么、该调哪个取数能力。
 * 2. **可执行口径**：指标类术语带 `definition`。模型调 analyze_dataset 时带上 metricTerm，系统就把这段
 *    口径原文直接交给写分析代码的那一步（见 codeGenReducer 的 metricDefinition 参数）。
 *
 * 为什么口径写在这里、而不是写死成代码里的字段/能力：业务逻辑会不断增加，每加一个指标就枚举一个能力
 * 或一个算好的字段，能力数和上下文都会跟着膨胀，而且只能回答"已经被枚举过"的问法。口径化之后，
 * 新增一个同族指标（5D、次日 10 点前出仓…）的成本是这张表里加一条，不是加一个能力。
 *
 * `definition` 刻意是结构化的而不是一整段散文：四个必填子字段就是模型最容易自由发挥的四个地方
 * （挑错时间字段、分母算错、把空值当未达标、工作日没跳周末）。少填一个，护栏测试会失败。
 */

/** 达标率这类指标共用的输出格式——固定形状才能被数值评测逐单比对，也方便报告直接引用 */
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
  /** 涉及工作日/日历推导的才填（周六日不算工作日；不考虑公共假期和周末临时开仓） */
  workday?: string
  /** 输出格式要求，达标率类直接用 RATE_OUTPUT_SHAPE */
  outputShape?: string
  /**
   * 填了就不让模型现场写代码，直接用这个函数算（逃生舱——某条指标必须精确、不接受任何波动时用）。
   * 刻意挂在口径上而不是挂在能力上：这样"某个指标改成代码算"的成本是给这条口径填一个函数，
   * 不是新建一个能力，否则又退回"每个指标一个能力"的老路。
   * 24H派签/2D/3D/4D/11点出仓已经填了（见下面的 computeTimeWindowMet/computeBefore11ExitMet）；
   * ND（5D及以上）故意没填——窗口小时数由用户问法决定，这个签名拿不到那个数字，继续走模型现场写代码。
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

/** 把结构化口径拼成交给写代码那个模型的原文 */
export function renderMetricDefinition(definition: MetricDefinition): string {
  return [
    `判定规则：${definition.rule}`,
    `必须使用的字段：${definition.fields.join('、')}`,
    `分母：${definition.denominator}`,
    `判定不了（未知）的处理：${definition.unknown}`,
    ...(definition.workday ? [`工作日规则：${definition.workday}`] : []),
    ...(definition.outputShape ? [definition.outputShape] : []),
  ].join('\n')
}

export function findGlossaryTerm(term: string): BusinessGlossaryTerm | undefined {
  const normalized = term.trim()
  return BUSINESS_GLOSSARY.find((t) => t.term === normalized)
}

/** 有口径的术语才能被 analyze_dataset 的 metricTerm 引用 */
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
  outputShape: RATE_OUTPUT_SHAPE,
} as const

/**
 * 以下几个 compute 函数是 24H派签/2D/3D/4D/11点出仓 这几条"公式写死、不接受模型现场发挥"的口径的
 * 确定性实现——填进对应口径的 `compute` 字段后，这条口径直接用这个函数算，模型不参与。
 *
 * ND（5D及以上）没有填：它的窗口小时数 N 由用户问法里的数字决定（问 5D 就是 N=5），`compute` 的
 * 签名只有 `rows`，拿不到 N，没法在这里写成一个固定函数——继续走模型现场写代码。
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
      '取到的明细调用 analyze_dataset 统计；已经填了 compute（见 vendorAnalysis/dispatch24hAggregate.ts 的 ' +
      'isDispatch24hMet），这条口径不会再丢给模型现场写代码算。',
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
      'centerWaybillQuery 取到的明细调用 analyze_dataset 统计；已经填了 compute（见 imile/before11Exit.ts ' +
      '的 computeBefore11ThresholdMs/isBefore11Exit），这条口径不会再丢给模型现场写代码算。',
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
      '比如"3到6天滞留"就是 minDays=3、maxDays=6；"7天以上滞留"就是 minDays=7、不传 maxDays。',
    relatedCapabilityIds: ['stagnantWaybill'],
    status: 'ready',
  },
  {
    term: '长尾单',
    description:
      '站点在仓、按入库日期算超过一定天数还没处理完的运单。问多少天以上算长尾单用 longTailOrders 能力，' +
      'minDays 必填，不传 maxDays 表示"大于等于 minDays 天"；这个能力只返回运单号，要看明细需要再调 centerWaybillQuery。',
    relatedCapabilityIds: ['longTailOrders', 'centerWaybillQuery'],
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
