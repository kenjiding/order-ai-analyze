import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import type { CapabilityDefinition } from './capability'

const DATASET_COLUMN_REF_SCHEMA = {
  type: 'object',
  properties: { $datasetColumn: { type: 'object', properties: { datasetId: { type: 'string' }, field: { type: 'string' } }, required: ['datasetId', 'field'] } },
  required: ['$datasetColumn'],
}

/**
 * 给参数 schema 里每一个数组型属性都追加一个"或者是 $datasetColumn 引用"的可选形状——不认识任何具体
 * 参数名/能力名，对任何能力的任何数组型参数自动生效，让模型能把某个已登记数据集的某一列整列传进来，
 * 不用自己抄一遍（抄不全也抄不准）。真正的形状校验在 datasetColumnRef.ts 里做，这里只是给模型看的提示。
 */
function allowDatasetColumnRef(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (!properties) return schema
  const patched = Object.fromEntries(
    Object.entries(properties).map(([key, prop]) => [key, prop.type === 'array' ? { oneOf: [prop, DATASET_COLUMN_REF_SCHEMA] } : prop]),
  )
  return { ...schema, properties: patched }
}

/** 纯函数：把一个能力 + 当前候选名单，变成这一轮喂给大脑模型的 function-calling 工具定义 */
export function buildCapabilityTool(capability: CapabilityDefinition, candidates: Record<string, unknown>): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: capability.id,
      description: capability.description,
      parameters: allowDatasetColumnRef(capability.buildParamsSchema(candidates)),
    },
  }
}
