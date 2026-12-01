/**
 * 内部业务术语登记表——唯一事实来源。大脑模型在决定调用哪个能力之前，先靠这张表认出
 * 用户问的"滞留""长尾单""本地件"之类的词具体指什么、该用哪个能力去查，不用自己猜公式。
 *
 * 每条术语的计算逻辑本身不在这里——全部复用系统里已经验证过的权威实现（见各自 relatedCapabilityIds
 * 对应的能力文件），这张表只做"认词 → 指路"，不重新定义任何一个公式。
 */
export type BusinessGlossaryTerm = {
  term: string
  description: string
  /** 回答这个术语需要哪个/哪些能力，大脑模型据此判断该调用什么 */
  relatedCapabilityIds: string[]
  /** pending：还没有能力能回答，必须调用 report_unsupported，不能自己编一个口径去猜 */
  status: 'ready' | 'pending'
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
      '"local" 即为本地件，这个字段同时也用来判断 shein/temu 包裹。问"本地件的签收情况"（按站点+供应商维度，已签收/未签收数）' +
      '直接用 dispatch24h 能力，它返回结果里每个供应商的 priorityTotal（本地件总数）/priorityUnsigned（本地件未签收数）已经算好，' +
      '已签收数=priorityTotal-priorityUnsigned，不要再用 centerWaybillQuery+analyze_dataset 在原始明细上重新统计。' +
      '单号/小批量核对本地件归属才用 centerWaybillQuery。',
    relatedCapabilityIds: ['dispatch24h', 'centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '24H派签',
    description: '签收时间-派件时间<=24小时。小批量/单号核对用 centerWaybillQuery 返回的 dispatch24hMet 字段；站点+供应商维度的官方达标率用 dispatch24h 能力。',
    relatedCapabilityIds: ['dispatch24h', 'centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '2D',
    description:
      '签收时间-入站时间<=48小时——注意起点不是派件时间，是入站时间（到件扫描记录里的 scanDate），跟 24H 派签的起点字段不一样，' +
      '不要套用 24H 的公式。运单数据里的 dispatch48hMet 字段已经判断好。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '3D',
    description: '签收时间-入站时间<=72小时，口径同 2D（起点也是入站时间，不是派件时间），窗口是 72 小时。运单数据里的 dispatch72hMet 字段已经判断好。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '4D',
    description: '签收时间-入站时间<=96小时，口径同 2D/3D（起点也是入站时间，不是派件时间），窗口是 96 小时。运单数据里的 dispatch96hMet 字段已经判断好。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: 'ND（5D及以上）',
    description:
      '"N天时效"的通用口径：签收时间-入站时间<=N*24小时，N是数字，跟 2D/3D/4D 是完全同一套公式（起点都是入站时间 scanDate，不是派件时间）。' +
      '2/3/4 已经有现成算好的字段（dispatch48hMet/dispatch72hMet/dispatch96hMet），N=5 及以上没有专门字段，' +
      '用 centerWaybillQuery 返回的 scanDate/signDate 两个原始字段，调用 analyze_dataset 按「signDate-scanDate<=N*24小时」这个公式自己统计，' +
      '不是没有口径、也不能套用 24H 派签那个以派件时间为起点的公式。',
    relatedCapabilityIds: ['centerWaybillQuery'],
    status: 'ready',
  },
  {
    term: '11点出仓',
    description: '派件时间是否在到件日的下一个分拣工作日（出仓日）当地时间 11:00 之前——跟"出仓派签达成分析"官方统计用的是同一套判定函数。运单数据里的 before11ExitMet 字段已经判断好（单号/小批量核对口径，站点级官方出仓率不在这个能力里）。',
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
