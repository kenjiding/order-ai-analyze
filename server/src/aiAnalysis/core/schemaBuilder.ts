import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import type { CapabilityDefinition } from './capability'

/** 纯函数：把一个能力 + 当前候选名单，变成这一轮喂给大脑模型的 function-calling 工具定义 */
export function buildCapabilityTool(capability: CapabilityDefinition, candidates: Record<string, unknown>): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: capability.id,
      description: capability.description,
      parameters: capability.buildParamsSchema(candidates),
    },
  }
}
