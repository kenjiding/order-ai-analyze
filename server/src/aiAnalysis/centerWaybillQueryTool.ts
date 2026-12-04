import { createHash } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import { classifyClientCodeBrand } from '../../../shared/clientCode/platformClientCodes'
import { getDb, schema } from '../db'
import { getGlobalImileToken } from '../feishu/globalImileToken'
import { iMileStrToMs, localDateTimeInTz, resolveRegionTz, type AusTz } from '../imile/ausTimezone'
import { queryImileInboundScansExport } from '../imile/inbound'
import {
  inboundCacheToday,
  enumerateDates,
  fetchAndStoreInboundScanDays,
  loadInboundScanCacheDays,
  loadInboundScanExportRecords,
  missingInboundScanDates,
} from '../imile/inboundScanCache'
import { loadPriorityClientCodes } from '../priorityClients'
import {
  BIZ_TYPE,
  buildQueryContent,
  CENTER_WAYBILL_QUERY_COLUMN_MAP,
  chunkArray,
  JOB_NAME,
  MODULE_ID,
  PAGE,
  TITLES_XML,
  WAYBILL_QUERY_BATCH_SIZE,
  wideSearchWindow,
} from '../imile/centerWaybillQuery'
import { fetchImileExportRows, POLL_ABORTED_STATUS, type ExportStepNotice } from '../imile/ipepExportJob'
import { normalizeImileToken, runWithImileHubcode, sleep } from '../imile/shared'
import type { AgentRunNotice } from './agentRunEvents'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'
import { assertWithinDatasetLimit } from './core/datasetLimits'
import { createShortTermCache } from './core/shortTermCache'

/** 批次数是展示前缀，活动身份留在导出链路自己生成的 activityId 上，这样每一批仍是独立的一条进度。 */
function prefixExportStep(
  prefix: string,
  report?: (notice: AgentRunNotice) => Promise<void>,
): (notice: ExportStepNotice) => Promise<void> {
  return async (notice) => {
    await report?.({ ...notice, label: `${prefix}${notice.label}` })
  }
}

/** 给一批运单号补入站时间——同一区域短时间内问到同一组运单号直接复用（不按 userId 隔离：运单明细内容
 * 跟查询者是谁无关，只按站点/区域权限过滤，同一区域不同用户应该共享）。按单号查对不上站点+日期缓存，不读那份库。
 * value 存成 Record<string,string>（不是 Map）——Map 不能直接 JSON.stringify，这里存进 Redis 前后要转换。 */
const inboundScanByWaybillNosCache = createShortTermCache<Record<string, InboundScanInfo>>({
  namespace: 'inboundScanByWaybillNos',
})

export type CenterWaybillQueryParams =
  /** stationCode 可选：提供了能让 2D/3D 入站时间核对更准（到件扫描记录按单个站点查，查错站点会拿到空结果） */
  | { mode: 'waybillNos'; waybillNos: string[]; stationCode?: string }
  /**
   * 用户没给具体运单号，只给了时间范围：fetch 会先查到件扫描记录拿原始运单号，再查详情。
   * stationCode 必填——iMile 的到件扫描查询接口本身是按单个站点查的（hubcode 对不上会接口成功但结果是空的/
   * 悄悄查到另一个站点的数据，不会报错），不给站点就没法知道该查哪个站点。
   */
  | { mode: 'dateRange'; startDate: string; endDate: string; stationCode: string }

/** 纯函数：把到件扫描记录去重成运单号列表 */
export function extractUniqueWaybillNosFromInboundRecords(records: Record<string, string>[]): string[] {
  return [...new Set(records.map((r) => r.waybillNo?.trim()).filter((no): no is string => !!no))]
}

/** 按时间范围查入站数据，单次最多支持的天数——iMile 到件扫描导出按天跑，范围太长会把一次查询拖得
 * 很久、也会让单次返回的运单量失控，必须在喂给上游之前先挡住，不能等查完才在别的闸口被拒 */
export const MAX_INBOUND_QUERY_DAYS = 7

export type InboundScanInfo = {
  scanDate: string
  /** 操作这一单入站扫描的人，也就是分拣员/小工，不是派件司机 */
  operator: string
}

/**
 * 纯函数：到件扫描记录 → 每个运单号最早一次入站扫描的信息（时间 + 操作人）。2D/3D 口径要用
 * "入站时间"而不是派件时间，同一运单号可能有多条扫描记录（多次经过/重新入站），取最早一条才是
 * 真正的"入站时间"；操作人跟着这条最早记录一起取，代表真正把这个包裹扫描入站的那个人。
 */
