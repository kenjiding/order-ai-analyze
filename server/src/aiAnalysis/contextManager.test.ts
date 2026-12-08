import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLlmContext, estimateTokens, HISTORY_TOKEN_BUDGET, renderRecentTurns, renderWorkingSet } from './contextManager'
import { registerDataset } from './core/datasetAnalyzer'
import type { ChatMessage } from './types'

function makeMessages(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` }))
}

test('buildLlmContext: 预算内原样返回，没有数据集就没有 Working Set', async () => {
  const messages = makeMessages(10)
  const out = await buildLlmContext(messages)
  assert.deepEqual(out.history, messages)
  assert.equal(out.workingSet, undefined)
})

test('buildLlmContext: assistant 消息带上本轮 Action Record（含失败原因），metadata 本身不进 LLM', async () => {
  const messages: ChatMessage[] = [
    {
      role: 'assistant',
      content: '234条长尾单',
      metadata: {
        actions: [
          { tool: 'longTailOrders', args: '{"days":7}', summary: '取到 234 行，登记为数据集 d1', datasetId: 'd1' },
          { tool: 'analyze_dataset', args: '输入=[d1]', failed: true, summary: '缺少字段 foo' },
        ],
        datasetIds: ['d1'],
      },
    },
  ]
  const { history } = await buildLlmContext(messages)
  assert.match(history[0].content, /234条长尾单/)
  assert.match(history[0].content, /longTailOrders\(\{"days":7\}\) → 取到 234 行，登记为数据集 d1/)
  assert.match(history[0].content, /analyze_dataset\(输入=\[d1\]\) → 失败：缺少字段 foo/)
  assert.ok(!('metadata' in history[0]))
})

test('buildLlmContext: 超预算先把旧 Action Record 清成"调用+句柄"，失败记录保留原文，最近几轮保持完整', async () => {
  const bigArgs = 'x'.repeat(4_000)
  const turn = (n: number): ChatMessage[] => [
    { role: 'user', content: `q${n}` },
    {
      role: 'assistant',
      content: `a${n}`,
      metadata: {
        actions: [
          { tool: 'cap', args: bigArgs, summary: `ok-${n}`, datasetId: `d${n}` },
          { tool: 'bad', args: 'y', failed: true, summary: `err-${n}` },
        ],
        datasetIds: [`d${n}`],
      },
    },
  ]
  const messages = Array.from({ length: 12 }, (_, n) => turn(n)).flat()
  assert.ok(estimateTokens(bigArgs) * 12 > HISTORY_TOKEN_BUDGET)
  const { history } = await buildLlmContext(messages)
  assert.equal(history.length, messages.length, '这一档不丢消息')
  assert.doesNotMatch(history[1].content, /xxxx/, '最旧一轮的大参数被清掉')
  assert.match(history[1].content, /- cap → 数据集 d0/)
  assert.match(history[1].content, /失败：err-0/, '失败记录保留原文')
  assert.match(history[history.length - 1].content, /xxxx/, '最近一轮保持完整')
})

test('buildLlmContext: 仍超预算时最旧几轮交给 summarize，Working Set 仍然列着被摘要掉的那几轮的数据集', async () => {
  const bigText = '长'.repeat(10_000)
  const messages: ChatMessage[] = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `${i}${bigText}`,
    ...(i === 1 ? { metadata: { actions: [], datasetIds: ['gone-from-window'] } } : {}),
  }))
  let summarized = 0
  const { history, workingSet } = await buildLlmContext(messages, {
    summarize: async (old) => {
      summarized = old.length
      return '摘要内容'
    },
  })
  assert.ok(summarized > 0)
  assert.match(history[0].content, /摘要内容/)
  assert.ok(history.length < messages.length)
  assert.equal(history[history.length - 1].content, messages[messages.length - 1].content)
  assert.match(workingSet ?? '', /gone-from-window/)
})

test('renderWorkingSet: 活着的数据集列出来源/行数/字段，过期的明确标出来', () => {
  const alive = registerDataset([{ a: '1' }, { a: '2' }], { a: '字段A' }, { origin: 'cap({"station":"S1"})' })
  const out = renderWorkingSet([alive, 'expired-id'], new Map([[alive, '原始明细']]), (id) =>
    id === alive ? { datasetId: id, rowCount: 2, createdAt: Date.now() - 5 * 60_000, origin: 'cap({"station":"S1"})', fieldDescriptions: { a: '字段A' }, sampleRows: [] } : undefined,
  )
  assert.match(out ?? '', new RegExp(`${alive}｜原始明细｜来源：cap\\(\\{"station":"S1"\\}\\)｜2 行｜5 分钟前取得｜字段=\\[a\\]`))
  assert.match(out ?? '', /expired-id｜已过期/)
  assert.equal(renderWorkingSet([], new Map(), () => undefined), undefined)
})

test('renderRecentTurns: 取最新一句之前最近几轮的原文', () => {
  const out = renderRecentTurns(makeMessages(9), 2)
  assert.equal(out, '用户：msg-4\n助手：msg-5\n用户：msg-6\n助手：msg-7')
})

test('renderWorkingSet: 分析产出的数据集标上"分析结果"，跟原始明细区分开', () => {
  const lookup = (id: string) => ({ datasetId: id, rowCount: 1, createdAt: Date.now(), fieldDescriptions: { v: '值' }, sampleRows: [] })
  const out = renderWorkingSet(['raw', 'ana'], new Map([['ana', '按商家统计']]), lookup, new Set(['ana']))
  assert.match(out ?? '', /ana｜分析结果：按商家统计｜/)
  assert.match(out ?? '', /raw｜数据集｜/)
})

test('buildLlmContext: 摘要失败不抛错，上下文里明说更早的对话被省略了', async () => {
  const bigText = '长'.repeat(10_000)
  const messages: ChatMessage[] = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `${i}${bigText}` }))
  const original = console.error
  console.error = () => {}
  try {
    const { history } = await buildLlmContext(messages, { summarize: async () => { throw new Error('boom') } })
    assert.match(history[0].content, /摘要生成失败/)
  } finally {
    console.error = original
  }
})

test('buildLlmContext: 多轮追问场景——Working Set 带出数据集的来源与行数，下一轮模型据此判断复用而不是重取', async () => {
  const raw = registerDataset([{ clientCode: 'A' }, { clientCode: 'B' }], { clientCode: '商家编码' }, {
    provenance: { producedBy: 'centerWaybillQuery' },
    origin: 'centerWaybillQuery({"station":"ADL DS","startDate":"2026-12-07","endDate":"2026-12-07"})',
  })
  const messages: ChatMessage[] = [
    { role: 'user', content: '今天包裹重量占比' },
    { role: 'assistant', content: '统计如下', metadata: { actions: [{ tool: 'centerWaybillQuery', args: '{}', summary: '取到 2 行', datasetId: raw }], datasetIds: [raw] } },
    { role: 'user', content: '再按商家看这些' },
  ]
  const { history, workingSet } = await buildLlmContext(messages)
  assert.equal(history[history.length - 1].content, '再按商家看这些')
  assert.match(workingSet ?? '', /station":"ADL DS"/)
  assert.match(workingSet ?? '', /2 行/)
  assert.match(history[1].content, /centerWaybillQuery\(\{\}\) → 取到 2 行/)
})

test('buildLlmContext: 对话多一轮，被摘要的那段前缀不变（摘要缓存才能命中）', async () => {
  const bigText = '长'.repeat(10_000)
  const make = (n: number): ChatMessage[] => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `${i}${bigText}` }))
  const seen: number[] = []
  const summarize = async (old: ChatMessage[]) => {
    seen.push(old.length)
    return 's'
  }
  await buildLlmContext(make(15), { summarize })
  await buildLlmContext(make(17), { summarize })
  assert.equal(seen[0], seen[1], '多了一轮问答，摘要范围不变')
})
