import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWithinDatasetLimit, DatasetTooLargeError, MAX_DATASET_ROWS } from './datasetLimits'

test('行数不超限：不抛错', () => {
  assert.doesNotThrow(() => assertWithinDatasetLimit(MAX_DATASET_ROWS))
})

test('行数超限：抛 DatasetTooLargeError，带实际行数和上限', () => {
  assert.throws(
    () => assertWithinDatasetLimit(MAX_DATASET_ROWS + 1),
    (err: unknown) => {
      assert.ok(err instanceof DatasetTooLargeError)
      assert.equal(err.rowCount, MAX_DATASET_ROWS + 1)
      assert.equal(err.limit, MAX_DATASET_ROWS)
      return true
    },
  )
})

test('可以传自定义上限，不写死全局常量', () => {
  assert.throws(() => assertWithinDatasetLimit(11, 10), DatasetTooLargeError)
  assert.doesNotThrow(() => assertWithinDatasetLimit(10, 10))
})
