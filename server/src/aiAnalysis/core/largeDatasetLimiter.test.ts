import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acquireLargeDatasetSlot,
  isLargeDatasetCapability,
  releaseLargeDatasetSlot,
} from './largeDatasetLimiter'

test('isLargeDatasetCapability：命中名单内的四个取数能力，supplierConfig 不在名单内', () => {
  assert.equal(isLargeDatasetCapability('centerWaybillQuery'), true)
  assert.equal(isLargeDatasetCapability('longTailOrders'), true)
  assert.equal(isLargeDatasetCapability('stagnantWaybill'), true)
  assert.equal(isLargeDatasetCapability('stationQuery'), true)
  assert.equal(isLargeDatasetCapability('supplierConfig'), false)
  // dispatch24h 能力已退役（业务口径不再枚举成能力），名单里也跟着去掉了
  assert.equal(isLargeDatasetCapability('dispatch24h'), false)
})

test('并发上限：超过上限的 acquire 会排队，直到有名额释放才resolve', async () => {
  const previous = process.env.LARGE_DATASET_CONCURRENCY
  process.env.LARGE_DATASET_CONCURRENCY = '2'
  try {
    await acquireLargeDatasetSlot()
    await acquireLargeDatasetSlot()

    let thirdResolved = false
    const third = acquireLargeDatasetSlot().then(() => {
      thirdResolved = true
    })

    // 让事件循环跑一轮微任务，确认第三个确实还卡着，不是意外立刻 resolve
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(thirdResolved, false)

    releaseLargeDatasetSlot()
    await third
    assert.equal(thirdResolved, true)

    releaseLargeDatasetSlot()
  } finally {
    if (previous === undefined) delete process.env.LARGE_DATASET_CONCURRENCY
    else process.env.LARGE_DATASET_CONCURRENCY = previous
  }
})
