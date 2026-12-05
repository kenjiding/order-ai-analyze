import { MAX_DATASET_ROWS } from './datasetLimits'

/**
 * 两个已注册数据集按共同字段精确匹配合并——纯函数，不经过模型。按 CLAUDE.md 规则 5
 * （机械性的数据操作用确定性代码，不让模型现场发挥），join 这个动作本身不该交给模型写代码赌一次：
 * 真正需要模型判断的是"要不要 join、按哪个字段 join、合并结果拿去做什么分析"，不是"怎么把两行对上"。
 *
 * 只支持"值完全相等"的精确匹配（两边各自 trim 后比较），不做模糊匹配——模糊匹配本身是需要语言理解
 * 的工作，交给 analyze_dataset 现场写代码在某一边先把值改成跟另一边一致的写法，再来 join。
 */

export type JoinSide = { rows: Record<string, string>[]; fieldDescriptions: Record<string, string> }
export type JoinType = 'left' | 'inner'

export type JoinOutcome = {
  rows: Record<string, string>[]
  fieldDescriptions: Record<string, string>
  /** 两边都匹配上、产出了合并行的"对"数——1:N 匹配时会大于 leftRows 的行数 */
  matchedPairCount: number
  /** 左边完全没匹配到右边任何行的行数（key 字段为空也算这里） */
  leftUnmatchedCount: number
  /** 右边完全没被任何左边行匹配到的行数 */
  rightUnmatchedCount: number
  /** 右边哪些字段因为跟左边同名、被改名成 right_<field> 才合并进来——用来提示调用方字段改名了 */
  renamedRightFields: Record<string, string>
}

export type JoinError = { error: string }

/** 任一 key 字段为空就不参与匹配——避免"两边都没填"被误判成互相匹配上 */
function buildKey(row: Record<string, string>, keyFields: readonly string[]): string | undefined {
  const parts: string[] = []
  for (const field of keyFields) {
    const value = row[field]?.trim()
    if (!value) return undefined
    parts.push(value)
  }
  return parts.join('\u0000')
}

export function joinDatasetsByKey(
  left: JoinSide,
  leftKeyFields: readonly string[],
  right: JoinSide,
  rightKeyFields: readonly string[],
  joinType: JoinType,
  /** 可覆盖，单测用小上限测试截断逻辑；生产调用方不传，用这个跟其它数据集路径同一道闸 */
  maxRows: number = MAX_DATASET_ROWS,
): JoinOutcome | JoinError {
  if (!leftKeyFields.length || !rightKeyFields.length) return { error: '左右两边都必须指定至少一个 key 字段' }
  if (leftKeyFields.length !== rightKeyFields.length) {
    return { error: '左右两边的 key 字段数量必须一致，按位置两两对应（联合 key 要左右各传相同个数）' }
  }
  // 存在性校验/冲突检测都按 fieldDescriptions（登记数据集时已经从首行回填过）判断，不看某一行的实际
  // 字段——数据稀疏时（某个字段只在部分行出现）用首行判断会漏判，漏判冲突会导致右边静默覆盖左边
  const missingLeft = leftKeyFields.filter((f) => !(f in left.fieldDescriptions))
  const missingRight = rightKeyFields.filter((f) => !(f in right.fieldDescriptions))
  if (missingLeft.length) return { error: `左边数据集里不存在这些 key 字段：${missingLeft.join('、')}` }
  if (missingRight.length) return { error: `右边数据集里不存在这些 key 字段：${missingRight.join('、')}` }

  // 右边字段跟左边同名（key 字段除外）就改名 right_<field>，不能静默用右边覆盖左边——那是悄悄丢数据
  const leftFieldSet = new Set(Object.keys(left.fieldDescriptions))
  const renamedRightFields: Record<string, string> = {}
  const rightMergeFields = Object.keys(right.fieldDescriptions).filter((f) => !rightKeyFields.includes(f))
  for (const field of rightMergeFields) {
    if (!leftFieldSet.has(field)) continue
    const renamed = `right_${field}`
    // 改名之后还撞上左边一个本来就叫 right_<field> 的字段——极小概率，但不能继续静默覆盖，直接报错
    if (leftFieldSet.has(renamed)) return { error: `字段名冲突无法自动解决：左边同时存在 ${field} 和 ${renamed}，请先在源数据集里改名` }
    renamedRightFields[field] = renamed
  }
  const rightOutputFields = rightMergeFields.map((f) => renamedRightFields[f] ?? f)

  const rightIndex = new Map<string, Record<string, string>[]>()
  for (const row of right.rows) {
    const key = buildKey(row, rightKeyFields)
    if (key === undefined) continue
    const bucket = rightIndex.get(key)
    if (bucket) bucket.push(row)
    else rightIndex.set(key, [row])
  }

  const matchedRightRows = new Set<Record<string, string>>()
  const mergedRows: Record<string, string>[] = []
  let matchedPairCount = 0
  let leftUnmatchedCount = 0

  // 行数闸放在合并循环内部、而不是等算完整体再检查 registerDataset 那道闸——key 选错导致两边大量
  // 行共享同一个值时，笛卡尔积式展开会在内存里现场爆炸，不能等全部展开完才发现超限（规则 6）
  for (const leftRow of left.rows) {
    const key = buildKey(leftRow, leftKeyFields)
    const rightMatches = key !== undefined ? rightIndex.get(key) : undefined
    if (!rightMatches?.length) {
      leftUnmatchedCount++
      if (joinType === 'left') {
        const merged = { ...leftRow }
        for (const field of rightOutputFields) merged[field] = ''
        mergedRows.push(merged)
        if (mergedRows.length > maxRows) {
          return { error: `合并结果超过 ${maxRows} 行上限，大概率是 key 字段选错了导致大量行互相匹配，检查一下 key 字段再重试` }
        }
      }
      continue
    }
    for (const rightRow of rightMatches) {
      matchedPairCount++
      matchedRightRows.add(rightRow)
      const merged = { ...leftRow }
      for (const field of rightMergeFields) merged[renamedRightFields[field] ?? field] = rightRow[field] ?? ''
      mergedRows.push(merged)
      if (mergedRows.length > maxRows) {
        return { error: `合并结果超过 ${maxRows} 行上限，大概率是 key 字段选错了导致大量行互相匹配，检查一下 key 字段再重试` }
      }
    }
  }

  const fieldDescriptions: Record<string, string> = { ...left.fieldDescriptions }
  for (const field of rightMergeFields) fieldDescriptions[renamedRightFields[field] ?? field] = right.fieldDescriptions[field]

  return {
    rows: mergedRows,
    fieldDescriptions,
    matchedPairCount,
    leftUnmatchedCount,
    rightUnmatchedCount: right.rows.length - matchedRightRows.size,
    renamedRightFields,
  }
}

export function isJoinError(outcome: JoinOutcome | JoinError): outcome is JoinError {
  return 'error' in outcome
}
