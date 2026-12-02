import { createDeepSeekClient } from '../openaiClient'
import type { CollectedCapabilityResult } from './core/capability'
import { UNTRUSTED_DATA_RULE, wrapUntrustedData } from './core/trustBoundary'

function buildComposeSystemPrompt(entries: CollectedCapabilityResult[], incomplete: boolean, hasVisualization: boolean): string {
  const glossary = Object.assign({}, ...entries.map((e) => e.glossary))
  const lines = [
    '你是一个数据分析报告撰写助手。下面给你的 JSON 数据都已经算好/取到（可能来自多个数据来源，按调用顺序排列），你只负责用通顺的中文组织成一段分析报告。',
    '最关键的一条规则：报告必须紧扣"用户最新这一次的问题"来写——直接、明确地回答这个问题，把它的答案放在最前面、写得最突出。' +
      '如果收集到的数据里有一部分是之前对话里别的话题留下来的、跟这次问题关系不大，可以完全不提，或者最多用一两句话带过当背景，' +
      '绝对不能让它占据报告的主要篇幅，更不能让报告最后的小结/结论绕去讲那部分无关数据而不回答这次真正问的问题。',
    '名词解释：',
    JSON.stringify(glossary, null, 2),
    '严格禁止：自己计算任何比率、自己推断任何数字、编造数据里没有的数值——包括把不同来源/不同条目的数字在脑子里加总。',
    '每条数据 kind 为 analytics 的，overall 字段已经是算好的合计，报告里的总体概况必须直接引用它，不要自己把 items 里每一项的数字相加去算合计；kind 为 content 的，只能总结转述 content 里的内容，不要编造 content 里没有的信息。',
    '如果某条数据的 caveats 非空，必须在报告里原样提及每一条（数据完整性/口径提示，不能省略）——' +
      '但如果 caveats 里已经直接给出了一个总数（比如"共 266 条记录，下面只是样例"），这个总数本身就是已经算好的' +
      '确定数字，必须直接当成答案用，不能因为正文 content 只有几条样例就说"无法确定数量"——"只给了样例"和' +
      '"不知道总数"是两件不同的事，caveats 里写明的总数永远优先于"样例看起来不全"这种顾虑。',
  ]
  if (incomplete) {
    lines.push('本次信息收集没有在限定的调用次数内查全，必须在报告开头明确提示"以下结果基于已查到的部分数据，可能不完整"。')
  }
  if (hasVisualization) {
    lines.push(
      '这批数据会自动配一张图表单独展示给用户（系统自动判断、自动生成，不需要你操心），所以报告正文不需要再用' +
        '"建议画成柱状图/可以用图表展示"这类话去描述图表本身——图表已经在旁边了，直接讲数据结论就好。',
    )
  }
  lines.push(UNTRUSTED_DATA_RULE)
  return lines.join('\n\n')
}

function buildComposeUserContent(entries: CollectedCapabilityResult[], question: string): string {
  return `用户这次问的问题：${question}\n\n数据（按调用顺序，可能包含跟这次问题无关的历史数据）：\n${wrapUntrustedData(
    entries.map((e) => ({ source: e.capabilityId, ...e.result })),
  )}`
}

/**
 * 工具无关、数据来源无关的收尾写报告：只读已经算好/取到的结果列表组织成自然语言，
 * 不允许自己计算或编造任何数值——跟单数据源时代的规则一脉相承，只是入参从一条结果变成一个列表。
 *
 * question 必须是用户最新这一次问的原话，不是整个对话历史——否则这一步完全不知道"这次该聚焦回答什么"，
 * 只能把 collected 里的所有数据（可能混了之前话题顺手查到的无关数据）平铺直叙地写一遍，
 * 容易出现"答案被无关内容淹没、结论段落跑题"的问题。
 */
export async function composeFinalReport(
  entries: CollectedCapabilityResult[],
  question: string,
  incomplete = false,
  hasVisualization = false,
): Promise<string> {
  if (!entries.length) return '没有查到任何可用于回答这个问题的数据。'

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim()
  if (!apiKey) throw new Error('未配置 DEEPSEEK_API_KEY')

  const client = createDeepSeekClient(apiKey)
  const model = process.env.DEEPSEEK_AI_ANALYSIS_MODEL?.trim() ?? 'deepseek-chat'
  const completion = await client.chat.completions.create({
    model,
    temperature: 0.4,
    max_tokens: 3000,
    messages: [
      { role: 'system', content: buildComposeSystemPrompt(entries, incomplete, hasVisualization) },
      { role: 'user', content: buildComposeUserContent(entries, question) },
    ],
  })

  return completion.choices[0]?.message.content ?? ''
}
