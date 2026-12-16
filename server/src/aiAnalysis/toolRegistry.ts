import { centerWaybillQueryCapability } from './centerWaybillQueryTool'
import { inboundScanQueryCapability } from './inboundScanQueryTool'
import { longTailCapability } from './longTailTool'
import { packageLossQueryCapability } from './packageLossQueryTool'
import { stagnantWaybillCapability } from './stagnantWaybillTool'
import { stationQueryCapability } from './stationQueryTool'
import { supplierConfigCapability } from './supplierConfigTool'
import type { CapabilityDefinition, CapabilityProvider } from './core/capability'

const providers: CapabilityProvider[] = []

export function registerCapabilityProvider(provider: CapabilityProvider): void {
  providers.push(provider)
}

export async function listCapabilities(): Promise<CapabilityDefinition[]> {
  const lists = await Promise.all(providers.map((p) => p.listCapabilities()))
  return lists.flat()
}

export async function getCapabilityById(id: string): Promise<CapabilityDefinition | undefined> {
  return (await listCapabilities()).find((c) => c.id === id)
}

// 现在唯一注册的 provider：手写内部能力（静态列表包一层 provider 接口）。
// 以后接 MCP：registerCapabilityProvider(createMcpCapabilityProvider(...)) 多调一次即可，
// listCapabilities/getCapabilityById 的签名不变，调用方不用改一行。
registerCapabilityProvider({
  listCapabilities: async () => [
    centerWaybillQueryCapability,
    inboundScanQueryCapability,
    supplierConfigCapability,
    stagnantWaybillCapability,
    longTailCapability,
    packageLossQueryCapability,
    stationQueryCapability,
  ],
})
