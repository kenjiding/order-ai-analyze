import { inArray } from 'drizzle-orm'
import { classifyClientCodeBrand } from '../../../shared/clientCode/platformClientCodes'
import { getDb, schema } from '../db'
import { getGlobalImileToken } from '../feishu/globalImileToken'
import { iMileStrToMs, localDateTimeInTz, resolveRegionTz, type AusTz } from '../imile/ausTimezone'
import { computeBefore11ThresholdMs, isBefore11Exit } from '../imile/before11Exit'
import { queryImileInboundScansExport } from '../imile/inbound'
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
import { createImileExportJob, downloadImileExportRows, fetchImileExportFileUrl, POLL_ABORTED_STATUS, pollImileExportJob } from '../imile/ipepExportJob'
import { normalizeImileToken, sleep } from '../imile/shared'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'

export type CenterWaybillQueryParams =
  | { mode: 'waybillNos'; waybillNos: string[] }
  /** 用户没给具体运单号，只给了时间范围：fetch 会先查到件扫描记录拿原始运单号，再查详情 */
  | { mode: 'dateRange'; startDate: string; endDate: string }

/** 纯函数：把到件扫描记录去重成运单号列表 */
export function extractUniqueWaybillNosFromInboundRecords(records: Record<string, string>[]): string[] {
  return [...new Set(records.map((r) => r.waybillNo?.trim()).filter((no): no is string => !!no))]
}

/**
 * 纯函数：到件扫描记录 → 每个运单号的入站时间（scanDate）。2D/3D 口径要用"入站时间"而不是派件时间，
 * 同一运单号可能有多条扫描记录（多次经过/重新入站），取最早一条才是真正的"入站时间"。
 */
export function buildScanDateLookup(records: Record<string, string>[]): Map<string, string> {
  const lookup = new Map<string, string>()
  for (const record of records) {
    const waybillNo = record.waybillNo?.trim()
    const scanDate = record.scanDate?.trim()
    if (!waybillNo || !scanDate) continue
    const existing = lookup.get(waybillNo)
    if (!existing || scanDate < existing) lookup.set(waybillNo, scanDate)
  }
  return lookup
}

/** 没有具体运单号、只给了时间范围：先查到件扫描记录拿原始运单号+入站时间，再交给后面的中心运单查询取详情 */
async function resolveFromDateRange(
  params: { startDate: string; endDate: string },
  userId: string,
  reportSubProgress?: (label: string) => Promise<void>,
): Promise<{ waybillNos: string[]; scanDateByWaybillNo: Map<string, string> }> {
  await reportSubProgress?.(`没有具体运单号，正在按时间范围（${params.startDate} ~ ${params.endDate}）查到件扫描记录获取运单号…`)
  const token = await getGlobalImileToken(userId)
  if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

  const inboundResult = await queryImileInboundScansExport({
    imileToken: normalizeImileToken(token),
    startTime: `${params.startDate} 00:00:00`,
    endTime: `${params.endDate} 23:59:59`,
  })
  if (!inboundResult.ok) throw new Error(`到件扫描查询${inboundResult.message}`)

  const waybillNos = extractUniqueWaybillNosFromInboundRecords(inboundResult.records)
  await reportSubProgress?.(`拿到 ${waybillNos.length} 个运单号，开始查询运单详情…`)
  return { waybillNos, scanDateByWaybillNo: buildScanDateLookup(inboundResult.records) }
}

/** 用户直接给了运单号：单独查一次这些号的到件扫描记录，只为了拿入站时间（2D/3D 要用），查不到就留空 */
async function lookupScanDates(
  waybillNos: string[],
  normalizedToken: string,
  reportSubProgress?: (label: string) => Promise<void>,
): Promise<Map<string, string>> {
  if (!waybillNos.length) return new Map()
  const { startTime, endTime } = wideSearchWindow()
  const inboundResult = await queryImileInboundScansExport({ imileToken: normalizedToken, startTime, endTime, waybillNos })
  if (!inboundResult.ok) {
    await reportSubProgress?.(`查询入站时间失败（2D/3D 字段会缺失）：${inboundResult.message}`)
    return new Map()
  }
  return buildScanDateLookup(inboundResult.records)
}