export function buildScanDateLookup(records: Record<string, string>[]): Map<string, InboundScanInfo> {
  const lookup = new Map<string, InboundScanInfo>()
  for (const record of records) {
    const waybillNo = record.waybillNo?.trim()
    const scanDate = record.scanDate?.trim()
    if (!waybillNo || !scanDate) continue
    const existing = lookup.get(waybillNo)
    if (!existing || scanDate < existing.scanDate) {
      lookup.set(waybillNo, { scanDate, operator: record.operator?.trim() ?? '' })
    }
  }
  return lookup
}

/** 纯函数：iMile 接口报错是不是"这个 token 没有这个站点的数据权限"——站点权限由 iMile 接口自己
 * 管控，不是本系统能绕过或臆测的，命中就该如实告知用户，不能当成"当天没有入站"悄悄吞掉 */
export function isLikelyImilePermissionDenied(error: { status: number; message: string }): boolean {
  if (error.status === 401) return true
  return /unauthorized|无权限|没有权限/i.test(error.message)
}

/** 没有具体运单号、只给了时间范围：按站点+日期读到件扫描缓存，缺的天（含当天）再导出并写入。 */
async function resolveFromDateRange(
  params: { startDate: string; endDate: string; stationCode: string },
  userId: string,
  reportSubProgress?: (notice: AgentRunNotice) => Promise<void>,
  /** 协作式暂停标志：这一步本身是个可能耗时很久的导出轮询，必须跟后面的批量详情查询一样能被暂停，
   * 不能让用户点了暂停还是只能干等到轮询超时 */
  checkPauseRequested?: () => Promise<boolean>,
): Promise<{
  waybillNos: string[]
  scanInfoByWaybillNo: Map<string, InboundScanInfo>
  paused?: boolean
  /** 命中的话，说明当前 token 大概率没有这个站点的数据权限——不是"当天没有入站"，调用方应该
   * 直接把这句话当成最终答案告知用户，不能继续往下算成"查到 0 条" */
  permissionDenied?: string
}> {
  if (await checkPauseRequested?.()) return { waybillNos: [], scanInfoByWaybillNo: new Map(), paused: true }

  const token = await getGlobalImileToken(userId)
  if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

  const dates = enumerateDates(params.startDate, params.endDate)
  const cached = await loadInboundScanCacheDays(params.stationCode, dates)
  const missing = missingInboundScanDates({ dates, cached, today: inboundCacheToday() })
  if (missing.length === 0) {
    await reportSubProgress?.(`命中到件缓存，直接复用 ${params.startDate} ~ ${params.endDate} 的扫描记录`)
  } else {
    await reportSubProgress?.(`没有具体运单号，正在按时间范围（${missing[0]} ~ ${missing[missing.length - 1]}）查到件扫描记录获取运单号…`)
    const stored = await fetchAndStoreInboundScanDays({
      imileToken: normalizeImileToken(token),
      stationCode: params.stationCode,
      startDate: missing[0]!,
      endDate: missing[missing.length - 1]!,
      writeDates: missing,
      onStep: reportSubProgress,
      shouldAbort: checkPauseRequested,
    })
    if (!stored.ok) {
      if (stored.status === POLL_ABORTED_STATUS) return { waybillNos: [], scanInfoByWaybillNo: new Map(), paused: true }
      if (isLikelyImilePermissionDenied(stored)) {
        return {
          waybillNos: [],
          scanInfoByWaybillNo: new Map(),
          permissionDenied: `当前账号的 iMile token 没有「${params.stationCode}」这个站点的入站数据权限（接口返回未授权），不是这个站点当天没有包裹，请确认 token 配置或换一个有权限的站点`,
        }
      }
      throw new Error(`到件扫描查询${stored.message}`)
    }
  }

  const records = await loadInboundScanExportRecords(params.stationCode, dates)
  if (!records) throw new Error('到件缓存写入后仍缺日期')
  const waybillNos = extractUniqueWaybillNosFromInboundRecords(records)
  await reportSubProgress?.(`拿到 ${waybillNos.length} 个运单号，开始查询运单详情…`)
  return { waybillNos, scanInfoByWaybillNo: buildScanDateLookup(records) }
}

