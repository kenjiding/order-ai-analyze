/** dc.imile.com 站点列表（ocType=DC），下单量监控配置页的站点来源。 */
import { requestImileApi } from '../imile/client'
import { IMILE_DC_SCAN_QUERY_PORTAL, buildImilePortalHeaders } from '../imile/portal'
import { envFirstOr, normalizeImileToken, resolveImileCountry, runWithImileCountry } from '../imile/shared'

const STATION_URL = 'https://dc.imile.com/lm/express/base/v1/search/auth/permission/station'

export async function fetchDcStations(
  token: string,
  countryRaw?: string,
): Promise<{ ok: true; data: unknown[] } | { ok: false; message: string }> {
  const country = resolveImileCountry(countryRaw)
  return runWithImileCountry(country, async () => {
    const url = `${envFirstOr(['IMILE_ORDER_VOLUME_STATION_URL'], STATION_URL)}?status=ACTIVE&countries=${encodeURIComponent(country)}&ocType=DC`
    const headers = buildImilePortalHeaders({
      token: normalizeImileToken(token),
      envPrefix: 'IMILE_ORDER_VOLUME_STATION',
      defaults: IMILE_DC_SCAN_QUERY_PORTAL,
      sharedEnvPrefixes: ['IMILE_TRACK'],
    })
    const result = await requestImileApi({ url, method: 'GET', headers, label: 'DC站点列表' })
    if (!result.ok) return { ok: false as const, message: result.message }
    const json = result.json as Record<string, unknown>
    return { ok: true as const, data: Array.isArray(json?.resultObject) ? (json.resultObject as unknown[]) : [] }
  })
}