/** 表头 Chinese → 字段名反过来：字段名 → 中文含义，喂给核心层的通用数据集分析器当"这批数据有哪些字段"的说明 */
const FIELD_DESCRIPTIONS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(CENTER_WAYBILL_QUERY_COLUMN_MAP).map(([zh, field]) => [field, zh])),
  dispatch24hMet: '24H 派签：按「签收时间-派件时间<=24小时」简化口径算好的逐单结果：Y=达标，N=未达标，空=未知（缺签收或派件时间），不要自己用 deliveryTime/signDate 重新算一遍',
  dispatch48hMet: '2D：按「签收时间-入站时间(scanDate)<=48小时」算好的逐单结果——注意口径跟 24H 派签不一样，不是用派件时间，是用入站时间，不要自己重新算',
  dispatch72hMet: '3D：按「签收时间-入站时间(scanDate)<=72小时」算好的逐单结果，口径同 dispatch48hMet，窗口是 72 小时，不要自己重新算',
  scanDate: '入站时间（到件扫描记录里的扫描时间），2D/3D 口径用这个字段而不是派件时间；查不到对应的到件扫描记录时为空，此时 dispatch48hMet/dispatch72hMet 也会是空',
  before11ExitMet: '11点出仓：派件时间是否在到件日的下一个分拣工作日（出仓日）当地时间 11:00 之前算好的逐单结果：Y=达标，N=未达标，空=未知（缺到件时间或派件时间）——跟"出仓派签达成分析"官方统计用的是同一套判定函数，但这里不接假期日历覆盖表，是单号/小批量核对口径，不是站点级官方出仓率，不要自己重新算',
  clientCodeBrand: '按 clientCode 分出的平台归属：temu=命中 Temu 专属 clientCode 名单，shein=命中 Shein 专属 clientCode，local=命中"优先客户配置"（即本地件），other=以上都不是——已经按项目唯一的 shared/clientCode/platformClientCodes 名单判断好，不要自己猜 clientCode 规则',
  deliveryTime: '派件时间，iMile 接口原样返回的墨尔本本地时间字符串——算两个时间点的时间差（比如判断是否<=24小时）可以直接用，但不能当成派件站点的本地时钟时间，各州相对墨尔本有时差',
  signDate: '签收时间，同 deliveryTime，是墨尔本本地时间字符串，不是派件站点本地时间',
  deliveryTimeLocal: '派件时间，已经按这个运单派件网点（dispatchStation）所在州的时区从墨尔本时间转换成当地本地时间——判断"几点前/几点后派件"这类按当地时钟时间的问法，必须用这个字段，不要用 deliveryTime 原始墨尔本时间直接比较',
  signDateLocal: '签收时间，同 deliveryTimeLocal，已转换成签收站点所在州的当地本地时间',
}

/**
 * 「较早时间点-较晚时间点<=N小时」是 24H 派签/2D/3D 这几个能力描述里写死的简化口径，不是开放问法，
 * 没理由每次都现场让模型生成一段日期计算代码（见 dispatch24hMetricSpec.ts 的约定：计算永远在代码里，
 * 模型不参与）。这里算好挂在每一行上，之后 analyzeDataset 只读现成结果，不用自己心算时间差。
 */
function computeWithinHoursMet(earlierTime: string | undefined, laterTime: string | undefined, hours: number): 'Y' | 'N' | '' {
  const earlier = earlierTime?.trim()
  const later = laterTime?.trim()
  if (!earlier || !later) return ''
  const earlierMs = new Date(earlier.replace(' ', 'T')).getTime()
  const laterMs = new Date(later.replace(' ', 'T')).getTime()
  if (Number.isNaN(earlierMs) || Number.isNaN(laterMs)) return ''
  return laterMs - earlierMs <= hours * 60 * 60 * 1000 ? 'Y' : 'N'
}

/** 24H 派签：签收时间-派件时间<=24小时 */
export function computeDispatch24hMet(row: { deliveryTime?: string; signDate?: string }): 'Y' | 'N' | '' {
  return computeWithinHoursMet(row.deliveryTime, row.signDate, 24)
}

/** 2D/3D：签收时间-入站时间(scanDate)<=48/72小时——跟 24H 派签不是同一个起点字段，不能共用 computeDispatch24hMet 的参数 */
export function compute2D3DMet(row: { scanDate?: string; signDate?: string }, hours: number): 'Y' | 'N' | '' {
  return computeWithinHoursMet(row.scanDate, row.signDate, hours)
}

/**
 * 11点出仓：到件日（这里用 firstDsArriveDate 的日期部分近似）的下一个分拣工作日 11:00（当地时区）
 * 前是否已派件——复用官方"出仓派签达成分析"同一套 computeBefore11ThresholdMs/isBefore11Exit，
 * 不接假期日历覆盖表（那张表要按 regionCode 单独查，这里是单号核对口径，精度足够，不做这层接入）。
 */
