import assert from 'node:assert/strict'
import { mkdtemp, readdir, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getDatasetCacheDir, purgeOldDatasetCacheFiles, readDatasetFromDisk, writeDatasetToDisk } from './datasetDiskStore'
import { getDatasetProvenance, getDatasetRows, getDatasetSheets, hydrateDatasets } from './datasetAnalyzer'

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'

test.before(async () => {
  process.env.AI_DATASET_CACHE_DIR = await mkdtemp(join(tmpdir(), 'ai-datasets-'))
})

test('写盘再读盘：行（含中文/换行/引号/空串）、元信息原样还原，且超过一个写入分块', async () => {
  const rows = Array.from({ length: 4_500 }, (_, i) => ({ waybillNo: `W${i}`, note: i % 3 === 0 ? '' : `含"引号"\n换行-${i}`, k: '中文' }))
  const meta = { fieldDescriptions: { waybillNo: '运单号' }, provenance: { producedBy: 'cap' } }
  await writeDatasetToDisk(ID_A, { rows, meta })
  const back = await readDatasetFromDisk(ID_A)
  assert.deepEqual(back?.rows, rows)
  assert.deepEqual(back?.meta, meta)
})

test('readDatasetFromDisk：不存在或 id 格式非法（路径穿越）都返回 undefined，不碰文件系统外的路径', async () => {
  assert.equal(await readDatasetFromDisk(ID_B), undefined)
  assert.equal(await readDatasetFromDisk('../../etc/passwd'), undefined)
  await assert.rejects(() => writeDatasetToDisk('../x', { rows: [], meta: { fieldDescriptions: {} } }))
})

test('hydrateDatasets：堆里没有、Redis 没有、盘上有 → 补水回来；分表按边界从 rows 切回，行对象与 rows 共享', async () => {
  await writeDatasetToDisk(ID_B, {
    rows: [{ a: '1' }, { a: '2' }, { a: '3' }],
    meta: {
      fieldDescriptions: { a: 'A' },
      sheets: [
        { name: 'S1', fieldDescriptions: { a: 'A' }, rowCount: 2 },
        { name: 'S2', fieldDescriptions: { a: 'A2' }, rowCount: 1 },
      ],
      provenance: { producedBy: 'centerWaybillQuery' },
    },
  })
  assert.equal(getDatasetRows(ID_B), undefined)
  await hydrateDatasets([ID_B])
  const rows = getDatasetRows(ID_B)
  assert.deepEqual(rows, [{ a: '1' }, { a: '2' }, { a: '3' }])
  const sheets = getDatasetSheets(ID_B)
  assert.deepEqual(sheets?.map((s) => [s.name, s.rows.length, s.fieldDescriptions.a]), [['S1', 2, 'A'], ['S2', 1, 'A2']])
  assert.equal(sheets?.[1].rows[0], rows?.[2]) // 同一个对象，不是各存一份
  assert.equal(getDatasetProvenance(ID_B)?.producedBy, 'centerWaybillQuery')
})

test('readDatasetFromDisk：文件中间有损坏行时返回 undefined、不抛错、不泄漏句柄', async () => {
  const id = '99999999-9999-4999-8999-999999999999'
  const { createGzip } = await import('node:zlib')
  const { createWriteStream } = await import('node:fs')
  const { pipeline } = await import('node:stream/promises')
  const { Readable } = await import('node:stream')
  await pipeline(Readable.from(['{"fieldDescriptions":{}}\n', '{"a":"1"}\n', '{坏掉的行\n']), createGzip(), createWriteStream(join(getDatasetCacheDir(), `${id}.ndjson.gz`)))
  assert.equal(await readDatasetFromDisk(id), undefined)
})

test('期限：滑动 2 小时没人读过期；读取只续滑动期限、不推迟 4 小时绝对期限；读取侧自己判断，不依赖定时清理', async () => {
  const dir = getDatasetCacheDir()
  const H = 60 * 60 * 1000
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * H)
  const idle = '44444444-4444-4444-8444-444444444444' // 落盘 3h 前，最近读取 3h 前 → 滑动过期
  const old = '55555555-5555-4555-8555-555555555555' // 落盘 5h 前，刚读过 → 绝对过期
  const ok = '66666666-6666-4666-8666-666666666666' // 落盘 3h 前，刚读过 → 有效
  for (const id of [idle, old, ok]) await writeDatasetToDisk(id, { rows: [{ a: '1' }], meta: { fieldDescriptions: {} } })
  await utimes(join(dir, `${idle}.ndjson.gz`), at(3), at(3))
  await utimes(join(dir, `${old}.ndjson.gz`), new Date(), at(5))
  await utimes(join(dir, `${ok}.ndjson.gz`), new Date(), at(3))

  assert.equal(await purgeOldDatasetCacheFiles(), 2) // idle、old 被回收
  assert.equal(await readDatasetFromDisk(idle), undefined)
  assert.equal(await readDatasetFromDisk(old), undefined)
  assert.ok(await readDatasetFromDisk(ok))
})

test('读取侧强制期限：文件还在盘上（定时清理没跑）但已满绝对期限，读取返回 undefined 并顺手删掉', async () => {
  const id = '77777777-7777-4777-8777-777777777777'
  await writeDatasetToDisk(id, { rows: [{ a: '1' }], meta: { fieldDescriptions: {} } })
  const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000)
  await utimes(join(getDatasetCacheDir(), `${id}.ndjson.gz`), new Date(), fiveHoursAgo)
  assert.equal(await readDatasetFromDisk(id), undefined)
  assert.ok(!(await readdir(getDatasetCacheDir())).includes(`${id}.ndjson.gz`))
})

test('读取只续滑动期限：读完 mtime（落盘时间）不变', async () => {
  const id = '88888888-8888-4888-8888-888888888888'
  await writeDatasetToDisk(id, { rows: [{ a: '1' }], meta: { fieldDescriptions: {} } })
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000)
  const path = join(getDatasetCacheDir(), `${id}.ndjson.gz`)
  await utimes(path, new Date(), threeHoursAgo)
  await readDatasetFromDisk(id)
  const info = await stat(path)
  assert.equal(Math.round(info.mtimeMs / 1000), Math.round(threeHoursAgo.getTime() / 1000))
  assert.ok(Date.now() - info.atimeMs < 60_000)
})
