import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAiAnalysisCompletionBody, buildResponsesBody, createAiAnalysisLlm } from './llmClient'

const TOUCHED = ['AI_ANALYSIS_PROVIDER', 'AI_ANALYSIS_MODEL', 'OPENAI_API_KEY', 'OPENAI_API_BASE', 'DEEPSEEK_API_KEY', 'DEEPSEEK_API_BASE', 'DEEPSEEK_AI_ANALYSIS_MODEL'] as const

function withEnv(patch: Record<string, string | undefined>, fn: () => void) {
  const saved = Object.fromEntries(TOUCHED.map((key) => [key, process.env[key]]))
  for (const key of TOUCHED) delete process.env[key]
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    fn()
  } finally {
    for (const key of TOUCHED) {
      const value = saved[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('createAiAnalysisLlm：默认仍走 DeepSeek，模型可被 AI_ANALYSIS_MODEL 覆盖', () => {
  withEnv({ DEEPSEEK_API_KEY: 'sk-ds', DEEPSEEK_AI_ANALYSIS_MODEL: 'deepseek-reasoner' }, () => {
    const llm = createAiAnalysisLlm()
    assert.equal(llm.model, 'deepseek-reasoner')
    assert.match(llm.client.baseURL, /api\.deepseek\.com/)
  })
  withEnv({ DEEPSEEK_API_KEY: 'sk-ds', AI_ANALYSIS_MODEL: 'deepseek-chat' }, () => {
    assert.equal(createAiAnalysisLlm().model, 'deepseek-chat')
  })
})

test('createAiAnalysisLlm：AI_ANALYSIS_PROVIDER=openai 走 OpenAI Chat Completions', () => {
  withEnv(
    { AI_ANALYSIS_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-oa', OPENAI_API_BASE: 'https://api.openai.com/v1/chat/completions' },
    () => {
      const llm = createAiAnalysisLlm()
      assert.equal(llm.model, 'gpt-5.4-mini')
      assert.equal(llm.client.baseURL, 'https://api.openai.com/v1')
    },
  )
})

test('buildAiAnalysisCompletionBody：gpt-5.4-mini 开 medium 推理，temperature 不传，并给推理留 token', () => {
  const body = buildAiAnalysisCompletionBody('gpt-5.4-mini', {
    temperature: 0.2,
    max_tokens: 8192,
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(body.max_completion_tokens, 8192 + 8192)
  assert.equal(body.max_tokens, undefined)
  assert.equal(body.temperature, undefined)
  assert.equal(body.reasoning_effort, 'medium')
})

test('buildResponsesBody：带工具时走 Responses，推理仍是 medium', () => {
  const chatBody = buildAiAnalysisCompletionBody('gpt-5.4-mini', {
    max_tokens: 100,
    tools: [{ type: 'function', function: { name: 'finish_answer', parameters: { type: 'object' } } }],
    tool_choice: 'required',
    messages: [{ role: 'system', content: '规则' }, { role: 'user', content: '问题' }],
  })
  assert.equal(chatBody.reasoning_effort, undefined)

  const body = buildResponsesBody('gpt-5.4-mini', {
    max_tokens: 100,
    tool_choice: 'required',
    tools: [{ type: 'function', function: { name: 'finish_answer', description: '结束', parameters: { type: 'object', properties: {} } } }],
    messages: [
      { role: 'system', content: '规则' },
      { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'finish_answer', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    ],
  })
  assert.equal(body.reasoning?.effort, 'medium')
  assert.equal(body.tool_choice, 'required')
  assert.equal(body.max_output_tokens, 100 + 8192)
  assert.deepEqual(body.input, [
    { role: 'developer', content: '规则' },
    { type: 'function_call', call_id: 'call_1', name: 'finish_answer', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
  ])
})

test('buildAiAnalysisCompletionBody：DeepSeek 仍发 max_tokens 和 temperature', () => {
  const body = buildAiAnalysisCompletionBody('deepseek-chat', {
    temperature: 0.2,
    max_tokens: 2048,
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(body.max_tokens, 2048)
  assert.equal(body.max_completion_tokens, undefined)
  assert.equal(body.temperature, 0.2)
  assert.equal(body.reasoning_effort, undefined)
})

test('createAiAnalysisLlm：缺 key 或供应商写错时直接失败', () => {
  withEnv({ AI_ANALYSIS_PROVIDER: 'openai' }, () => {
    assert.throws(() => createAiAnalysisLlm(), /OPENAI_API_KEY/)
  })
  withEnv({}, () => {
    assert.throws(() => createAiAnalysisLlm(), /DEEPSEEK_API_KEY/)
  })
  withEnv({ AI_ANALYSIS_PROVIDER: 'claude', DEEPSEEK_API_KEY: 'sk-ds' }, () => {
    assert.throws(() => createAiAnalysisLlm(), /只能是 openai 或 deepseek/)
  })
})