export function computeBefore11ExitMet(row: { deliveryTime?: string; firstDsArriveDate?: string }, tz: AusTz): 'Y' | 'N' | '' {
  const arrivalDate = row.firstDsArriveDate?.trim().slice(0, 10)
  if (!arrivalDate || !row.deliveryTime?.trim()) return ''
  const thresholdMs = computeBefore11ThresholdMs(arrivalDate, tz)
  return isBefore11Exit(row.deliveryTime, thresholdMs) ? 'Y' : 'N'
}


export type CachedWaybillRow = Record<string, string> & { dispatch24hMet: 'Y' | 'N' | '' }

/**
 * 按单个 waybillNo 缓存导出结果，不是按整次请求的号集缓存——同一轮对话里问 {A,B} 再追问 {A}，
 * 后一问能直接命中缓存，不用等全套号集完全一致才算命中。进程内 Map，多进程/重启后各自为政，
 * 真要扛住横向扩容再换 Redis；10 分钟 TTL 只是为了别让缓存无限占内存，不代表数据本身 10 分钟内一定不变。
 */
const WAYBILL_ROW_CACHE_TTL_MS = 10 * 60 * 1000
const waybillRowCache = new Map<string, { row: CachedWaybillRow; cachedAt: number }>()

function waybillRowCacheKey(userId: string, waybillNo: string): string {
  return `${userId}:${waybillNo}`
}

export function getCachedWaybillRow(userId: string, waybillNo: string, now = Date.now()): CachedWaybillRow | undefined {
  const key = waybillRowCacheKey(userId, waybillNo)
  const hit = waybillRowCache.get(key)
  if (!hit) return undefined
  if (now - hit.cachedAt > WAYBILL_ROW_CACHE_TTL_MS) {
    waybillRowCache.delete(key)
    return undefined
  }
  return hit.row
}

export function setCachedWaybillRow(userId: string, waybillNo: string, row: CachedWaybillRow, now = Date.now()): void {
  waybillRowCache.set(waybillRowCacheKey(userId, waybillNo), { row, cachedAt: now })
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

/** 纯函数，单测用：校验大脑给的参数是否足以确定查询范围（运单号或时间范围二选一） */
export function validateCenterWaybillQueryParams(rawArgs: unknown): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as {
    waybillNos?: unknown
    startDate?: unknown
    endDate?: unknown
  }
  const waybillNos = Array.isArray(args.waybillNos)
    ? args.waybillNos.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
    : []
  if (waybillNos.length) {
    return { ok: true, params: { mode: 'waybillNos', waybillNos } satisfies CenterWaybillQueryParams }
  }
  if (typeof args.startDate === 'string' && args.startDate.trim() && typeof args.endDate === 'string' && args.endDate.trim()) {
    return {
      ok: true,
      params: { mode: 'dateRange', startDate: args.startDate.trim(), endDate: args.endDate.trim() } satisfies CenterWaybillQueryParams,
    }
  }
  return { ok: false, error: '需要提供具体的运单号（waybillNos），或者明确的时间范围（startDate/endDate），二者至少要有一个' }
}

/** 给一批原始导出行算好 met 字段/本地时间并立刻写缓存——按批算而不是等全部批次下载完再算，
 * 这样某一批中途暂停/失败时，前面已经下载成功的批次不会被一起丢掉（见仓库规则 6：失败要可见，不能把已完成的工作静默丢弃） */
async function computeAndCacheBatchRows(
  batchRows: Record<string, string>[],
  userId: string,
  scanDateByWaybillNo: Map<string, string>,
  fallbackRegionCode: string,
): Promise<CachedWaybillRow[]> {
  const [stationTzLookup, priorityClientCodes] = await Promise.all([
    buildStationTzLookup(batchRows.map((r) => r.dispatchStation ?? '')),
    loadPriorityClientCodes(),
  ])
  const fallbackTz = resolveRegionTz(fallbackRegionCode)
  const rowsWithMet: CachedWaybillRow[] = batchRows.map((row) => {
    const tz = stationTzLookup.get(row.dispatchStation?.trim() ?? '') ?? fallbackTz
    const scanDate = scanDateByWaybillNo.get(row.waybillNo?.trim() ?? '') ?? ''
    return {
      ...row,
      scanDate,
      dispatch24hMet: computeDispatch24hMet(row),
      dispatch48hMet: compute2D3DMet({ scanDate, signDate: row.signDate }, 48),
      dispatch72hMet: compute2D3DMet({ scanDate, signDate: row.signDate }, 72),
      before11ExitMet: computeBefore11ExitMet(row, tz),
      clientCodeBrand: classifyClientCodeBrand(row.clientCode, priorityClientCodes),
      deliveryTimeLocal: row.deliveryTime?.trim() ? localDateTimeInTz(iMileStrToMs(row.deliveryTime), tz) : '',
      signDateLocal: row.signDate?.trim() ? localDateTimeInTz(iMileStrToMs(row.signDate), tz) : '',
    }
  })
  for (const row of rowsWithMet) {
    if (row.waybillNo) setCachedWaybillRow(userId, row.waybillNo, row)
  }
  return rowsWithMet
}

