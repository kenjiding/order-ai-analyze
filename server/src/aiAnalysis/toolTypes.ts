/**
 * 报告生成的通用契约，两种形状：
 * - analytics：可聚合的业务指标结果。overall 必须是已经预计算好的合计，报告生成 LLM
 *   只能原样引用，禁止自己心算加总（同一批数据让模型自己把多个供应商的 total 相加，
 *   模型算错过，这条规则就是为了堵住这个口子）。
 * - content：给非结构化结果用的分支（开放式问法走 core/datasetAnalyzer.ts 生成的结果也落这个分支）。
 */
export type ToolRunResult =
  | { kind: 'analytics'; overall: Record<string, unknown>; items: Array<Record<string, unknown>>; caveats: string[] }
  | { kind: 'content'; content: string; caveats: string[] }
