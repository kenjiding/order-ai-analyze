/**
 * iMile ipep 异步导出任务通用流程：add_export（建任务）→ get_list（轮询直到 outFilePath 出现）→
 * get_url_by_file_key（换真实下载链接）→ 下载 xlsx 取列。用于替代直接查询类接口被限流/风控的场景。
 * 三步都要求 application/x-www-form-urlencoded + front-sec 带非空 userCode（见 portal.ts 顶注释）。
 */
import { randomUUID } from 'node:crypto'
import ExcelJS from 'exceljs'
import { requestImileApi } from './client'
import { buildImilePortalHeaders, type ImilePortalDefaults } from './portal'
import { envFirstOr, isRecord, normalizeImileToken, sleep } from './shared'

/** 导出三步接口默认走 ds（现有调用方行为不变）；page.ipepOrigin 显式指定时才换域名（如下单量监控走 dc）；env 优先。 */
function ipepUrl(page: ImileExportJobPage, envKey: string, path: string): string {
  return envFirstOr([envKey], `${page.ipepOrigin ?? DEFAULT_IPEP_ORIGIN}${path}`)
}

const DEFAULT_IPEP_ORIGIN = 'https://ds.imile.com'

export type ImileExportJobError = { ok: false; status: number; message: string; rawText?: string }

export type ImileExportJobPage = {
  /** 环境变量前缀，如 IMILE_CLOSURE_EXPORT */
  envPrefix: string
  defaults: ImilePortalDefaults
  /** 不传=ds.imile.com；传 https://dc.imile.com 等则 add_export/get_list/get_url_by_file_key 与 x-page-path 都走该域名 */
  ipepOrigin?: string
}

function makeHeaders(token: string, page: ImileExportJobPage): Record<string, string> {
  const pagePath = page.defaults.path ?? ''
  return buildImilePortalHeaders({
    token,
    envPrefix: page.envPrefix,
    defaults: page.defaults,
    sharedEnvPrefixes: ['IMILE_TRACK'],
    // front-sec 只要求 userCode 非空，不校验真实账号，占位值即可（见 portal.ts 顶注释）
    injectUserCode: true,
    overrides: { userCode: envFirstOr([`${page.envPrefix}_USER_CODE`], '1') },
    extra: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(pagePath ? { 'x-page-path': `${page.ipepOrigin ?? DEFAULT_IPEP_ORIGIN}/#${pagePath}` } : {}),
    },
  })
}

function readResultObject(json: unknown): unknown {
  return isRecord(json) ? json.resultObject : undefined
}

/** 步骤1：创建异步导出任务，返回 jobId 与（回填自 front-sec 的）userCode，供步骤2轮询用。 */
export async function createImileExportJob(
  token: string,
  page: ImileExportJobPage,
  params: { jobType: number; bizType: number; jobName: string; queryContent: string; titles?: string },
): Promise<{ ok: true; jobId: string; userCode: string } | ImileExportJobError> {
  const headers = makeHeaders(token, page)
  const result = await requestImileApi({
    url: ipepUrl(page, 'IMILE_IPEP_ADD_EXPORT_URL', '/ipep/job/add_export'),
    method: 'POST',
    headers,
    bodyEncoding: 'form',
    body: {
      jobType: String(params.jobType),
      bizType: String(params.bizType),
      jobName: params.jobName,
      totalCount: '0',
      queryContent: params.queryContent,
      // 少数导出任务（如中心运单查询）要求显式传列定义 XML，否则 iMile 侧报参数缺失
      ...(params.titles ? { titles: params.titles } : {}),
    },
    label: '异步导出任务创建',
    // 这一步失败就是没创建成功（没有半成功状态），重试是安全的；而且"task in progress"这个失败
    // 本身就是"上一个任务还没跑完，请稍等"——跟系统繁忙是同一类"等一下就好"，交给现成的退避重试处理，
    // 不要直接让整个 job 失败（真实线上问题：用户暂停上一次分析后，iMile 侧那个导出任务还在独立跑着，
    // 下一次请求立刻撞上这个限制）。
    retryBusy: true,
  })
  if (!result.ok) {
    return { ok: false, status: result.status, message: result.message, rawText: result.rawText }
  }
  const ro = readResultObject(result.json)
  const jobId = isRecord(ro) ? String(ro.jobId ?? '').trim() : ''
  const userCode = isRecord(ro) ? String(ro.userId ?? '').trim() : ''
  if (!jobId || !userCode) {
    return { ok: false, status: 502, message: '异步导出任务创建返回缺少 jobId/userId' }
  }
  return { ok: true, jobId, userCode }
}

export type ImileExportJobStatus =
  | { ok: true; done: true; outFilePath: string }
  | { ok: true; done: false; outCount: number; totalCount: number }
  | ImileExportJobError

