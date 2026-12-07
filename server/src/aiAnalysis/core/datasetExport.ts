/**
 * 把一个已登记的数据集导出成文件，给用户下载——跟 compute()/codegen 的分工原则一样：
 * 模型只决定"导出哪个数据集、按什么条件筛"（结构化参数，不现场写代码），文件字节由这里的
 * 确定性代码生成，模型从没见过也不需要见过全量内容。
 *
 * 落盘位置复用 containerManagement/imageStorage.ts 已有的"本地磁盘 + 随机文件名"约定：生产是
 * 多核 cluster，但那是同一台机器上的多个进程，本地磁盘天然共享，不存在"写的那个 worker 和
 * 读的那个 worker 看不到彼此"的问题——这也是选本地磁盘而不是把整批行塞进 Redis 的原因
 * （Redis 那边 datasetAnalyzer.ts 的注释已经说明：大数据量 JSON 化会堵事件循环、挤爆内存）。
 *
 * 下载链接是一张"小票"（exportId → 文件路径 + regionCode），只有这张小票进 Redis，不是数据本身——
 * 体积跟导出的行数无关，不受"大数据集不镜像到 Redis"那条限制。
 *
 * 小票的主存储是进程内 Map，Redis 只是镜像一份给跨 worker 用——跟 datasetAnalyzer.ts 的
 * datasets/sharedDatasets 是同一个分层：本地没起 Redis（本地开发默认不需要）时，同一进程内
 * 生成的导出链接必须还能下载，不能整个功能硬依赖 Redis 能连上。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import ExcelJS from 'exceljs'
import type { AiExportFile } from '../../../../shared/aiAnalysis/exportFile'
import { getDatasetFieldDescriptions, getDatasetRows, getDatasetSheets, type DatasetSheet } from './datasetAnalyzer'
import { createShortTermCache } from './shortTermCache'

const EXPORT_TTL_MS = 60 * 60 * 1000 // 1 小时——比对话里数据集本身的 10 分钟 TTL 长，给用户留出点下载的时间
/** exportId 本身的格式校验，跟实际落盘的文件名后缀（.csv 还是 .xlsx）无关——见 resolveExportTicket */
const EXPORT_ID_PATTERN = /^[0-9a-f-]{36}$/
/** 目录清理用：两种落盘后缀都要扫到，见 purgeOldAiExportFiles */
const FILE_NAME_PATTERN = /^[0-9a-f-]{36}\.(csv|xlsx)$/
const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8'
const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export function getExportDir(): string {
  const configured = String(process.env.AI_EXPORT_DIR ?? '').trim()
  return configured ? resolve(configured) : resolve(process.cwd(), 'upload-storage/ai-exports')
}

type ExportTicket = { filePath: string; regionCode: string; filename: string; contentType: string }
const ticketsInProcess = new Map<string, ExportTicket & { cachedAt: number }>()
const ticketsShared = createShortTermCache<ExportTicket>({ namespace: 'aiExport', ttlMs: EXPORT_TTL_MS })

function pruneExpiredTickets(now: number): void {
  for (const [id, ticket] of ticketsInProcess) {
    if (now - ticket.cachedAt > EXPORT_TTL_MS) ticketsInProcess.delete(id)
  }
}

async function setTicket(exportId: string, ticket: ExportTicket): Promise<void> {
  const now = Date.now()
  pruneExpiredTickets(now) // 导出不像数据集那样高频，顺手在写入时清一遍过期的就够，不用单开定时器
  ticketsInProcess.set(exportId, { ...ticket, cachedAt: now })
  await ticketsShared.set(exportId, ticket) // 跨 worker 用的镜像，连不上 Redis 时内部已经降级为静默跳过
}

async function getTicket(exportId: string): Promise<ExportTicket | undefined> {
  const local = ticketsInProcess.get(exportId)
  if (local && Date.now() - local.cachedAt <= EXPORT_TTL_MS) return local
  return ticketsShared.get(exportId) // 本进程没有（过期/是别的 worker 生成的），退一步查 Redis 镜像
}

/**
 * ponytail: 整批行先拼成一个字符串再一次性写盘，没有做流式/分块写入——数据集本身有 500,000 行的
 * 硬上限（见 datasetLimits.ts），按常见运单字段宽度估算最坏情况在几百 MB 量级，单次导出操作尚可
 * 接受。真遇到内存压力明显时，升级路径是换成 fs.createWriteStream 配合 drain 事件逐行写。
 */
