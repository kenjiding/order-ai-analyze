import { createAiAnalysisCompletion, createAiAnalysisLlm } from './llmClient'
import { runGeneratedReducer, type SandboxRunResult } from './codeSandbox'
import { UNTRUSTED_DATA_RULE, sanitizeBusinessRow } from './core/trustBoundary'

/** 1 分钟——数据量大、逻辑复杂时 3s 容易误杀正常计算，放宽到 1 分钟，仍然是个硬上限不会无限挂着 */
const SANDBOX_TIMEOUT_MS = 60_000
/** 1 次首发 + 最多 2 次带报错重写，不是无限重试 */
const MAX_ATTEMPTS = 3

function buildSystemPrompt(
  fieldDescriptions: Record<string, string>,
  sampleRows: Record<string, string>[],
  metricDefinition?: string,
): string {
  return [
    '你是一个数据处理代码生成器。用户会问一个关于一批运单记录的问题，你需要写一段 JavaScript 代码算出回答这个问题所需的结果。',
    // 口径是业务定义的一部分，不是提示词的一部分：由口径登记表传进来，这里只负责转交。
    // 不传就是开放式问法，模型按问题本身的字面意思算。
    ...(metricDefinition
      ? [
          '这个问题涉及一条已登记的业务口径，**必须严格按下面的口径算，不要自己另发明一套判定规则**：',
          metricDefinition,
        ]
      : []),
    '可用字段及含义：',
    JSON.stringify(fieldDescriptions, null, 2),
    '数据样例（只是示例，不代表全部数据，实际数据条数可能更多）：',
    JSON.stringify(sampleRows.slice(0, 3).map(sanitizeBusinessRow), null, 2),
    UNTRUSTED_DATA_RULE,
    '要求：',
    '1. 只输出一个函数：function analyze(rows) { ... return 结果 }，不要输出任何解释文字，不要用 ```包裹。',
    '2. rows 是运单记录数组，结构跟上面的样例一致，所有字段值都是字符串，数值/日期需要自己转换，缺失值是空字符串。',
    '3. 返回值必须是体积很小的 JSON（只放回答这个问题需要的聚合/明细结果），不要把 rows 原样整个返回。',
    '4. 不能使用 require、import、fetch、网络请求、文件系统，只能做纯粹的数组/字符串/数学运算。',
    '5. 时间字符串格式是 "YYYY-MM-DD HH:mm:ss"，比较时间直接用 new Date(str.replace(" ", "T")).getTime()。',
    '6. 如果问题里提到的概念在上面的可用字段清单里找不到对应字段，不能悄悄忽略这部分、只回答你能回答的部分却让它看起来' +
      '像完整答案——返回值要在 JSON 里带一个 caveat 字符串字段，如实说明这部分做不到、为什么做不到。',
    '7. 字段说明里如果同一个时间点有 xxx 和 xxxLocal 两个字段（比如 deliveryTime/deliveryTimeLocal）：' +
      '算两个时间点之间的时间差（比如判断是否超过24小时）用不带 Local 的原始字段即可；' +
      '只要问题涉及"几点前/几点后/上午/下午"这类按当地时钟时间判断的，必须用带 Local 的字段去比较' +
      '时钟数字，不要用不带 Local 的原始字段——那是墨尔本时间，各州有时差，直接比较时钟数字会算错。',
    '8. 如果算出来的结果里包含一批可以互相比较的记录（比如按供应商/站点/日期/维度拆出的多行统计，' +
      '适合用表格或图表对比展示），把这批记录放进返回对象的 rows 字段——一个数组，每个元素是扁平对象' +
      '（字段值只用字符串/数字/布尔，不要嵌套对象/数组），不管这批记录是不是整个返回值的主体，都放进' +
      '这个固定的 rows 字段，不要换别的字段名、也不要只放在某个嵌套更深的位置。如果答案本来就是单一' +
      '数字、一段文字、或者压根没有多行可比较的东西，不需要加这个字段。',
    '9. 如果加了上面的 rows 字段，必须同时加一个 rowsLabels 字段——一个对象，key 是 rows 里每一行用到的' +
      '字段名，value 是这个字段对应的简短中文标签，比如 rows 里每行是 { courierVendor, total, y, n, unknown, ' +
      'passRate }，就要配一个 { courierVendor: "承运商", total: "总单量", y: "达标单量", n: "未达标单量", ' +
      'unknown: "无法判定", passRate: "达标率" }。这批字段名是你自己现场起的，只有你知道它们的含义——后续' +
      '这批记录可能原样导出成文件给用户下载，表头不能是这些字段名本身，必须靠这份映射翻译成看得懂的中文。' +
      'rows 里出现的每个字段都要覆盖，不要漏。',
    '10. 如果这次的答案本身需要拆成几张"各自独立成表"的清单——常见场景是用户要求按某个维度分组、' +
      '每一组单独列一份名单（比如"每一类问题件原因列一个表""每个承运商分别列一份运单号"），或者答案' +
      '天然包含几张用途不同的表（比如一张汇总统计表+一张明细表）——用 sheets 字段代替 rows/rowsLabels：' +
      '一个数组，每一项是 { name, rows, rowsLabels }，name 是这张表的简短中文名（会被当成导出文件里的' +
      'sheet 名），rows/rowsLabels 跟上面规则 8/9 的约定完全一样，只是每张表各自一份、字段可以不同。' +
      '按问题本身的意思自己判断要拆成几张表、每张叫什么名字、各放哪些行——不要套用固定的拆分方式，' +
      '也不要为了"显得详细"把本来一张表就能说清楚的答案硬拆成多张表；答案本来就是一张表（或者单一' +
      '数字/文字）时，照常只用 rows，不加 sheets。',
  ].join('\n\n')
}

