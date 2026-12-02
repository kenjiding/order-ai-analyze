import assert from 'node:assert/strict'
import test from 'node:test'
import { formatExportCellDate } from './ipepExportJob'

test('Excel 日期按 UTC 分量格式化，避免澳洲时区把晚上的扫描挪到第二天', () => {
  const raw = new Date(Date.UTC(2026, 11, 1, 20, 30, 4))
  assert.equal(formatExportCellDate(raw), '2026-12-01 20:30:04')
})
