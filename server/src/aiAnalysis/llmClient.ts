import OpenAI from 'openai'
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming, ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions'
import type { ResponseCreateParamsNonStreaming, ResponseInputItem } from 'openai/resources/responses/responses'
import { createDeepSeekClient, createOpenAIClient } from '../openaiClient'

/**
 * SDK 的 baseURL 要停在 `/v1`，它自己再拼 `/chat/completions` 和 `/responses`。
 * 文档页经常把完整路径贴出来，这里把这两种尾巴裁掉；没写 `/v1` 时补上。
 */
function companyLlmBaseUrl(raw: string): string {
  let base = raw.trim().replace(/\/+$/, '')
  base = base.replace(/\/chat\/completions$/i, '').replace(/\/responses$/i, '').replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('COMPANY_LLM_API_BASE 必须是 http(s) 地址')
  if (!/\/v1$/i.test(base)) base = `${base}/v1`
  return base
}

export type AiAnalysisLlm = {
  client: OpenAI
  model: string
}

export type AiAnalysisCompletionParams = {
  messages: ChatCompletionMessageParam[]
  temperature?: number
  max_tokens?: number
  tools?: ChatCompletionTool[]
  tool_choice?: ChatCompletionCreateParamsNonStreaming['tool_choice']
}

/** 推理 token 算进 max_completion_tokens。留出这段，避免思考把工具参数或报告正文挤掉。 */
const REASONING_TOKEN_HEADROOM = 8_192

/** gpt-5 / gpt-6 / o 系列用 max_completion_tokens。gpt-4.1 和 DeepSeek 仍用 max_tokens。 */
function usesMaxCompletionTokens(model: string): boolean {
  return /^(gpt-[5-9]|o\d)/.test(model)
}

/**
 * gpt-5.4-mini 的默认推理是 none，那个档位选工具和写分析代码会明显变差。
 * 这里用 medium：多步判断和写代码的常用档，不把能力降到 none。
 */
function reasoningEffortFor(model: string): 'medium' | undefined {
  if (/^gpt-5\.(1|2|4|5|6)/.test(model)) return 'medium'
  return undefined
}

/**
 * 把调用方的 temperature / max_tokens 收成 Chat Completions 请求体。
 * 这个接口不能同时带 function tools 和 reasoning_effort，带工具的请求走 Responses。
 * 推理开着时不能再传 temperature，这些模型只接受默认值。
 */
export function buildAiAnalysisCompletionBody(model: string, params: AiAnalysisCompletionParams): ChatCompletionCreateParamsNonStreaming {
  const reasoningEffort = params.tools?.length ? undefined : reasoningEffortFor(model)
  const body: ChatCompletionCreateParamsNonStreaming = {
    model,
    messages: params.messages,
    ...(params.tools ? { tools: params.tools } : {}),
    ...(params.tool_choice ? { tool_choice: params.tool_choice } : {}),
  }
  if (reasoningEffort) body.reasoning_effort = reasoningEffort
  if (params.temperature != null && !reasoningEffort && !model.startsWith('gpt-6')) body.temperature = params.temperature
  // Qwen3 思考模式下不保证遵守 tool_choice=required：实测拿到工具结果后会直接回正文，编排器只能当成待澄清。
  // 只在带工具的调用上关；写代码、写报告这些不带工具的调用保留思考。
  if (params.tools?.length && /qwen3/i.test(model)) (body as ChatCompletionCreateParamsNonStreaming & { enable_thinking?: boolean }).enable_thinking = false
  if (params.max_tokens != null) {
    if (usesMaxCompletionTokens(model)) body.max_completion_tokens = params.max_tokens + (reasoningEffort ? REASONING_TOKEN_HEADROOM : 0)
    else body.max_tokens = params.max_tokens
  }
  return body
}

function messageText(content: ChatCompletionMessageParam['content'] | unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => {
    if (typeof part === 'string') return part
    if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') return part.text
    return ''
  }).join('')
}

/** 上一轮 Responses 的推理条目。下一轮原样带回，模型才不用把思考重做一遍。 */
const replayItems = new WeakMap<object, ResponseInputItem[]>()

export function chatMessagesToResponseInput(messages: ChatCompletionMessageParam[]): ResponseInputItem[] {
  const input: ResponseInputItem[] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      const replay = replayItems.get(message)
      if (replay) {
        input.push(...replay)
        continue
      }
    }
    if (message.role === 'system' || message.role === 'developer') {
      input.push({ role: 'developer', content: messageText(message.content) })
      continue
    }
    if (message.role === 'user') {
      input.push({ role: 'user', content: messageText(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      const text = messageText(message.content)
      if (text) input.push({ role: 'assistant', content: text })
      for (const call of message.tool_calls ?? []) {
        if (call.type !== 'function') continue
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments })
      }
      continue
    }
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: messageText(message.content) })
    }
  }
  return input
}