/** 表头尽量用字段说明里的中文短标签，而不是原始字段名（codegen 现场起的字段名、或者上游接口的英文字段名，
 * 用户看不懂）——但字段说明本来是给模型看的，有些字段挂的是几百字的长口径说明（见 centerWaybillQueryTool.ts
 * 的 FIELD_NOTES），塞进表头反而更难读，所以只在说明足够短时才当表头用，否则退回字段名本身。 */
const MAX_HEADER_LABEL_LENGTH = 20

function buildHeaderLabel(column: string, fieldDescriptions: Record<string, string>): string {
  const label = fieldDescriptions[column]
  return label && label.length <= MAX_HEADER_LABEL_LENGTH ? label : column
}

function toCsv(rows: Array<Record<string, string>>, fieldDescriptions: Record<string, string>): string {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  const escapeField = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)
  const lines = [columns.map((col) => escapeField(buildHeaderLabel(col, fieldDescriptions))).join(',')]
  for (const row of rows) lines.push(columns.map((col) => escapeField(row[col] ?? '')).join(','))
  return lines.join('\r\n')
}

/** sheet 名不允许的字符（\/*?:[]）及长度上限（Excel 硬限 31 字符），重名加序号后缀区分 */
function sanitizeSheetName(name: string, usedNames: Set<string>): string {
  const base = name.replace(/[\\/*?:[\]]/g, '_').trim().slice(0, 31) || '未命名'
  let candidate = base
  let suffix = 2
  while (usedNames.has(candidate)) {
    const suffixText = `_${suffix}`
    candidate = `${base.slice(0, 31 - suffixText.length)}${suffixText}`
    suffix += 1
  }
  usedNames.add(candidate)
  return candidate
}

function buildWorkbook(sheets: DatasetSheet[]): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook()
  const usedNames = new Set<string>()
  for (const sheet of sheets) {
    const worksheet = workbook.addWorksheet(sanitizeSheetName(sheet.name, usedNames))
    const columns = [...new Set(sheet.rows.flatMap((row) => Object.keys(row)))]
    const headerRow = worksheet.addRow(columns.map((col) => buildHeaderLabel(col, sheet.fieldDescriptions)))
    headerRow.eachCell((cell) => {
      cell.font = { bold: true }
    })
    for (const row of sheet.rows) worksheet.addRow(columns.map((col) => row[col] ?? ''))
  }
  return workbook
}

export type ExportDatasetParams = {
  /**
   * 要导出的一份或多份数据集。多份时合成一个 xlsx、每份各占一个 sheet——"把分析数据导出给我"指的往往是
   * 一次回答背后的好几张结果表（汇总 + 各指标明细），不是其中某一张；只给一个 datasetId 的接口会逼着模型
   * 在好几张里挑一张、其余悄悄丢掉。sheetName 是这份数据在文件里的表名（模型最清楚每份是什么）；
   * 数据集本身已经是多表结果时，它每张表用自己的名字，sheetName 不生效。
   */
  datasets: ReadonlyArray<{ datasetId: string; sheetName?: string }>
  regionCode: string
  /** 导出文件名前缀（用来提示用户这是哪批数据），实际落盘文件名是随机 UUID，这个只用来拼最终下载文件名 */
  label: string
  /** 简单等值筛选——按 metricVerdict/courierVendor 之类的字段筛一部分再导出。不传就是导出整批 */
  filterField?: string
  filterValue?: string
}

export type ExportDatasetResult = { ok: true; exportFile: AiExportFile } | { ok: false; error: string }

function applyFilter(rows: Record<string, string>[], params: ExportDatasetParams): Record<string, string>[] {
  return params.filterField && params.filterValue !== undefined ? rows.filter((row) => row[params.filterField as string] === params.filterValue) : rows
}

/**
 * 要导出的是多份数据集、或者数据集是模型按 sheets 契约（见 codeGenReducer.ts 规则 10）登记出来的多表结果时
 * 走这条路：每张表各自按 filterField/filterValue 筛一遍（跟单表路径同一套筛选语义），渲染成一个 xlsx，
 * 一张表一个 sheet——分成几张表、每张叫什么名字，都是模型自己决定的，这里只管
 * "收到几张表就渲染几个 sheet"这一个纯结构性步骤，不关心表是按什么业务维度拆出来的。
 */
async function exportSheetsToFile(params: ExportDatasetParams, sheets: DatasetSheet[]): Promise<ExportDatasetResult> {
  const filtered = sheets.map((sheet) => ({ ...sheet, rows: applyFilter(sheet.rows, params) })).filter((sheet) => sheet.rows.length > 0)
  const totalRows = filtered.reduce((sum, sheet) => sum + sheet.rows.length, 0)
  if (totalRows === 0) {
    return { ok: false, error: params.filterField ? `按 ${params.filterField}=${params.filterValue} 筛选后没有匹配的记录，没有可导出的数据` : '这批数据集是空的，没有可导出的数据' }
  }

  const exportId = randomUUID()
  const dir = getExportDir()
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, `${exportId}.xlsx`)
  await writeFile(filePath, Buffer.from(await buildWorkbook(filtered).xlsx.writeBuffer()))

  const filename = `${params.label}.xlsx`
  await setTicket(exportId, { filePath, regionCode: params.regionCode, filename, contentType: XLSX_CONTENT_TYPE })

  return { ok: true, exportFile: { filename, url: `/api/ai-analysis/exports/${exportId}`, rowCount: totalRows } }
}

export async function exportDatasetToFile(params: ExportDatasetParams): Promise<ExportDatasetResult> {
  if (!params.datasets.length) return { ok: false, error: '至少要传一个要导出的数据集' }
  const sources = params.datasets.map(({ datasetId, sheetName }) => ({
    datasetId,
    sheetName,
    rows: getDatasetRows(datasetId),
    sheets: getDatasetSheets(datasetId),
  }))
  // 全有或全无：好几份里有一份过期就整体报错，不能悄悄少导一份还说"导出成功了"（规则 12）
  const missing = sources.filter((source) => !source.rows).map((source) => source.datasetId)
  if (missing.length) return { ok: false, error: `数据集已过期或不存在（${missing.join('、')}），请先重新调用对应的数据源获取数据` }

  // 单张普通表保持原来的 CSV；多份数据集或多表数据集才需要 xlsx 的 sheet 结构
  const [only] = sources
  if (sources.length > 1 || only.sheets) {
    const sheets = sources.flatMap((source, index): DatasetSheet[] =>
      source.sheets ?? [
        {
          name: source.sheetName?.trim() || `数据${index + 1}`,
          rows: source.rows ?? [],
          fieldDescriptions: getDatasetFieldDescriptions(source.datasetId) ?? {},
        },
      ],
    )
    return exportSheetsToFile(params, sheets)
  }

  const filtered = applyFilter(only.rows ?? [], params)
  if (filtered.length === 0) {
    return { ok: false, error: params.filterField ? `按 ${params.filterField}=${params.filterValue} 筛选后没有匹配的记录，没有可导出的数据` : '这批数据集是空的，没有可导出的数据' }
  }

  const exportId = randomUUID()
  const dir = getExportDir()
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, `${exportId}.csv`)
  const fieldDescriptions = getDatasetFieldDescriptions(only.datasetId) ?? {}
  await writeFile(filePath, toCsv(filtered, fieldDescriptions), 'utf-8')

  const filename = `${params.label}.csv`
  await setTicket(exportId, { filePath, regionCode: params.regionCode, filename, contentType: CSV_CONTENT_TYPE })

  return { ok: true, exportFile: { filename, url: `/api/ai-analysis/exports/${exportId}`, rowCount: filtered.length } }
}