/** 用户直接给了运单号：单独查一次这些号的到件扫描记录，只为了拿入站时间（2D/3D 要用），查不到就留空 */
async function lookupScanDates(
  waybillNos: string[],
  normalizedToken: string,
  regionCode: string,
  reportSubProgress?: (notice: AgentRunNotice) => Promise<void>,
): Promise<Map<string, InboundScanInfo>> {
  if (!waybillNos.length) return new Map()
  // 号集本身做哈希再当 key：直接拼接的话 9000 个号就是 120KB 的 key、50 万个号是 6MB 的 key，
  // 每次 get/set 都要把这串发过网络，还要占 Redis 的 key 内存（原来是进程内 Map 的 key，不走网络，
  // 搬到 Redis 后才成问题）。固定 64 字符的摘要同样能保证"号集完全一致才算命中"
  const digest = createHash('sha256').update([...waybillNos].sort().join(',')).digest('hex')
  const cacheKey = `${regionCode}::${digest}`
  const result = await inboundScanByWaybillNosCache.getOrFetch(cacheKey, async () => {
    const { startTime, endTime } = wideSearchWindow()
    const inboundResult = await queryImileInboundScansExport({ imileToken: normalizedToken, startTime, endTime, waybillNos, onStep: reportSubProgress })
    if (!inboundResult.ok) {
      await reportSubProgress?.(`查询入站时间失败（2D/3D 字段会缺失）：${inboundResult.message}`)
      return {}
    }
    return Object.fromEntries(buildScanDateLookup(inboundResult.records))
  })
  return new Map(Object.entries(result))
}

/**
 * 字段名 → 短中文含义（表头 Chinese → 字段名 反过来），进 orchestrator 的能力目录当路由信号用。
 * 这里只能放一行短标签：长口径说明放下面的 FIELD_NOTES，它只在真正用到这批数据的时候才需要。
 * 目录是每一轮请求都要重发的，能力数涨到 20-30+ 之后，每个能力往目录里塞几段 300 字的口径说明，
 * 既烧 token 也会把关键规则的注意力稀释掉（见 core/capabilityClaims.ts 顶部注释）。
 */
const FIELD_LABELS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(CENTER_WAYBILL_QUERY_COLUMN_MAP).map(([zh, field]) => [field, zh])),
  scanDate: '入站时间（到件扫描时间），ND 时效的起点',
  operator: '入站操作人（分拣员/小工，不是派件司机）',
  clientCodeBrand: '平台归属：temu/shein/local/other，已算好',
  deliveryTime: '派件时间（墨尔本本地时间）',
  signDate: '签收时间（墨尔本本地时间）',
  deliveryTimeLocal: '派件时间（派件站点所在州的当地时间）',
  signDateLocal: '签收时间（签收站点所在州的当地时间）',
}

/**
 * 口径说明/使用警告：只随数据集结果返回（给 analyze_dataset 和报告生成用），不进能力目录。
 * 这些知识只在"真的要用这个字段算东西"的时候才有用，调用前的路由判断不需要它们。
 */
const FIELD_NOTES: Record<string, string> = {
  scanDate:
    '入站时间（到件扫描记录里的扫描时间），不是派件时间——2D/3D/4D/ND 这类时效口径的起点是它；' +
    '查不到对应的到件扫描记录时为空，此时所有以入站时间为起点的时效都判定不了（未知，不代表未达标）',
  operator:
    '操作这一单入站扫描（到件扫描）的人员，也就是分拣员/小工的姓名或工号，不是派件司机、也不是最新扫描人（lastScanUserName）——' +
    '后者可能是后面任何一个阶段的扫描人，只有 operator 对应的是"入站"这一个动作。跟 scanDate 共用同一条入站扫描记录，查不到时为空',
  clientCodeBrand: '按 clientCode 分出的平台归属：temu=命中 Temu 专属 clientCode 名单，shein=命中 Shein 专属 clientCode，local=命中"优先客户配置"（即本地件），other=以上都不是——已经按项目唯一的 shared/clientCode/platformClientCodes 名单判断好，不要自己猜 clientCode 规则',
  deliveryTime: '派件时间，iMile 接口原样返回的墨尔本本地时间字符串——算两个时间点的时间差（比如判断是否<=24小时）可以直接用，但不能当成派件站点的本地时钟时间，各州相对墨尔本有时差',
  signDate: '签收时间，同 deliveryTime，是墨尔本本地时间字符串，不是派件站点本地时间',
  deliveryTimeLocal: '派件时间，已经按这个运单派件网点（dispatchStation）所在州的时区从墨尔本时间转换成当地本地时间——判断"几点前/几点后派件"这类按当地时钟时间的问法，必须用这个字段，不要用 deliveryTime 原始墨尔本时间直接比较',
  signDateLocal: '签收时间，同 deliveryTimeLocal，已转换成签收站点所在州的当地本地时间',
  dispatchStationTz: '这个运单派件网点所在州的 IANA 时区标识，内部换算用，不是业务字段，一般不需要用它回答问题',
}

/** 随数据集返回的完整字段说明：短标签打底，有长口径说明的字段用长说明覆盖 */
const FIELD_DESCRIPTIONS: Record<string, string> = { ...FIELD_LABELS, ...FIELD_NOTES }

