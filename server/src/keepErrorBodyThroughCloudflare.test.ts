import assert from 'node:assert/strict'
import test from 'node:test'
import express, { Router } from 'express'
import { keepErrorBodyThroughCloudflare } from './keepErrorBodyThroughCloudflare'

test('子路由返回的 502 / 504 改成 500，响应体和其他状态码不变', async () => {
  const app = express()
  keepErrorBodyThroughCloudflare(app)
  const router = Router()
  router.get('/:code', (req, res) => {
    res.status(Number(req.params.code)).json({ error: '上游失败' })
  })
  app.use('/api', router)
  const server = app.listen(0)
  try {
    const { port } = server.address() as { port: number }
    for (const [code, expected] of [[502, 500], [504, 500], [503, 503], [400, 400]]) {
      const res = await fetch(`http://127.0.0.1:${port}/api/${code}`)
      assert.equal(res.status, expected)
      assert.deepEqual(await res.json(), { error: '上游失败' })
    }
  } finally {
    server.close()
  }
})