/** 下载路由用：校验小票存在、校验请求者的 regionCode 是否跟当初生成这份导出的一致 */
export async function resolveExportTicket(exportId: string): Promise<ExportTicket | undefined> {
  if (!EXPORT_ID_PATTERN.test(exportId)) return undefined // 格式白名单校验，杜绝路径穿越；真实后缀以小票记的 filePath 为准
  return getTicket(exportId)
}

/** 定时清理用（见 jobs/scheduler.ts）：小票在 Redis 里会按 TTL 自然过期，但过期不会联动删文件，
 * 磁盘这边按文件 mtime 独立清一遍，兜底即使小票记录丢了文件也不会一直堆在磁盘上 */
export async function purgeOldAiExportFiles(maxAgeMs = EXPORT_TTL_MS): Promise<number> {
  const dir = getExportDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return 0 // 目录还没建过（从没导出过任何文件），当成"没有要清理的"
  }
  const now = Date.now()
  let purged = 0
  for (const name of names) {
    if (!FILE_NAME_PATTERN.test(name)) continue
    const filePath = join(dir, name)
    const info = await stat(filePath).catch(() => undefined)
    if (info && now - info.mtimeMs > maxAgeMs) {
      await unlink(filePath).catch(() => undefined)
      purged += 1
    }
  }
  return purged
}