/**
 * 这个能力只负责取数和数据准备，不做业务判定。
 *
 * 以前这里有 computeDispatch24hMet / compute2D3DMet / computeBefore11ExitMet 三个函数，把 24H 派签、
 * 2D/3D/4D、11点出仓逐单算成 Y/N/空 挂在每一行上。已经移除：这些是业务口径，现在登记在
 * core/businessGlossary.ts，由模型按口径原文现场写代码在沙箱里算（见 codeGenReducer 的 metricDefinition）。
 *
 * 为什么要移除而不是留着：每加一个指标就在这里加一个算好的字段，等于把业务逻辑枚举进 agent——
 * 指标越多字段越多，而且只能回答"已经被枚举过"的问法（问 5D 就没有字段可用）。口径化之后，
 * 新增同族指标是口径表里加一条，这个文件不用动。数值准不准由 metricEval/ 的数值评测集盯着。
 */
export type CachedWaybillRow = Record<string, string>

/**
 * 按单个 waybillNo 缓存导出结果，不是按整次请求的号集缓存——同一轮对话里问 {A,B} 再追问 {A}，
 * 后一问能直接命中缓存，不用等全套号集完全一致才算命中。
 * 按 regionCode 分桶，不按 userId——运单明细内容跟查询者是谁无关，只按站点/区域权限过滤，
 * 同一区域不同用户查同一批运单号应该直接共享，不用各自重新打一遍上游接口。
 */
const waybillRowCache = createShortTermCache<CachedWaybillRow>({ namespace: 'waybillRow' })

function waybillRowCacheKey(regionCode: string, waybillNo: string): string {
  return `${regionCode}::${waybillNo}`
}

export async function getCachedWaybillRow(regionCode: string, waybillNo: string): Promise<CachedWaybillRow | undefined> {
  return waybillRowCache.get(waybillRowCacheKey(regionCode, waybillNo))
}

export async function setCachedWaybillRow(regionCode: string, waybillNo: string, row: CachedWaybillRow): Promise<void> {
  await waybillRowCache.set(waybillRowCacheKey(regionCode, waybillNo), row)
}

/** 批量读——一个请求里要查的 waybillNo 可能上到几十万个，必须一个 Redis 管道打完，不能逐个 await。
 * 返回值按 waybillNo（不是 redis key）为 key，方便调用方直接用。 */
async function getCachedWaybillRows(regionCode: string, waybillNos: string[]): Promise<Map<string, CachedWaybillRow>> {
  const hits = await waybillRowCache.mget(waybillNos.map((no) => waybillRowCacheKey(regionCode, no)))
  const byWaybillNo = new Map<string, CachedWaybillRow>()
  for (const no of waybillNos) {
    const hit = hits.get(waybillRowCacheKey(regionCode, no))
    if (hit) byWaybillNo.set(no, hit)
  }
  return byWaybillNo
}

/** 批量写——同理，一个批次（最多 WAYBILL_QUERY_BATCH_SIZE 条）一次管道写完 */
async function setCachedWaybillRows(regionCode: string, rows: CachedWaybillRow[]): Promise<void> {
  const entries: Array<[string, CachedWaybillRow]> = []
  for (const row of rows) {
    if (row.waybillNo) entries.push([waybillRowCacheKey(regionCode, row.waybillNo), row])
  }
  await waybillRowCache.mset(entries)
}

/**
 * 运单的 dispatchStation 是站点展示名（比如"ADL DS"），要按这个站点自己配置的州去解析时区——
 * 跟 11 点出仓率/24H 派签率用的是同一套 ausTimezone.ts 机制（见 dispatch24hAggregate.ts 的
 * dispatchExitThresholdMs），不是按发请求账号自己的州。查不到配置（站点没接入出仓派签分析）
 * 的站点，由调用方自己决定兜底时区，这里只负责查已配置的部分。
 */
async function buildStationTzLookup(stationNames: string[]): Promise<Map<string, AusTz>> {
  const names = [...new Set(stationNames.map((n) => n.trim()).filter(Boolean))]
  const lookup = new Map<string, AusTz>()
  if (!names.length) return lookup
  const db = getDb()
  const t = schema.dispatchPerformanceConfigs
  const rows = await db.select({ stationName: t.stationName, regionCode: t.regionCode }).from(t).where(inArray(t.stationName, names))
  for (const row of rows) lookup.set(row.stationName, resolveRegionTz(row.regionCode))
  return lookup
}