export function buildResponsesBody(model: string, params: AiAnalysisCompletionParams): ResponseCreateParamsNonStreaming {
  const reasoningEffort = reasoningEffortFor(model)
  const toolChoice = params.tool_choice === 'required' || params.tool_choice === 'auto' || params.tool_choice === 'none' ? params.tool_choice : undefined
  return {
    model,
    input: chatMessagesToResponseInput(params.messages),
    tools: (params.tools ?? []).flatMap((tool) => {
      if (tool.type !== 'function') return []
      return [{
        type: 'function' as const,
        name: tool.function.name,
        description: tool.function.description,
        parameters: (tool.function.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
        strict: false,
      }]
    }),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(params.max_tokens != null ? { max_output_tokens: params.max_tokens + (reasoningEffort ? REASONING_TOKEN_HEADROOM : 0) } : {}),
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
  }
}

async function completeWithResponses(llm: AiAnalysisLlm, params: AiAnalysisCompletionParams): Promise<ChatCompletion> {
  const response = await llm.client.responses.create(buildResponsesBody(llm.model, params))
  const toolCalls = response.output.flatMap((item) => {
    if (item.type !== 'function_call') return []
    return [{ id: item.call_id, type: 'function' as const, function: { name: item.name, arguments: item.arguments } }]
  })
  const content = response.output.flatMap((item) => {
    if (item.type !== 'message') return []
    return item.content.flatMap((part) => (part.type === 'output_text' ? [part.text] : []))
  }).join('')
  const message = {
    role: 'assistant' as const,
    content: content || null,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    refusal: null,
  }
  const replay = response.output.filter((item) => item.type === 'reasoning' || item.type === 'function_call' || item.type === 'message')
  if (replay.length) replayItems.set(message, replay as ResponseInputItem[])
  return {
    id: response.id,
    object: 'chat.completion',
    created: response.created_at,
    model: response.model,
    choices: [{ index: 0, finish_reason: toolCalls.length ? 'tool_calls' : 'stop', logprobs: null, message }],
    usage: {
      prompt_tokens: response.usage?.input_tokens ?? 0,
      completion_tokens: response.usage?.output_tokens ?? 0,
      total_tokens: response.usage?.total_tokens ?? ((response.usage?.input_tokens ?? 0) + (response.usage?.output_tokens ?? 0)),
    },
  }
}

export function createAiAnalysisCompletion(llm: AiAnalysisLlm, params: AiAnalysisCompletionParams) {
  if (params.tools?.length && reasoningEffortFor(llm.model)) return completeWithResponses(llm, params)
  return llm.client.chat.completions.create(buildAiAnalysisCompletionBody(llm.model, params))
}

/**
 * AI 分析 agent 的对话客户端。调用方只认 OpenAI Chat Completions。
 *
 * - `AI_ANALYSIS_PROVIDER=openai`：`OPENAI_API_KEY`，base 用已有的 `OPENAI_API_BASE`（不设则官方）。
 * - `AI_ANALYSIS_PROVIDER=company`：公司自建网关。鉴权是 `Authorization: Bearer`，
 *   对话走 `/v1/chat/completions`，带工具且模型要推理时走 `/v1/responses`。
 *   网关文档里的 Claude `/v1/messages` 和 Gemini `generateContent` 是同一网关的另外两种外壳，
 *   这套 agent 的工具调用是 OpenAI function 格式，不走那两条。
 *   `COMPANY_LLM_API_KEY`、`COMPANY_LLM_API_BASE`、`AI_ANALYSIS_MODEL` 都必填，密钥不进代码。
 * - 未设置或 `deepseek`：沿用现网 DeepSeek（`DEEPSEEK_API_KEY` / `DEEPSEEK_API_BASE`），DeepSeek 本身就是这套协议。
 *
 * 模型优先 `AI_ANALYSIS_MODEL`，否则各供应商自己的默认。公司网关没有默认模型名。
 */
export function createAiAnalysisLlm(): AiAnalysisLlm {
  const provider = process.env.AI_ANALYSIS_PROVIDER?.trim().toLowerCase() || 'deepseek'
  const modelOverride = process.env.AI_ANALYSIS_MODEL?.trim()

  if (provider === 'openai') {
    const apiKey = process.env.OPENAI_API_KEY?.trim()
    if (!apiKey) throw new Error('未配置 OPENAI_API_KEY')
    return {
      client: createOpenAIClient(apiKey),
      model: modelOverride || 'gpt-5.4-mini',
    }
  }

  if (provider === 'company') {
    const apiKey = process.env.COMPANY_LLM_API_KEY?.trim()
    if (!apiKey) throw new Error('未配置 COMPANY_LLM_API_KEY')
    const base = process.env.COMPANY_LLM_API_BASE?.trim()
    if (!base) throw new Error('未配置 COMPANY_LLM_API_BASE')
    if (!modelOverride) throw new Error('公司网关必须配置 AI_ANALYSIS_MODEL')
    return {
      client: new OpenAI({ apiKey, baseURL: companyLlmBaseUrl(base) }),
      model: modelOverride,
    }
  }

  if (provider !== 'deepseek') {
    throw new Error(`AI_ANALYSIS_PROVIDER 只能是 openai、deepseek 或 company，当前是 ${provider}`)
  }

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim()
  if (!apiKey) throw new Error('未配置 DEEPSEEK_API_KEY')
  return {
    client: createDeepSeekClient(apiKey),
    model: modelOverride || process.env.DEEPSEEK_AI_ANALYSIS_MODEL?.trim() || 'deepseek-chat',
  }
}
