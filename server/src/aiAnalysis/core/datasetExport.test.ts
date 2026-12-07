import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import ExcelJS from 'exceljs'
import { registerDataset, registerMultiSheetDataset } from './datasetAnalyzer'
import { exportDatasetToFile, getExportDir, purgeOldAiExportFiles, resolveExportTicket } from './datasetExport'

let exportDir: string

before(async () => {
  exportDir = await mkdtemp(join(tmpdir(), 'ai-export-test-'))
  process.env.AI_EXPORT_DIR = exportDir
})

after(async () => {
  delete process.env.AI_EXPORT_DIR
  await rm(exportDir, { recursive: true, force: true })
})

test('getExportDir：读取 AI_EXPORT_DIR 环境变量', () => {
  assert.equal(getExportDir(), exportDir)
})

test('exportDatasetToFile：不带筛选条件导出整批，表头用字段说明里的中文短标签，内容正确、逗号/引号/换行要转义', async () => {
  const rows = [
    { waybillNo: 'A1', note: '正常' },
    { waybillNo: 'A2', note: '带,逗号' },
    { waybillNo: 'A3', note: '带"引号"' },
  ]
  const datasetId = registerDataset(rows, { waybillNo: '运单号', note: '备注' })
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '测试导出' })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.exportFile.filename, '测试导出.csv')
  assert.equal(result.exportFile.rowCount, 3)
  assert.match(result.exportFile.url, /^\/api\/ai-analysis\/exports\/[0-9a-f-]{36}$/)

  const ticket = await resolveExportTicket(result.exportFile.url.split('/').pop() as string)
  assert.ok(ticket)
  const content = await readFile(ticket!.filePath, 'utf-8')
  const lines = content.split('\r\n')
  assert.equal(lines[0], '运单号,备注')
  assert.equal(lines[1], 'A1,正常')
  assert.equal(lines[2], 'A2,"带,逗号"')
  assert.equal(lines[3], 'A3,"带""引号"""')
})

test('exportDatasetToFile：字段说明太长（超过表头长度上限）时退回原始字段名，不把长口径说明塞进表头', async () => {
  const rows = [{ scanDate: '2026-01-01' }]
  const longNote = '入站时间（到件扫描记录里的扫描时间），不是派件时间——这是一段明显超过表头长度上限的长口径说明'
  const datasetId = registerDataset(rows, { scanDate: longNote })
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '测试导出' })
  assert.equal(result.ok, true)
  if (!result.ok) return
  const ticket = await resolveExportTicket(result.exportFile.url.split('/').pop() as string)
  const content = await readFile(ticket!.filePath, 'utf-8')
  assert.equal(content.split('\r\n')[0], 'scanDate')
})

test('exportDatasetToFile：按 filterField/filterValue 等值筛选，只导出匹配的行', async () => {
  const rows = [
    { waybillNo: 'A1', metricVerdict: 'Y' },
    { waybillNo: 'A2', metricVerdict: 'N' },
    { waybillNo: 'A3', metricVerdict: 'N' },
  ]
  const datasetId = registerDataset(rows, { waybillNo: '运单号', metricVerdict: '判定' })
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '不达标', filterField: 'metricVerdict', filterValue: 'N' })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.exportFile.rowCount, 2)
})

test('exportDatasetToFile：筛选后没有匹配记录，明确报错，不生成空文件', async () => {
  const rows = [{ waybillNo: 'A1', metricVerdict: 'Y' }]
  const datasetId = registerDataset(rows, { waybillNo: '运单号', metricVerdict: '判定' })
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '不达标', filterField: 'metricVerdict', filterValue: 'N' })
  assert.equal(result.ok, false)
  assert.ok(!result.ok && result.error.includes('没有匹配'))
})

test('exportDatasetToFile：数据集不存在/过期，返回明确错误', async () => {
  const result = await exportDatasetToFile({ datasets: [{ datasetId: 'not-a-real-id' }], regionCode: 'NSW', label: '导出' })
  assert.equal(result.ok, false)
})

test('exportDatasetToFile：数据集是按 sheets 契约登记的多表结果，导出成带对应多个 sheet 的 xlsx，每张表各自的表头用各自的字段说明', async () => {
  const datasetId = registerMultiSheetDataset([
    { name: 'AUS| 店铺关门', rows: [{ waybillNo: 'A1' }, { waybillNo: 'A2' }], fieldDescriptions: { waybillNo: '运单号' } },
    { name: '没有联系上', rows: [{ waybillNo: 'B1' }], fieldDescriptions: { waybillNo: '运单号' } },
  ])
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '按问题件原因分sheet' })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.exportFile.filename, '按问题件原因分sheet.xlsx')
  assert.equal(result.exportFile.rowCount, 3)

  const ticket = await resolveExportTicket(result.exportFile.url.split('/').pop() as string)
  assert.ok(ticket)
  assert.equal(ticket!.contentType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(ticket!.filePath)
  assert.deepEqual(workbook.worksheets.map((s) => s.name), ['AUS| 店铺关门', '没有联系上'])
  assert.equal(workbook.worksheets[0].getCell('A1').value, '运单号')
  assert.equal(workbook.worksheets[0].getCell('A2').value, 'A1')
  assert.equal(workbook.worksheets[0].getCell('A3').value, 'A2')
  assert.equal(workbook.worksheets[1].rowCount, 2)
})