/**
 * 纯函数，单测用：校验大脑给的参数是否足以确定查询范围（运单号或时间范围二选一），
 * dateRange 模式必须带 stationCode，waybillNos 模式可选。stationCode 是自由字符串，不在这里
 * 枚举候选名单校验——站点是否真实存在由 stationQuery 能力动态核对，这里再维护一份候选名单
 * 只会跟别的能力对不齐（见 orchestrator 系统提示词规则 9）。
 */
export function validateCenterWaybillQueryParams(rawArgs: unknown): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as {
    waybillNos?: unknown
    startDate?: unknown
    endDate?: unknown
    stationCode?: unknown
  }
  const rawStationCode = typeof args.stationCode === 'string' ? args.stationCode.trim() : ''

  const waybillNos = Array.isArray(args.waybillNos)
    ? args.waybillNos.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
    : []
  if (waybillNos.length) {
    return {
      ok: true,
      params: { mode: 'waybillNos', waybillNos, ...(rawStationCode ? { stationCode: rawStationCode } : {}) } satisfies CenterWaybillQueryParams,
    }
  }
  if (typeof args.startDate === 'string' && args.startDate.trim() && typeof args.endDate === 'string' && args.endDate.trim()) {
    if (!rawStationCode) {
      return {
        ok: false,
        error:
          '按时间范围查时必须提供 stationCode——到件扫描记录是按单个站点查的，不给站点会查到别的站点的数据而不是报错，' +
          '先用 stationQuery 核对清楚要查的是哪个站点',
      }
    }
    const startDate = args.startDate.trim()
    const endDate = args.endDate.trim()
    const spanDays = enumerateDates(startDate, endDate).length
    if (spanDays > MAX_INBOUND_QUERY_DAYS) {
      return {
        ok: false,
        error:
          `按时间范围查入站数据一次最多支持 ${MAX_INBOUND_QUERY_DAYS} 天，当前请求跨度 ${spanDays} 天——数据量太大，` +
          '请提醒用户由于数据量巨大一次最多只能分析一周的数据，缩小到 7 天以内，或分成多段按周分别查询后再汇总',
      }
    }
    return {
      ok: true,
      params: { mode: 'dateRange', startDate, endDate, stationCode: rawStationCode } satisfies CenterWaybillQueryParams,
    }
  }
  return { ok: false, error: '需要提供具体的运单号（waybillNos），或者明确的时间范围（startDate/endDate），二者至少要有一个' }
}

/** 给一批原始导出行算好 met 字段/本地时间并立刻写缓存——按批算而不是等全部批次下载完再算，
 * 这样某一批中途暂停/失败时，前面已经下载成功的批次不会被一起丢掉（见仓库规则 6：失败要可见，不能把已完成的工作静默丢弃） */
async function computeAndCacheBatchRows(
  batchRows: Record<string, string>[],
  scanInfoByWaybillNo: Map<string, InboundScanInfo>,
  fallbackRegionCode: string,
): Promise<CachedWaybillRow[]> {
  const [stationTzLookup, priorityClientCodes] = await Promise.all([
    buildStationTzLookup(batchRows.map((r) => r.dispatchStation ?? '')),
    loadPriorityClientCodes(),
  ])
  const fallbackTz = resolveRegionTz(fallbackRegionCode)
  // 这里只做"取数 + 数据准备"，不做任何业务判定：
  // - scanDate/operator 是另一次 iMile 导出接口的产物（运单明细列里没有），模型拿不到，必须在这里补齐
  // - xxxLocal 是时区换算，tz 要查"站点→州"映射，属于数据准备
  // - clientCodeBrand 是按配置名单（编译期常量 + DB 优先客户表）给行打标，模型手里没有这份名单
  // 达标/时效这类业务公式**不在这里算**，它们是 core/businessGlossary.ts 里的口径，由模型按口径现场写代码算
  const preparedRows: CachedWaybillRow[] = batchRows.map((row) => {
    const tz = stationTzLookup.get(row.dispatchStation?.trim() ?? '') ?? fallbackTz
    const scanInfo = scanInfoByWaybillNo.get(row.waybillNo?.trim() ?? '')
    return {
      ...row,
      scanDate: scanInfo?.scanDate ?? '',
      operator: scanInfo?.operator ?? '',
      clientCodeBrand: classifyClientCodeBrand(row.clientCode, priorityClientCodes),
      deliveryTimeLocal: row.deliveryTime?.trim() ? localDateTimeInTz(iMileStrToMs(row.deliveryTime), tz) : '',
      signDateLocal: row.signDate?.trim() ? localDateTimeInTz(iMileStrToMs(row.signDate), tz) : '',
      // 11点出仓口径要判断"还没派件是因为还没到截止时间、还是截止时间已经过了"，得知道这一单截止时间
      // 对应的当地时区——跟 deliveryTimeLocal 用的是同一个 tz，这里顺手带出去，不用再重新查一遍
      dispatchStationTz: tz,
    }
  })
  await setCachedWaybillRows(fallbackRegionCode, preparedRows)
  return preparedRows
}