/** 导出给 renderCodeGen.ts 复用——两边都是"模型只输出一个函数，可能裹了 ```代码块```"的同一种解析需求 */
export function extractCode(raw: string): string {
  const fenced = raw.match(/```(?:javascript|js)?\n?([\s\S]*?)```/)
  return (fenced ? fenced[1] : raw).trim()
}

/**
 * 成功时带上实际跑出结果的那段代码（`code`）。留着它才能做三件事：以后对同一条口径复用同一份代码拿
 * 确定性、人工审阅"这个数字到底是怎么算出来的"、以及出分歧时在代码层面比对而不是只能比结果数字。
 */
export type CodeGenReducerResult =
  | { ok: true; result: unknown; code: string }
  | { ok: false; error: string; missingFields?: string[] }

/**
 * 纯函数，单测用：把沙箱执行结果翻译成最终结果——引用了数据集里不存在的字段，直接判定为"缺字段"，
 * 不占用重试次数（字段真不存在，重写代码也没用，这不是代码写错了，是数据集本身回答不了这个问题）。
 */
export function interpretReducerRun(run: SandboxRunResult, code = ''): CodeGenReducerResult {
  if (!run.ok) return { ok: false, error: run.error }
  if (run.unknownFieldAccesses.length) {
    return {
      ok: false,
      error: `生成的代码访问了数据集里不存在的字段：${run.unknownFieldAccesses.join('、')}`,
      missingFields: run.unknownFieldAccesses,
    }
  }
  return { ok: true, result: run.result, code }
}

/**
 * 核心思路：不把整批 rows 丢给 LLM 消耗 token，只给字段说明+小样例让它写一段处理代码，
 * 代码在本地 vm 沙箱里跑在全量 rows 上，产出一个小结果再喂给写报告的 LLM——
 * 这样"加总/判断"这类非语言计算永远是代码在做，不是模型心算。
 */
export async function runCodeGenReducer(
  question: string,
  rows: Record<string, string>[],
  fieldDescriptions: Record<string, string>,
  emit?: (label: string) => Promise<void>,
  /** 已登记的业务口径原文（来自口径登记表）。写代码的是这个模型，口径必须送到它手上才有用 */
  metricDefinition?: string,
): Promise<CodeGenReducerResult> {
  const llm = createAiAnalysisLlm()

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: buildSystemPrompt(fieldDescriptions, rows, metricDefinition) },
    { role: 'user', content: question },
  ]

  let lastError = ''
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (lastError) {
      await emit?.(`生成的代码执行报错（${lastError}），正在重新生成…`)
      messages.push({ role: 'user', content: `上一次生成的代码运行报错：${lastError}\n请修正后重新只输出 analyze 函数。` })
    } else {
      await emit?.('正在编写分析代码…')
    }
    const completion = await createAiAnalysisCompletion(llm, { temperature: 0.2, messages })
    const code = extractCode(completion.choices[0]?.message.content ?? '')
    messages.push({ role: 'assistant', content: code })

    await emit?.(`代码已生成，正在沙箱中对全量 ${rows.length} 条数据执行…`)
    const run = runGeneratedReducer(code, rows, SANDBOX_TIMEOUT_MS)
    const interpreted = interpretReducerRun(run, code)
    if (interpreted.ok) return interpreted
    if (interpreted.missingFields?.length) return interpreted
    lastError = interpreted.error
  }
  return { ok: false, error: lastError }
}
