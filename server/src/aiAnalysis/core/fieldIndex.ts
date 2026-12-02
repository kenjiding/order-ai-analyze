import type { CapabilityDefinition } from './capability'

export type FieldIndexEntry = {
  capabilityId: string
  /** false ⇔ 该能力的 availableFieldsMayBeIncomplete，这份字段清单不保证穷举 */
  certain: boolean
  /**
   * 这个字段在这个能力里的具体中文含义，取自该能力 availableFields[fieldName] 这一条，不是整个能力的
   * description——同名字段在不同能力里的含义差异，就靠这条文本暴露出来，交给看到它的大脑模型自己判断
   * 是不是真的相关，索引本身不做语义判断、也不代替模型执行链式调用。
   */
  description: string
}

/**
 * 纯函数：从已注册能力的 availableFields（声明式元数据，不是新增硬编码）反向建 fieldName -> 能力列表的索引，
 * 不认识任何具体字段名/工具名，对任何已注册/未来新注册的能力自动生效。
 */
export function buildFieldIndex(capabilities: CapabilityDefinition[]): Map<string, FieldIndexEntry[]> {
  const index = new Map<string, FieldIndexEntry[]>()
  for (const capability of capabilities) {
    for (const [field, description] of Object.entries(capability.availableFields ?? {})) {
      const entries = index.get(field) ?? []
      entries.push({ capabilityId: capability.id, certain: !capability.availableFieldsMayBeIncomplete, description })
      index.set(field, entries)
    }
  }
  return index
}

export function findCapabilitiesForField(index: Map<string, FieldIndexEntry[]>, field: string): FieldIndexEntry[] {
  return index.get(field) ?? []
}