async function fetchCenterWaybillRows(
  typedParams: CenterWaybillQueryParams,
  userId: string,
  /** 查不到运单自己派件站点配置时的兜底时区——用当前账号所在州，好过完全不转换 */
  fallbackRegionCode: string,
  reportSubProgress?: (notice: AgentRunNotice) => Promise<void>,
  /** 协作式暂停标志：每一批开始前、以及导出轮询的每个 tick 都会检查一次 */
  checkPauseRequested?: () => Promise<boolean>,
): Promise<{ rows: CachedWaybillRow[]; requestedWaybillNos: string[]; paused?: boolean; permissionDenied?: string }> {
  let waybillNos: string[]
  // dateRange 模式本来就要先查一遍到件扫描记录拿运单号，入站时间/操作人顺手一起拿了，不用再查一次；
  // waybillNos 模式（用户直接给号）还没查过到件扫描，这些信息留空，等拿到 missingNos 后单独查一次（见下）
  let scanInfoByWaybillNo: Map<string, InboundScanInfo>
  if (typedParams.mode === 'waybillNos') {
    waybillNos = typedParams.waybillNos
    scanInfoByWaybillNo = new Map()
  } else {
    const resolved = await resolveFromDateRange(typedParams, userId, reportSubProgress, checkPauseRequested)
    if (resolved.paused) return { rows: [], requestedWaybillNos: [], paused: true }
    if (resolved.permissionDenied) return { rows: [], requestedWaybillNos: [], permissionDenied: resolved.permissionDenied }
    waybillNos = resolved.waybillNos
    scanInfoByWaybillNo = resolved.scanInfoByWaybillNo
  }
  const uniqueNos = [...new Set(waybillNos.filter((no) => no.trim().length > 0))]
  if (!uniqueNos.length) return { rows: [], requestedWaybillNos: [] }
  // 一个运单号基本对应一行，所以这里按号数先早拒一次：不早拒的话，超限的查询要把全部导出批次
  // 跑完（50 万个号 = 100 个批次，可能几十分钟）才在 registerDataset 那道闸被拒，
  // 内存峰值和时间都已经白花了，护栏等于形同虚设
  assertWithinDatasetLimit(uniqueNos.length)

  const cachedByWaybillNo = await getCachedWaybillRows(fallbackRegionCode, uniqueNos)
  const cachedRows: CachedWaybillRow[] = []
  const missingNos: string[] = []
  for (const no of uniqueNos) {
    const cached = cachedByWaybillNo.get(no)
    if (cached) cachedRows.push(cached)
    else missingNos.push(no)
  }
  if (!missingNos.length) {
    await reportSubProgress?.(`命中缓存，直接复用 ${cachedRows.length} 条已查过的运单数据，不重新请求`)
    return { rows: cachedRows, requestedWaybillNos: uniqueNos }
  }
  if (cachedRows.length) {
    await reportSubProgress?.(`其中 ${cachedRows.length} 条命中缓存，剩余 ${missingNos.length} 条需要重新查询…`)
  }

  const token = await getGlobalImileToken(userId)
  if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')
  const normalizedToken = normalizeImileToken(token)

  if (typedParams.mode === 'waybillNos') {
    scanInfoByWaybillNo = await lookupScanDates(missingNos, normalizedToken, fallbackRegionCode, reportSubProgress)
  }

  const { startTime, endTime } = wideSearchWindow()
  const batches = chunkArray(missingNos, WAYBILL_QUERY_BATCH_SIZE)
  const rows: CachedWaybillRow[] = []

  for (let i = 0; i < batches.length; i += 1) {
    if (await checkPauseRequested?.()) return { rows: [...cachedRows, ...rows], requestedWaybillNos: uniqueNos, paused: true }

    // 建任务/轮询/下载这一整条链路（含每一步的人话进度）都交给 fetchImileExportRows 统一编排，
    // 这里只负责给每一步的文案加上"第 N/M 批"前缀，不再自己手动摆 4 个步骤
    const result = await fetchImileExportRows(
      normalizedToken,
      PAGE,
      { jobType: 1, bizType: BIZ_TYPE, jobName: JOB_NAME, titles: TITLES_XML, moduleId: MODULE_ID, queryContent: buildQueryContent({ waybillNos: batches[i], startTime, endTime }) },
      CENTER_WAYBILL_QUERY_COLUMN_MAP,
      {
        shouldAbort: checkPauseRequested,
        onStep: prefixExportStep(`第 ${i + 1}/${batches.length} 批：`, reportSubProgress),
      },
    )
    if (!result.ok) {
      if (result.status === POLL_ABORTED_STATUS) return { rows: [...cachedRows, ...rows], requestedWaybillNos: uniqueNos, paused: true }
      throw new Error(`中心运单查询${result.message}`)
    }
    // 这一批算好、缓存好才算数——下一批万一超时/被暂停，这一批已经落地的结果不会被一起丢掉
    rows.push(...(await computeAndCacheBatchRows(result.rows, scanInfoByWaybillNo, fallbackRegionCode)))
    // 上面按号数的早拒之外再加一道增量检查：上游可能给同一个号返回多行，真实行数会超过号数
    assertWithinDatasetLimit(cachedRows.length + rows.length)
    if (i < batches.length - 1) await sleep(300)
  }

  return { rows: [...cachedRows, ...rows], requestedWaybillNos: uniqueNos }
}

