import type { Express, Response } from 'express'

/**
 * Cloudflare 会把源站的 502 / 504 响应体换成它自己的错误页，前端拿不到真正的错误原因
 * （业务上这两个码多是「iMile 等上游调用失败」）。出口处统一改成 500，响应体原样透传。
 */
export function keepErrorBodyThroughCloudflare(app: Express): void {
  const status = app.response.status
  app.response.status = function (this: Response, code: number) {
    return status.call(this, code === 502 || code === 504 ? 500 : code)
  }
}