test('exportDatasetToFile：多表结果按 filterField/filterValue 逐表筛选，筛空的表直接不生成对应 sheet', async () => {
  const datasetId = registerMultiSheetDataset([
    { name: '组A', rows: [{ waybillNo: 'A1', metricVerdict: 'Y' }, { waybillNo: 'A2', metricVerdict: 'N' }], fieldDescriptions: {} },
    { name: '组B', rows: [{ waybillNo: 'B1', metricVerdict: 'Y' }], fieldDescriptions: {} },
  ])
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '未达标', filterField: 'metricVerdict', filterValue: 'N' })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.exportFile.rowCount, 1)
  const ticket = await resolveExportTicket(result.exportFile.url.split('/').pop() as string)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(ticket!.filePath)
  assert.deepEqual(workbook.worksheets.map((s) => s.name), ['组A'])
})

test('exportDatasetToFile：多表结果筛选后所有表都空，明确报错，不生成空文件', async () => {
  const datasetId = registerMultiSheetDataset([{ name: '组A', rows: [{ waybillNo: 'A1', metricVerdict: 'Y' }], fieldDescriptions: {} }])
  const result = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '未达标', filterField: 'metricVerdict', filterValue: 'N' })
  assert.equal(result.ok, false)
  assert.ok(!result.ok && result.error.includes('没有匹配'))
})

test('resolveExportTicket：不认识的 exportId（含路径穿越字符）直接返回 undefined，不去碰文件系统', async () => {
  assert.equal(await resolveExportTicket('../../etc/passwd'), undefined)
  assert.equal(await resolveExportTicket('not-a-uuid'), undefined)
})

test('purgeOldAiExportFiles：按文件 mtime 清理超过阈值的文件，新文件不动', async () => {
  const rows = [{ waybillNo: 'A1' }]
  const datasetId = registerDataset(rows, { waybillNo: '运单号' })
  const fresh = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '新文件' })
  const stale = await exportDatasetToFile({ datasets: [{ datasetId }], regionCode: 'NSW', label: '旧文件' })
  assert.ok(fresh.ok && stale.ok)
  if (!fresh.ok || !stale.ok) return

  const staleExportId = stale.exportFile.url.split('/').pop() as string
  const staleTicket = await resolveExportTicket(staleExportId)
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000) // 2 小时前，超过 1 小时阈值
  await utimes(staleTicket!.filePath, oldTime, oldTime)

  const purged = await purgeOldAiExportFiles()
  assert.equal(purged, 1)

  const freshExportId = fresh.exportFile.url.split('/').pop() as string
  const freshTicket = await resolveExportTicket(freshExportId)
  await assert.doesNotReject(() => readFile(freshTicket!.filePath))
  await assert.rejects(() => readFile(staleTicket!.filePath))
})

test('exportDatasetToFile：多份数据集合成一个 xlsx，每份各占一个 sheet；多表数据集每张表自带名字、不被 sheetName 覆盖', async () => {
  const summary = registerDataset([{ vendor: 'V1', score: '91' }, { vendor: 'V2', score: '80' }], { vendor: '供应商', score: '综合得分' })
  const detail = registerDataset([{ waybillNo: 'A1', verdict: 'N' }], { waybillNo: '运单号', verdict: '判定' })
  const multi = registerMultiSheetDataset([
    { name: '问题件原因A', rows: [{ waybillNo: 'P1' }], fieldDescriptions: { waybillNo: '运单号' } },
    { name: '问题件原因B', rows: [{ waybillNo: 'P2' }], fieldDescriptions: { waybillNo: '运单号' } },
  ])
  const result = await exportDatasetToFile({
    datasets: [{ datasetId: summary, sheetName: '综合评分' }, { datasetId: detail }, { datasetId: multi, sheetName: '会被忽略' }],
    regionCode: 'NSW',
    label: '墨尔本供应商分析',
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.exportFile.filename, '墨尔本供应商分析.xlsx')
  assert.equal(result.exportFile.rowCount, 5, '2 + 1 + 1 + 1：每份数据集都要在文件里，不能只导出最后一份')

  const ticket = await resolveExportTicket(result.exportFile.url.split('/').pop() as string)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(ticket!.filePath)
  assert.deepEqual(
    workbook.worksheets.map((sheet) => sheet.name),
    ['综合评分', '数据2', '问题件原因A', '问题件原因B'],
    '没给 sheetName 的用"数据N"兜底，多表数据集用自己每张表的名字',
  )
  const header = workbook.getWorksheet('综合评分')!.getRow(1)
  assert.deepEqual([header.getCell(1).value, header.getCell(2).value], ['供应商', '综合得分'], '表头仍用各自的字段说明')
})

test('exportDatasetToFile：多份里有一份已过期 → 整体报错并点名，不能悄悄少导一份还说成功', async () => {
  const alive = registerDataset([{ a: '1' }], {})
  const result = await exportDatasetToFile({ datasets: [{ datasetId: alive }, { datasetId: 'ghost-1' }], regionCode: 'NSW', label: 'x' })
  assert.equal(result.ok, false)
  assert.ok(!result.ok && result.error.includes('ghost-1'))
  const empty = await exportDatasetToFile({ datasets: [], regionCode: 'NSW', label: 'x' })
  assert.equal(empty.ok, false)
})