export const centerWaybillQueryCapability: CapabilityDefinition = {
  id: 'centerWaybillQuery',
  summary: '查询运单的详细信息',
  description:
    '查询运单的详细信息，包括：当前派件司机、司机所属承运供应商；最新扫描/派件网点（可用来判断这个单' +
    '现在在哪个站点）；配送状态、完结状态、退件状态、拦截状态、NDR状态；下单/收件/派件/签收等时间线；' +
    '问题件上报时间/类型/原因；按 clientCode 分出的平台归属（temu/shein/本地件/其他）；入站时间（scanDate）；' +
    '以及派件/签收时间的两种时区版本（原始墨尔本时间，和已经换算成派件站点所在州的当地时间 deliveryTimeLocal/signDateLocal）。' +
    '24H 派签、2D/3D/4D/ND 时效、11点前出仓这类达标口径**不在这里算成字段**：它们登记在业务术语与口径表里，' +
    '取到明细之后调 analyze_dataset 并把 metricTerm 填成对应术语名，系统会按登记的口径算。' +
    '支持两种问法：1) 用户点名了具体运单号；2) 用户没给具体运单号、只给了时间范围/日期，会先按时间范围查' +
    '到件扫描记录拿到原始运单号，再查详情——这种按时间范围查的问法必须同时给出 stationCode（候选名单见本次调用的' +
    '参数 schema），到件扫描记录这个上游接口本身是按单个站点查的，不给站点就没法确定查哪个站点，不能只给时间范围。' +
    '"全澳"的入站数据指 Sydney Center / Melbourne Center / Adelaide Center / Perth Center / Brisbane Center 这 5 个' +
    '中心站点的入站数据合集；用户说"悉尼/墨尔本/阿德莱德/珀斯/布里斯班的数据"指的就是对应那一个 center 站点的入站数据，' +
    '不是同名的派件网点（DS）。这 5 个站点的真实 stationCode 要先用 stationQuery 核对，不能自己编；按时间范围查一次只能' +
    '查一个站点，问全澳/多个城市要对这 5 个站点分别各调一次本能力再把结果汇总，不能只调一次当成全澳数据。' +
    '按时间范围查一次最多支持 7 天，超过会被拒绝并提示——范围更长时要主动提醒用户"由于数据量巨大一次最多只能分析' +
    '一周的数据"，并分成多段按周分别查询再汇总，不要连续替用户发起几十次调用。' +
    'iMile 接口本身按 token 控制站点数据权限：如果某个站点查不到数据、或者接口报未授权/401，大概率是当前账号' +
    '没有这个站点的权限，不是这个站点当天真的没有包裹，要如实告知用户是权限问题，不要编造"查无记录"之类的结论。' +
    '返回的是原始数据集，字段多、问法开放，拿到结果后要用 analyze_dataset 对这批数据做具体提问才能回答用户的问题。',
  glossary: {
    scanDate: '入站时间，来自到件扫描记录；查不到对应记录时为空。以入站时间为起点的时效口径（2D/3D/4D/ND）都用它',
    operator: '入站操作人，也就是扫描这个包裹入站的分拣员/小工，不是派件司机，也不是最新扫描人（lastScanUserName）',
    deliveryTimeLocal: '派件时间，已按派件网点所在州的时区从墨尔本时间换算成当地时间；判断"几点前/几点后"这类时钟问法要用它',
    signDateLocal: '签收时间，同 deliveryTimeLocal，已换算成当地时间',
    clientCodeBrand: '按 clientCode 分出的平台归属：temu/shein/local（本地件）/other，已经按项目唯一的 clientCode 名单判断好',
    courierVendor: '当前负责派件的承运供应商名称',
    daName: '当前负责派件的司机姓名',
    lastScanSite: '最新扫描网点，代表这个运单最近经过/所在的站点',
    dispatchStation: '派件网点',
    dispatchStatus: '配送状态原始值，没有本地枚举字典，如遇到不认识的值要如实转述，不要编造含义',
    closeStatusStr: '完结状态原始值，如遇到不认识的值要如实转述，不要编造含义',
    returnStatusStr: '退件状态原始值，如遇到不认识的值要如实转述，不要编造含义',
    interceptStatusStr: '拦截状态原始值，如遇到不认识的值要如实转述，不要编造含义',
    ndrStatus: 'NDR状态原始值，如遇到不认识的值要如实转述，不要编造含义',
  },
  // 真实能拿到的全部字段（含件数/商家上传重量体积/收件总重量体积等计费字段）——判断这个能力支不支持某个问题，
  // 要连这份清单一起看，不能只看上面 description 那段话举没举到那个词。
  // 这里只给短标签，各字段的长口径说明随数据集结果返回（见 FIELD_NOTES）
  availableFields: FIELD_LABELS,
  claims: [
    {
      // 数据集里的站点字段都是"这条运单的属性"，不是站点全集，也不能拿来核对站点编码存不存在
      field: 'dispatchStation',
      type: 'station.code',
      role: 'attribute',
    },
    {
      field: 'waybillNo',
      type: 'waybill.no',
      role: 'key',
    },
    {
      // 跟 supplierConfig 的 routeCode 同一个语义类型：按它能把运单归属到供应商，
      // 这是"按供应商维度统计"不需要专门能力的前提
      field: 'consigneeRouteCode',
      type: 'route.code',
      role: 'key',
    },
  ],
  inputClaims: [
    {
      // 底层到件扫描接口按单个站点查，站点传错不报错、而是静默返回另一个站点的数据，
      // 所以这个值必须来自 stationQuery 核对过的真实编码，不能由模型猜
      param: 'stationCode',
      type: 'station.code',
      providedBy: ['stationQuery'],
      mustComeFromAuthoritativeSource: true,
    },
  ],

  async loadCandidates(): Promise<Record<string, unknown>> {
    return {} // 站点不枚举候选名单，见 validateCenterWaybillQueryParams 顶部注释
  },

  buildParamsSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        waybillNos: { type: 'array', items: { type: 'string' }, description: '用户提到的运单号原文；提供了这个就不用再填时间范围' },
        startDate: { type: 'string', description: 'YYYY-MM-DD，没有具体运单号、只有时间范围时才填' },
        endDate: { type: 'string', description: 'YYYY-MM-DD' },
        stationCode: {
          type: 'string',
          description:
            '站点编码，按时间范围查（没给 waybillNos）时必填，按运单号查时可选（填了能让 2D/3D 入站时间核对更准）。' +
            '不确定就先调用 stationQuery 核对出真实存在的站点编码再传。',
        },
      },
    }
  },

  validateParams(rawArgs): CapabilityParamsResult {
    return validateCenterWaybillQueryParams(rawArgs)
  },

  async fetch(params, regionCode, _isSuperAdmin, userId, reportSubProgress, checkPauseRequested): Promise<CapabilityResult> {
    const typedParams = params as CenterWaybillQueryParams
    const run = () => fetchCenterWaybillRows(typedParams, userId, regionCode, reportSubProgress, checkPauseRequested)
    // stationCode 一旦确定，整条链路（到件扫描查询 + 运单详情查询）都在这个 hubcode 上下文里跑——
    // 这是 iMile 请求头统一封装的"全局参数槽"（AsyncLocalStorage，见 imile/shared.ts 的
    // runWithImileHubcode/getRequestImileHubcode），下游任意一层 iMile 调用取 hubcode 都会自动拿到
    // 这个值，不需要再逐层显式传参；没给 stationCode（纯按运单号查）就不设，走原来的默认行为
    const { rows, requestedWaybillNos, paused, permissionDenied } = typedParams.stationCode
      ? await runWithImileHubcode(typedParams.stationCode, run)
      : await run()
    if (paused) return { kind: 'paused' }
    if (permissionDenied) return { kind: 'computed', result: { kind: 'content', content: permissionDenied, caveats: [] } }

    const foundNos = new Set(rows.map((r) => r.waybillNo))
    const notFound = requestedWaybillNos.filter((no) => !foundNos.has(no))
    const notes = notFound.length ? [`以下运单号没有查到结果：${notFound.join('、')}`] : []

    if (!rows.length) {
      return { kind: 'computed', result: { kind: 'content', content: '没有查到任何运单记录。', caveats: notes } }
    }
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_DESCRIPTIONS, notes }
  },
}
