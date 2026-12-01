/**
 * 「24H 派签达标率」语义层：只告诉模型有哪些维度能筛、名词是什么意思，不含任何计算公式。
 * 计算永远在 dispatch24hQuery.ts / dispatch24hSummary.ts 里，模型不参与。
 */

/** 给报告生成阶段用：名词解释，不含公式，数字已经算好 */
export const DISPATCH_24H_GLOSSARY = {
  dispatchRate24h:
    '24H 派签达标率：到件后 24 小时窗口内完成签收、或产生本次派送问题件的比例，已由系统计算好，直接引用数字即可，不要自己换算',
  neverSigned: '完全没有签收记录的未达标件',
  lateSigned: '有签收记录但超过 24H 窗口才签收的未达标件',
  priorityUnsigned: '本地件优先客户包裹中尚未签收的件数',
  unassigned: '尚未分配司机的件，不计入任何司机的个人指标',
  missingDates: '这些到件日在系统里完全没有同步到数据，可能是该站点未接入或当天未开仓',
  settlingCount: '这部分单的 24H 派签窗口尚未到期，结果之后可能还会变化',
} as const