async function fetchCenterWaybillRows(
  typedParams: CenterWaybillQueryParams,
  userId: string,
  /** 查不到运单自己派件站点配置时的兜底时区——用当前账号所在州，好过完全不转换 */
  fallbackRegionCode: string,
  reportSubProgress?: (label: string) => Promise<void>,
  /** 协作式暂停标志：每一批开始前、以及导出轮询的每个 tick 都会检查一次 */
  checkPauseRequested?: () => Promise<boolean>,
): Promise<{ rows: CachedWaybillRow[]; requestedWaybillNos: string[]; paused?: boolean }> {
  let waybillNos: string[]
  // dateRange 模式本来就要先查一遍到件扫描记录拿运单号，入站时间（scanDate）顺手一起拿了，不用再查一次；
  // waybillNos 模式（用户直接给号）还没查过到件扫描，入站时间留空，等拿到 missingNos 后单独查一次（见下）
  let scanDateByWaybillNo: Map<string, string>
  if (typedParams.mode === 'waybillNos') {
    waybillNos = typedParams.waybillNos
    scanDateByWaybillNo = new Map()
  } else {
    const resolved = await resolveFromDateRange(typedParams, userId, reportSubProgress)
    waybillNos = resolved.waybillNos
    scanDateByWaybillNo = resolved.scanDateByWaybillNo
  }
  const uniqueNos = [...new Set(waybillNos.filter((no) => no.trim().length > 0))]
  if (!uniqueNos.length) return { rows: [], requestedWaybillNos: [] }

  const cachedRows: CachedWaybillRow[] = []
  const missingNos: string[] = []
  for (const no of uniqueNos) {
    const cached = getCachedWaybillRow(userId, no)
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
    scanDateByWaybillNo = await lookupScanDates(missingNos, normalizedToken, reportSubProgress)
  }

  const { startTime, endTime } = wideSearchWindow()
  const batches = chunkArray(missingNos, WAYBILL_QUERY_BATCH_SIZE)
  const rows: CachedWaybillRow[] = []

  for (let i = 0; i < batches.length; i += 1) {
    if (await checkPauseRequested?.()) return { rows: [...cachedRows, ...rows], requestedWaybillNos: uniqueNos, paused: true }

    await reportSubProgress?.(`正在创建导出任务（第 ${i + 1}/${batches.length} 批）…`)
    const created = await createImileExportJob(normalizedToken, PAGE, {
      jobType: 1,
      bizType: BIZ_TYPE,
      jobName: JOB_NAME,
      titles: TITLES_XML,
      queryContent: buildQueryContent({ waybillNos: batches[i], startTime, endTime }),
    })
    if (!created.ok) throw new Error(`中心运单查询${created.message}`)

    const polled = await pollImileExportJob(
      normalizedToken,
      PAGE,
      { moduleId: MODULE_ID, userCode: created.userCode, jobType: 1, bizType: BIZ_TYPE, jobId: created.jobId },
      {
        // 用真实进度（outCount 有没有在长）判断要不要继续等，不是数一个固定轮询次数——
        // 批量变大之后导出本来就要花更久，固定次数很容易在正常进展中被误判成超时
        onProgress: (status) => reportSubProgress?.(`任务已创建，正在轮询（已导出 ${status.outCount}/${status.totalCount}）…`),
        shouldAbort: checkPauseRequested,
      },
    )
    if (!polled.ok) {
      if (polled.status === POLL_ABORTED_STATUS) return { rows: [...cachedRows, ...rows], requestedWaybillNos: uniqueNos, paused: true }
      throw new Error(`中心运单查询${polled.message}`)
    }

    await reportSubProgress?.('正在下载导出结果…')
    const fileUrl = await fetchImileExportFileUrl(normalizedToken, PAGE, polled.outFilePath)
    if (!fileUrl.ok) throw new Error(`中心运单查询${fileUrl.message}`)
    const batchRows = await downloadImileExportRows(fileUrl.url, CENTER_WAYBILL_QUERY_COLUMN_MAP)
    // 这一批算好、缓存好才算数——下一批万一超时/被暂停，这一批已经落地的结果不会被一起丢掉
    rows.push(...(await computeAndCacheBatchRows(batchRows, userId, scanDateByWaybillNo, fallbackRegionCode)))
    if (i < batches.length - 1) await sleep(300)
  }

  return { rows: [...cachedRows, ...rows], requestedWaybillNos: uniqueNos }
}

