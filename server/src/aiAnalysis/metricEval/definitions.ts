import { findGlossaryTerm, renderMetricDefinition } from '../core/businessGlossary'

/**
 * 评测要测的口径列表。
 *
 * **口径原文直接取自 core/businessGlossary.ts 的登记表**，不在这里另抄一份——否则评测测的是副本，
 * 线上跑的是正本，副本对了不代表线上对。这里只补"问法"（线上问法由用户给，评测得自己写一个）。
 *
 * 新增一条有口径的术语时，往 QUESTIONS 加一行、往 fixture 的 expected 补黄金标准，这条口径的数值就被盯住了。
 */

const QUESTIONS: Record<string, string> = {
  '24H派签': '这批运单的 24H 派签达标情况是什么？',
  '11点出仓': '这批运单的 11 点前出仓达标情况是什么？',
  '2D': '这批运单的 2D 时效达标情况是什么？',
  '本地件次日签收': '这批运单里本地件的次日签收达标情况是什么？',
  'ND（5D及以上）': '这批运单的 5D 时效达标情况是什么？',
  丢包率: '这个站点这段时间的丢包率是多少？',
}

export type MetricEvalTarget = { term: string; definition: string; question: string }

export function listMetricEvalTargets(): MetricEvalTarget[] {
  return Object.entries(QUESTIONS).map(([term, question]) => {
    const definition = findGlossaryTerm(term)?.definition
    if (!definition) throw new Error(`业务术语对照表里的"${term}"没有登记口径，评测无从下手`)
    // 评测要逐单比对，所以带上固定的输出格式；线上问法是自由的，不带（见 renderMetricDefinition）
    return { term, definition: renderMetricDefinition(definition, true), question }
  })
}