/**
 * 单次查询任务状态（不轮询）：get_list 里匹配 jobId 的那一行，outFilePath 非空代表完成，
 * errorMsg 非空代表失败，否则用 outCount/totalCount 当进度（已导出数量/总数量，每次查询都会更新）。
 * 供需要向前端汇报实时进度的调用方自己控制轮询节奏；不需要进度的用 pollImileExportJob 即可。
 */
export async function checkImileExportJobStatus(
  token: string,
  page: ImileExportJobPage,
  params: { moduleId: number; userCode: string; jobType: number; bizType: number; jobId: string },
): Promise<ImileExportJobStatus> {
  const headers = makeHeaders(token, page)
  const result = await requestImileApi({
    url: ipepUrl(page, 'IMILE_IPEP_GET_LIST_URL', '/ipep/job/get_list'),
    method: 'POST',
    headers,
    bodyEncoding: 'form',
    body: {
      moduleId: String(params.moduleId),
      userCode: params.userCode,
      jobType: String(params.jobType),
      bizType: String(params.bizType),
    },
    label: '导出任务列表查询',
    retryBusy: false,
  })
  if (!result.ok) {
    return { ok: false, status: result.status, message: result.message, rawText: result.rawText }
  }
  const ro = readResultObject(result.json)
  const rows = Array.isArray(ro) ? ro : []
  const match = rows.find((row) => isRecord(row) && String(row.jobId ?? '') === params.jobId)
  if (!isRecord(match)) return { ok: true, done: false, outCount: 0, totalCount: 0 }

  const outFilePath = String(match.outFilePath ?? '').trim()
  if (outFilePath) return { ok: true, done: true, outFilePath }
  const errorMsg = String(match.errorMsg ?? '').trim()
  if (errorMsg) return { ok: false, status: 502, message: `导出任务失败：${errorMsg}` }

  return {
    ok: true,
    done: false,
    outCount: Number(match.outCount ?? 0) || 0,
    totalCount: Number(match.totalCount ?? 0) || 0,
  }
}

/**
 * 一次导出链路上的一步。同一次创建/轮询/下载共用一个 activityId，
 * 调用方据此把几十次轮询收成一条活动，而不是每查一次就新开一行。
 * progress 是已导出比例（0..1）；总数还没出来时不带。
 */
export type ExportStepNotice = {
  activityId: string
  label: string
  progress?: number
}

export type ExportJobPollOptions = {
  intervalMs?: number
  /** 连续这么多次轮询 outCount 都没有增长才放弃——用真实进度判断"卡住了"，不是数一个固定的总轮询次数 */
  maxStalledAttempts?: number
  /** 即使一直有进展也不无限等下去的最终兜底上限（次），ponytail: 固定值，不按 totalCount 自适应，真遇到超大导出常规超时再改 */
  maxTotalAttempts?: number
  /** 每次拿到新一轮状态（还没完成）时回调一次，供调用方往前端汇报"已导出 X/Y" */
  onProgress?: (status: { outCount: number; totalCount: number; attempt: number }) => void | Promise<void>
  /** 协作式中止钩子，每个 tick 检查一次——命中就提前结束轮询（见 POLL_ABORTED_STATUS，不是真的失败） */
  shouldAbort?: () => boolean | Promise<boolean>
  /**
   * 不传时由 fetch/poll 自己生成，保证这一次导出的创建、轮询、下载是同一个活动。
   * 调用方只在想把多次 fetch 并成同一条进度时才自己传入。
   */
  activityId?: string
  /**
   * 建任务/轮询/下载整条链路统一的进度：fetchImileExportRows/fetchImileExportColumnValues 会在
   * 创建、每一轮轮询、下载各上报一次，调用方不用自己在每一步之间手动插播报。
   * 轮询阶段带上已导出比例，文案只是这条活动的当前状态，不是新的一行。
   */
  onStep?: (notice: ExportStepNotice) => void | Promise<void>
}

function bindExportActivity(options?: ExportJobPollOptions): ExportJobPollOptions & { activityId: string } {
  return { ...options, activityId: options?.activityId ?? randomUUID() }
}

async function emitExportStep(
  options: ExportJobPollOptions & { activityId: string },
  label: string,
  progress?: number,
): Promise<void> {
  await options.onStep?.({
    activityId: options.activityId,
    label,
    ...(progress === undefined ? {} : { progress }),
  })
}

/** shouldAbort 命中时 pollImileExportJob 返回的 status——复用 ImileExportJobError 的形状，不单独开一个类型分支，
 * 省得 fetchImileExportRows/fetchImileExportColumnValues 等既有调用方都要跟着改返回类型。
 * 故意用负数：真实 HTTP 状态码永远是正数，这样不会跟 iMile 服务端真实返回的任何状态码撞上
 * （比如 499 其实是 nginx 真会返回的"客户端提前断开"状态，用它当标记会把真实上游错误误判成用户暂停）。 */