export const centerWaybillQueryCapability: CapabilityDefinition = {
  id: 'centerWaybillQuery',
  description:
    '查询运单的详细信息，包括：当前派件司机、司机所属承运供应商；最新扫描/派件网点（可用来判断这个单' +
    '现在在哪个站点）；配送状态、完结状态、退件状态、拦截状态、NDR状态；下单/收件/派件/签收等时间线；' +
    '问题件上报时间/类型/原因；按 clientCode 分出的平台归属（temu/shein/本地件/其他）；以及按「签收时间-派件时间<=24小时」判断24H是否达标、' +
    '按「签收时间-入站时间<=48/72小时」判断2D/3D是否达标（注意24H和2D/3D的起点字段不一样）、' +
    '按「派件时间是否在出仓日11点前」判断是否11点前出仓（这些都是' +
    '单运单/小批量快速核对，不是大盘的正式结算数字，24H/2D/3D 大盘统计请用 dispatch24h 能力）。' +
    '支持两种问法：1) 用户点名了具体运单号；2) 用户没给具体运单号、只给了时间范围/日期，会先按时间范围查' +
    '到件扫描记录拿到原始运单号，再查详情。返回的是原始数据集，字段多、问法开放，拿到结果后要用 ' +
    'analyze_dataset 对这批数据做具体提问才能回答用户的问题。',
  glossary: {
    dispatch24hMet:
      '本能力按「签收时间-派件时间<=24小时」这个简化口径逐单判断，和"24H派签达标率"大盘的结算口径不是一回事' +
      '（大盘按到件日历区分固定截止/滚动窗口），仅供核对单个运单参考，不能当作正式对账数字；' +
      '值为空（未知）通常是因为这个单还没签收或缺派件时间，不代表没达标',
    dispatch48hMet: '2D：按「签收时间-入站时间(scanDate)<=48小时」判断，起点是入站时间不是派件时间，跟 dispatch24hMet 不是同一个起点字段，不要混用',
    dispatch72hMet: '3D：口径同 dispatch48hMet，窗口是 72 小时',
    scanDate: '入站时间，来自到件扫描记录；查不到对应记录时为空，此时 dispatch48hMet/dispatch72hMet 也是空（未知，不代表未达标）',
    before11ExitMet:
      '11点出仓：派件时间是否在到件日的下一个分拣工作日当地时间 11 点前，跟官方"出仓派签达成分析"同一套判定逻辑，' +
      '但不接假期日历覆盖表，仅供单号核对，不能当作站点级官方出仓率',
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
  // 要连这份清单一起看，不能只看上面 description 那段话举没举到那个词
  availableFields: FIELD_DESCRIPTIONS,

  async loadCandidates(): Promise<Record<string, unknown>> {
    return {} // 运单号不是一个可枚举的候选名单，不需要候选校验
  },

  buildParamsSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        waybillNos: { type: 'array', items: { type: 'string' }, description: '用户提到的运单号原文；提供了这个就不用再填时间范围' },
        startDate: { type: 'string', description: 'YYYY-MM-DD，没有具体运单号、只有时间范围时才填' },
        endDate: { type: 'string', description: 'YYYY-MM-DD' },
      },
    }
  },

  validateParams(rawArgs): CapabilityParamsResult {
    return validateCenterWaybillQueryParams(rawArgs)
  },

  async fetch(params, regionCode, _isSuperAdmin, userId, reportSubProgress, checkPauseRequested): Promise<CapabilityResult> {
    const typedParams = params as CenterWaybillQueryParams
    const { rows, requestedWaybillNos, paused } = await fetchCenterWaybillRows(
      typedParams,
      userId,
      regionCode,
      reportSubProgress,
      checkPauseRequested,
    )
    if (paused) return { kind: 'paused' }

    const foundNos = new Set(rows.map((r) => r.waybillNo))
    const notFound = requestedWaybillNos.filter((no) => !foundNos.has(no))
    const notes = notFound.length ? [`以下运单号没有查到结果：${notFound.join('、')}`] : []

    if (!rows.length) {
      return { kind: 'computed', result: { kind: 'content', content: '没有查到任何运单记录。', caveats: notes } }
    }
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_DESCRIPTIONS, notes }
  },
}
