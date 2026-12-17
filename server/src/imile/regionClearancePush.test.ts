import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import http from 'node:http'
import { imileRequestJson } from './shared'
import { fetchDeliveredByRegion, fetchPendingDeliveryInventory } from './regionClearancePush'

test('仓内库存走导出：带 ocCode 列定义；iMile 没返回该列时报错', async (t) => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('s')
  sheet.addRows([
    ['运单号', '首次入站时间', '商家编码', '库存网点编码'],
    ['W1', '2026-12-01 14:03:41', 'C1', 'S1'],
  ])
  let xlsx = await workbook.xlsx.writeBuffer()
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('add_export')) {
      bodies.push(String(init?.body))
      return Response.json({ resultObject: { jobId: 'J1', userId: 'U1' } })
    }
    if (url.includes('get_list')) return Response.json({ resultObject: [{ jobId: 'J1', outFilePath: 'f.xlsx' }] })
    if (url.includes('get_url_by_file_key')) return Response.json({ resultObject: 'https://oss.test/f.xlsx' })
    return new Response(xlsx as ArrayBuffer)
  })

  const ok = await fetchPendingDeliveryInventory({ token: 't', regionCode: 'R1' })
  assert.deepEqual(ok, {
    ok: true,
    data: [{ waybillNo: 'W1', inboundDate: '2026-12-01 14:03:41', clientCode: 'C1', ocCode: 'S1' }],
  })
  const form = new URLSearchParams(bodies[0])
  assert.equal(form.get('bizType'), '292008')
  assert.match(form.get('titles')!, /title="ocCode"/)

  sheet.spliceColumns(4, 1)
  xlsx = await workbook.xlsx.writeBuffer()
  const failed = await fetchPendingDeliveryInventory({ token: 't', regionCode: 'R1' })
  assert.equal(failed.ok, false)
})

test('签收扫描走 oc 导出任务：建任务 → 轮询 → 下载，按表头取列', async (t) => {
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('s').addRows([
    ['运单号', '站点编码', '司机编码', '商家编码'],
    ['W1', 'S1', 'D1', 'C1'],
  ])
  const xlsx = await workbook.xlsx.writeBuffer()
  const calls: { url: string; body: string }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, body: String(init?.body ?? '') })
    if (url.includes('add_export')) return Response.json({ resultObject: { jobId: 'J1', userId: 'U1' } })
    if (url.includes('get_list')) return Response.json({ resultObject: [{ jobId: 'J1', outFilePath: 'f.xlsx' }] })
    if (url.includes('get_url_by_file_key')) return Response.json({ resultObject: 'https://oss.test/f.xlsx' })
    return new Response(xlsx as ArrayBuffer)
  })

  const res = await fetchDeliveredByRegion({ token: 't', regionCode: 'R1', startTime: 'a', endTime: 'b' })
  assert.deepEqual(res, { ok: true, data: [{ waybillNo: 'W1', hubCode: 'S1', driverCode: 'D1', clientCode: 'C1' }] })
  assert.ok(calls[0].url.startsWith('https://oc.imile.com/ipep/job/add_export'))
  const form = new URLSearchParams(calls[0].body)
  assert.equal(form.get('bizType'), '9999')
  assert.match(form.get('titles')!, /title="clientCode"/)
  assert.equal(JSON.parse(form.get('queryContent')!).regionCodes, 'R1')
})

test('读响应体中途超时返回网络错误，不抛异常', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200)
    res.write('{"a":')
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const res = await imileRequestJson({ url, method: 'GET', headers: {}, timeoutMs: 200 })
    assert.deepEqual(res, { readOk: false, status: 502, text: '请求超时', networkError: true })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