export const POLL_ABORTED_STATUS = -1

/**
 * 步骤2：轮询任务列表，直到匹配 jobId 的任务行出现 outFilePath（完成）或 errorMsg（失败）。
 * 放弃条件按"真实进度"判断：outCount 连续 maxStalledAttempts 次都没有增长才算卡住，
 * 不是不管有没有进展、轮询次数到了就报超时——否则导出数据量一大，正常进展中也会被误判成超时。
 */
export async function pollImileExportJob(
  token: string,
  page: ImileExportJobPage,
  params: { moduleId: number; userCode: string; jobType: number; bizType: number; jobId: string },
  options?: ExportJobPollOptions,
): Promise<{ ok: true; outFilePath: string } | ImileExportJobError> {
  const intervalMs = options?.intervalMs ?? 5000
  const maxStalledAttempts = options?.maxStalledAttempts ?? 16 // 连续 80s 没有新进度才算卡住
  const maxTotalAttempts = options?.maxTotalAttempts ?? 120 // 即使一直有进展，10 分钟兜底上限
  const bound = bindExportActivity(options)

  let lastOutCount = -1
  let stalledCount = 0

  for (let attempt = 0; attempt < maxTotalAttempts; attempt += 1) {
    if (await options?.shouldAbort?.()) return { ok: false, status: POLL_ABORTED_STATUS, message: '已暂停' }

    const status = await checkImileExportJobStatus(token, page, params)
    if (!status.ok) return status
    if (status.done) return { ok: true, outFilePath: status.outFilePath }

    await options?.onProgress?.({ outCount: status.outCount, totalCount: status.totalCount, attempt })
    await emitExportStep(
      bound,
      `正在轮询（已导出 ${status.outCount}/${status.totalCount}）…`,
      status.totalCount > 0 ? status.outCount / status.totalCount : undefined,
    )

    if (status.outCount > lastOutCount) {
      lastOutCount = status.outCount
      stalledCount = 0
    } else {
      stalledCount += 1
      if (stalledCount >= maxStalledAttempts) {
        return {
          ok: false,
          status: 504,
          message: `导出任务轮询超时：已导出 ${status.outCount}/${status.totalCount}，连续 ${maxStalledAttempts} 次查询都没有新进展`,
        }
      }
    }
    await sleep(intervalMs)
  }
  return { ok: false, status: 504, message: '导出任务轮询超时，任务可能仍在处理中' }
}

/** 步骤3：用 outFilePath 当 fileKey 换真实下载地址（OSS 签名 URL，不需要再带 iMile 鉴权头）。 */
export async function fetchImileExportFileUrl(
  token: string,
  page: ImileExportJobPage,
  fileKey: string,
): Promise<{ ok: true; url: string } | ImileExportJobError> {
  const headers = makeHeaders(token, page)
  const url = `${ipepUrl(page, 'IMILE_IPEP_GET_URL_BY_FILE_KEY_URL', '/ipep/oss/get_url_by_file_key')}?fileKey=${encodeURIComponent(fileKey)}&bucketType=1`
  const result = await requestImileApi({ url, method: 'GET', headers, label: '导出文件下载地址', retryBusy: false })
  if (!result.ok) {
    return { ok: false, status: result.status, message: result.message, rawText: result.rawText }
  }
  const downloadUrl = String(readResultObject(result.json) ?? '').trim()
  if (!downloadUrl) return { ok: false, status: 502, message: '导出文件下载地址为空' }
  return { ok: true, url: downloadUrl }
}

/** 下载导出的 xlsx 并按表头文本取某一列的值（如「运单号」）。 */
export async function downloadImileExportColumn(downloadUrl: string, columnHeader: string): Promise<string[]> {
  const res = await fetch(downloadUrl)
  if (!res.ok) throw new Error(`导出文件下载失败：HTTP ${res.status}`)
  const buffer = Buffer.from(await res.arrayBuffer())

  const workbook = new ExcelJS.Workbook()
  // exceljs 的类型定义比 @types/node 的 Buffer<ArrayBufferLike> 泛型旧，运行时是同一个 Buffer 实例
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0])
  const sheet = workbook.worksheets[0]
  if (!sheet) return []

  let columnIndex = -1
  sheet.getRow(1).eachCell((cell, colNumber) => {
    if (String(cell.value ?? '').trim() === columnHeader) columnIndex = colNumber
  })
  if (columnIndex === -1) return []

  const values: string[] = []
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return
    const raw = row.getCell(columnIndex).value
    const value = raw == null ? '' : String(raw).trim()
    if (value) values.push(value)
  })
  return values
}

