import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchPendingDeliveryInventory } from './regionClearancePush'

test('仓内库存单页超时原地重试，连续超时 3 次才失败', async (t) => {
  const timeout = () => Promise.reject(new DOMException('timeout', 'TimeoutError'))
  const page = () =>
    Promise.resolve(Response.json({ resultObject: { results: [{ waybillNo: 'W1' }], pagination: { totalResult: 1 } } }))
  const fetchMock = t.mock.method(globalThis, 'fetch', page)

  // 调用序：0=探测页，1、2=数据页超时，3=数据页成功
  fetchMock.mock.mockImplementationOnce(timeout, 1)
  fetchMock.mock.mockImplementationOnce(timeout, 2)
  const ok = await fetchPendingDeliveryInventory({ token: 't', regionCode: 'R1' })
  assert.equal(ok.ok, true)
  assert.equal(fetchMock.mock.callCount(), 4)

  fetchMock.mock.mockImplementation(timeout)
  const failed = await fetchPendingDeliveryInventory({ token: 't', regionCode: 'R1' })
  assert.equal(failed.ok, false)
  assert.equal(fetchMock.mock.callCount(), 7)
})
