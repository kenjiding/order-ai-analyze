import { getDatasetColumn } from './datasetAnalyzer'

export type DatasetColumnRefResolution = { ok: true; args: Record<string, unknown> } | { ok: false; error: string }

function isDatasetColumnRef(value: unknown): value is { $datasetColumn: { datasetId: string; field: string } } {
  if (typeof value !== 'object' || value === null) return false
  const ref = (value as Record<string, unknown>).$datasetColumn
  return typeof ref === 'object' && ref !== null && typeof (ref as Record<string, unknown>).datasetId === 'string' && typeof (ref as Record<string, unknown>).field === 'string'
}

/**
 * 纯函数：展开 rawArgs 里顶层的 {"$datasetColumn": {datasetId, field}} 引用——模型调用能力时，不用
 * 自己抄一遍某个数据集的整列值（抄不全也抄不准），改成引用，由这里在服务端直接取出真实值替换。
 * 只处理顶层属性，不做深度递归遍历：目前所有能力的数组型参数都是顶层字段，没有嵌套对象带 ref 的真实需求。
 */
export function resolveDatasetColumnRefs(rawArgs: Record<string, unknown>): DatasetColumnRefResolution {
  const resolved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawArgs)) {
    if (!isDatasetColumnRef(value)) {
      resolved[key] = value
      continue
    }
    const { datasetId, field } = value.$datasetColumn
    const column = getDatasetColumn(datasetId, field)
    if (!column) return { ok: false, error: `datasetId=${datasetId} 已过期或不存在，无法取出字段 ${field} 的值` }
    resolved[key] = column
  }
  return { ok: true, args: resolved }
}