/** ExcelJS 用序列号直接换 epoch，单元格上的挂钟时间落在 Date 的 UTC 分量上。 */
export function formatExportCellDate(raw: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${raw.getUTCFullYear()}-${pad(raw.getUTCMonth() + 1)}-${pad(raw.getUTCDate())} ${pad(raw.getUTCHours())}:${pad(raw.getUTCMinutes())}:${pad(raw.getUTCSeconds())}`
}

function exportCellText(raw: unknown): string {
  if (raw == null) return ''
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return formatExportCellDate(raw)
  if (typeof raw === 'object') {
    const obj = raw as { text?: unknown; result?: unknown }
    if (obj.result != null) return exportCellText(obj.result)
    if (obj.text != null) return String(obj.text).trim()
  }
  return String(raw).trim()
}

/** 下载导出的 xlsx，按表头文本取多列，返回逐行记录（columnHeaderMap：表头文本 → 输出字段名）。 */
export async function downloadImileExportRows(
  downloadUrl: string,
  columnHeaderMap: Record<string, string>,
): Promise<Record<string, string>[]> {
  const res = await fetch(downloadUrl)
  if (!res.ok) throw new Error(`导出文件下载失败：HTTP ${res.status}`)
  const buffer = Buffer.from(await res.arrayBuffer())

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0])
  const sheet = workbook.worksheets[0]
  if (!sheet) return []

  const colIndexByField: Record<string, number> = {}
  sheet.getRow(1).eachCell((cell, colNumber) => {
    const field = columnHeaderMap[String(cell.value ?? '').trim()]
    if (field) colIndexByField[field] = colNumber
  })

  const rows: Record<string, string>[] = []
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return
    const record: Record<string, string> = {}
    for (const [field, colIndex] of Object.entries(colIndexByField)) {
      record[field] = exportCellText(row.getCell(colIndex).value)
    }
    rows.push(record)
  })
  return rows
}

/** 整体编排：建任务 → 轮询 → 换链接 → 下载解析为多列记录（与 fetchImileExportColumnValues 共用建任务/轮询/换链接三步）。 */
export async function fetchImileExportRows(
  token: string,
  page: ImileExportJobPage,
  job: { jobType: number; bizType: number; jobName: string; queryContent: string; moduleId: number; titles?: string },
  columnHeaderMap: Record<string, string>,
  pollOptions?: ExportJobPollOptions,
): Promise<{ ok: true; rows: Record<string, string>[] } | ImileExportJobError> {
  const token2 = normalizeImileToken(token)
  const options = bindExportActivity(pollOptions)
  await emitExportStep(options, '正在创建导出任务…')
  const created = await createImileExportJob(token2, page, job)
  if (!created.ok) return created

  const polled = await pollImileExportJob(
    token2,
    page,
    { moduleId: job.moduleId, userCode: created.userCode, jobType: job.jobType, bizType: job.bizType, jobId: created.jobId },
    options,
  )
  if (!polled.ok) return polled

  await emitExportStep(options, '正在下载导出结果…', 1)
  const fileUrl = await fetchImileExportFileUrl(token2, page, polled.outFilePath)
  if (!fileUrl.ok) return fileUrl

  try {
    const rows = await downloadImileExportRows(fileUrl.url, columnHeaderMap)
    return { ok: true, rows }
  } catch (e) {
    return { ok: false, status: 502, message: (e as Error).message || '导出文件解析失败' }
  }
}

/** 整体编排：建任务 → 轮询 → 换链接 → 下载解析，返回指定列的值。 */
export async function fetchImileExportColumnValues(
  token: string,
  page: ImileExportJobPage,
  job: { jobType: number; bizType: number; jobName: string; queryContent: string; moduleId: number },
  columnHeader: string,
  pollOptions?: ExportJobPollOptions,
): Promise<{ ok: true; values: string[] } | ImileExportJobError> {
  const token2 = normalizeImileToken(token)
  const options = bindExportActivity(pollOptions)
  await emitExportStep(options, '正在创建导出任务…')
  const created = await createImileExportJob(token2, page, job)
  if (!created.ok) return created

  const polled = await pollImileExportJob(
    token2,
    page,
    { moduleId: job.moduleId, userCode: created.userCode, jobType: job.jobType, bizType: job.bizType, jobId: created.jobId },
    options,
  )
  if (!polled.ok) return polled

  await emitExportStep(options, '正在下载导出结果…', 1)
  const fileUrl = await fetchImileExportFileUrl(token2, page, polled.outFilePath)
  if (!fileUrl.ok) return fileUrl

  try {
    const values = await downloadImileExportColumn(fileUrl.url, columnHeader)
    return { ok: true, values }
  } catch (e) {
    return { ok: false, status: 502, message: (e as Error).message || '导出文件解析失败' }
  }
}
