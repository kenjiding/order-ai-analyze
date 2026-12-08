import { createAiAnalysisCompletion, createAiAnalysisLlm } from './llmClient'
import type { CollectedCapabilityResult } from './core/capability'
import { UNTRUSTED_DATA_RULE, wrapUntrustedData } from './core/trustBoundary'

/** composeFinalReport 的"导出摘要"参数只传这两个字段，不传 url——下载链接由前端单独配一个下载卡片渲染
 * （同 AiVisualization 的 hasVisualization 处理方式），报告正文不需要、也不该自己拼链接文本 */
export type ExportSummary = { filename: string; rowCount: number }

function buildComposeSystemPrompt(
  entries: CollectedCapabilityResult[],
  incomplete: boolean,
  hasVisualization: boolean,
  exportSummary?: ExportSummary,
  /** 本次 run 最近一次 export_dataset 调用如果失败了，把失败原因带过来——这一步的模型完全看不到
   * orchestrator 那边的工具调用过程，没有这个信号的话，用户问了"导出"又没有 exportSummary，
   * 模型手里的数据看起来又足够回答别的问题，很容易自己编一句"已经导出好了"来显得完整。 */
  exportError?: string,
): string {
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
  if (exportSummary) {
    lines.push(
      `这次还调用了导出，已经生成文件"${exportSummary.filename}"（共 ${exportSummary.rowCount} 行）给用户下载，下载链接会在` +
        '回答下方单独配一个下载按钮展示（系统自动配，不需要你操心链接本身、不要自己编一个链接文本）——必须在回答里明确提一句' +
        '"已经导出好了，可以点击下方链接下载"之类的话，不能对此只字不提，更不能说"没有查到数据"；如果这次问题主要是想要' +
        '分析结论、导出只是顺带做的，先正常回答分析结论，末尾简短提一句已经顺带导出即可。',
    )
  } else if (exportError) {
    lines.push(
      `这次尝试导出文件失败了，原因：${exportError}。必须在回答里如实说明导出没有成功、把这个原因讲清楚，` +
        '不能假装导出成功、不能编一个文件名或"可以下载"之类的话——用户根本拿不到任何文件，说了等于误导。',
    )
  }
  lines.push(
    '严格禁止编造"已经导出/生成文件/可以下载"这类话——只有上面明确给了文件名和行数时才能这么说，没给就说明这次' +
      '没有真的生成可下载文件（不管是没调用导出、还是调用了但失败了），如实告知用户没有可下载的文件，不能为了显得' +
      '"问题已经完整解决"而凑一个看起来像导出成功的描述、更不能编一个文件名。',
  )
  lines.push(UNTRUSTED_DATA_RULE)
  return lines.join('\n\n')
}

function buildComposeUserContent(entries: CollectedCapabilityResult[], question: string, recentTurns?: string): string {
  const context = recentTurns
    ? `最近几轮对话（只用来理解这次问题里的"这些/再/其他"等指代；里面出现的任何数字都不是数据来源，数字只能取自下面的数据）：\n${recentTurns}\n\n`
    : ''
  return `${context}用户这次问的问题：${question}\n\n数据（按调用顺序，可能包含跟这次问题无关的历史数据）：\n${wrapUntrustedData(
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
  exportSummary?: ExportSummary,
  /** 最近一次 export_dataset 调用的失败原因（没调用过导出则是 undefined）——同 exportSummary 一样是
   * 从 orchestrator 的真实工具调用结果里来的确定性信号，不是这一步自己能知道的事 */
  exportError?: string,
  /** 最近几轮的问答原文（见 contextManager.renderRecentTurns）：让"这些/再/其他"这类指代在这一步也可解。
   * 这一步仍是干净上下文的子步骤——只给它理解指代需要的最小信息，不是整个对话历史 */
  recentTurns?: string,
): Promise<string> {
  if (!entries.length) {
    // export_dataset 是个旁路动作（写文件、不往 collected 塞数据），一次提问如果只做了"导出"
    // 这一件事（比如"帮我导出这些数据"，数据集来自更早之前的对话），collected 确实是空的——
    // 但不代表"没查到数据"，是真的导出成功了，不能让这条硬编码的兜底文案把这件事盖过去
    if (exportSummary) return `已经把这批数据导出好了（${exportSummary.filename}，共 ${exportSummary.rowCount} 行），可以点击下方的下载链接获取。`
    if (exportError) return `导出失败了：${exportError}`
    return '没有查到任何可用于回答这个问题的数据。'
  }

  const llm = createAiAnalysisLlm()
  const completion = await createAiAnalysisCompletion(llm, {
    temperature: 0.4,
    max_tokens: 3000,
    messages: [
      { role: 'system', content: buildComposeSystemPrompt(entries, incomplete, hasVisualization, exportSummary, exportError) },
      { role: 'user', content: buildComposeUserContent(entries, question, recentTurns) },
    ],
  })

  return completion.choices[0]?.message.content ?? ''
}
