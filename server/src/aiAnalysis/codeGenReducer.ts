import { createAiAnalysisCompletion, createAiAnalysisLlm } from './llmClient'
import { runGeneratedReducer, type SandboxMetric, type SandboxRunResult } from './codeSandbox'
import { UNTRUSTED_DATA_RULE, sanitizeBusinessRow } from './core/trustBoundary'

/** 1 分钟——数据量大、逻辑复杂时 3s 容易误杀正常计算，放宽到 1 分钟，仍然是个硬上限不会无限挂着 */
const SANDBOX_TIMEOUT_MS = 60_000
/** 1 次首发 + 最多 2 次带报错重写，不是无限重试 */
const MAX_ATTEMPTS = 3

/** 交给写代码那一步的一份数据集：名字由调用方给（d1/d2…），行是全量，字段说明和出处只进提示词 */
export type CodeGenDataset = {
  rows: Record<string, string>[]
  fieldDescriptions: Record<string, string>
  /** 产出这份数据的能力 id；analyze_dataset/join 产出的派生数据集没有 */
  producedBy?: string
  /** 这份数据是怎么来的（工具+入参 / 分析问题+输入集）：数据覆盖的范围和已经做过的筛选写在这里，
   *  写代码的一步没有对话历史，靠它知道手里这批数据已经是什么范围 */
  origin?: string
}

function describeDatasetsForPrompt(datasets: Record<string, CodeGenDataset>): string {
  return Object.entries(datasets)
    .map(([name, dataset]) =>
      [
        `【${name}】共 ${dataset.rows.length} 行${dataset.producedBy ? `，来自能力 ${dataset.producedBy}` : '，是上一步分析产出的派生数据'}`,
        ...(dataset.origin ? [`来源（产出它时的工具+入参，决定这批数据覆盖的范围）：${dataset.origin}`] : []),
        '字段及含义：',
        JSON.stringify(dataset.fieldDescriptions, null, 2),
        '数据样例（只是示例，不代表全部数据，实际数据条数可能更多）：',
        JSON.stringify(dataset.rows.slice(0, 3).map(sanitizeBusinessRow), null, 2),
      ].join('\n'),
    )
    .join('\n\n')
}

/**
 * 这次问题涉及的一条已登记口径。definition 是口径原文（renderMetricDefinition 的产物）；
 * compute 是这条口径的确定性判定函数（见 businessGlossary 的 MetricDefinition.compute），
 * 有就会注入沙箱让生成的代码直接调用，没有就只能由模型按口径原文自己写。
 */
export type CodeGenMetric = { term: string; definition: string; compute?: SandboxMetric }

function describeMetricsForPrompt(metrics: readonly CodeGenMetric[]): string[] {
  if (!metrics.length) return []
  return [
    '这个问题涉及下面这些已登记的业务口径，**必须严格按口径算，不要自己另发明判定规则**：',
    ...metrics.map((metric) =>
      [
        `【口径「${metric.term}」】`,
        metric.definition,
        metric.compute
          ? `这条口径已经有现成的确定性函数 metrics[${JSON.stringify(metric.term)}](行数组)：入参是一批行（datasets.d1，或者你按供应商/日期等 ` +
            'filter、分组之后的某一组行），返回 { met, unmet, unknown, total, rate, perRow }——rate 已经是 met/total，perRow 是逐单判定 ' +
            '{ 运单号: "Y"|"N"|"" }，体积等于行数，除非问题明确要逐单名单，否则只取 met/unmet/unknown/total/rate 放进结果，' +
            '不要把 perRow 整个返回。**这条口径的判定一律调用这个函数，不要自己重写判定逻辑。**'
          : '这条口径没有现成函数，按上面的口径原文在你的代码里自己实现。',
      ].join('\n'),
    ),
  ]
}

/** 导出给单测用：提示词里必须看得到口径原文和"可以调用的函数"，否则模型不知道沙箱里有什么 */
export function buildSystemPrompt(datasets: Record<string, CodeGenDataset>, metrics: readonly CodeGenMetric[] = []): string {
  const names = Object.keys(datasets)
  return [
    '你是一个数据处理代码生成器。用户会问一个关于一批业务记录的问题，你需要写一段 JavaScript 代码算出回答这个问题所需的结果。',
    // 口径是业务定义的一部分，不是提示词的一部分：由口径登记表传进来，这里只负责转交。
    // 没有口径就是开放式问法，模型按问题本身的字面意思算。
    ...describeMetricsForPrompt(metrics),
    names.length > 1 ? `这次给了 ${names.length} 份数据集，逐份列出：` : '可用数据集、字段含义与样例：',
    describeDatasetsForPrompt(datasets),
    UNTRUSTED_DATA_RULE,
    '要求：',
    '1. 只输出一个函数：function analyze(datasets) { ... return 结果 }，不要输出任何解释文字，不要用 ```包裹。',
    // 入参是"若干份具名数据集"而不是单一张表，是这一层唯一的入参契约：要把几份数据怎么放在一起算
    // （纵向拼接、按字段对齐、先筛后合…），由生成的代码在契约内自己决定，不是在调用层加算子/加分支。
    `2. datasets 是一个对象，key 是上面列出的数据集名（${names.join('、')}），value 是那份数据集的全量行数组——` +
      '比如 datasets.' + (names[0] ?? 'd1') + ' 就是第一份数据集的所有行，结构跟上面对应的样例一致。' +
      '所有字段值都是字符串，数值/日期需要自己转换，缺失值是空字符串。' +
      '给了多份数据集时，怎么把它们放在一起算由你写代码决定，不需要任何额外的"合并工具"：' +
      '字段结构相同的几份（同一类明细按批次/站点/时间段分几次拉回来的）直接 ' +
      '[...datasets.d1, ...datasets.d2] 拼成一份再算，整体指标必须在拼起来的全量上算一次，' +
      '**不能分别算完再把几个数字相加**——比率类指标那样加出来是错的；字段结构不同、要按某个共同字段把两边' +
      '对上的，自己用 Map 建索引匹配。只给了一份数据集时照常只用那一份。',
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
    // 这条是"一个问题一次算完"的契约，不是给某一类问法加的特例：多指标/多维度/综合打分/排名都落在它里面。
    // 没有它，模型会按"每个指标一次调用"的惯性把一个问题拆成七八次分析（每次一轮代码生成），最后还因为
    // 中间结果散在好几份数据集里，答不出"把分析数据导出"该导出哪一份。
    '11. 一个问题涉及多个指标、多个维度、或者要把几个指标合成一个数字（加权综合分、排名、"谁最好"…）时，' +
      '必须在这一个 analyze 函数里全部算完：先按维度分组，再对每一组算各项指标（有口径函数的调用口径函数），' +
      '最后在代码里算加权/排名，一次返回完整的结果——每个维度一行、每个指标一列，各项原始值和最终得分都要在里面。' +
      '不要只算其中一部分、指望后面再追问补算。用户问法里自己定义的指标（口径登记表里没有的）按问题字面意思' +
      '在同一份代码里自己算，并在返回值的 caveat 里写清楚你用的判定规则。',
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
      error: `生成的代码访问了数据集里不存在的字段：${run.unknownFieldAccesses.map((a) => `${a.dataset}.${a.field}`).join('、')}`,
      // 反查能力目录（fieldIndex）只认裸字段名，所以这里去掉数据集前缀并去重；
      // "是哪份数据集缺"留在上面的 error 文本里给模型自纠用
      missingFields: [...new Set(run.unknownFieldAccesses.map((a) => a.field))],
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
  /** 数据集名 → 这份数据集。名字原样进提示词，也原样是生成代码里 datasets 的 key */
  datasets: Record<string, CodeGenDataset>,
  emit?: (label: string) => Promise<void>,
  /** 这次涉及的已登记口径（来自口径登记表）。写代码的是这个模型，口径必须送到它手上才有用 */
  metrics: readonly CodeGenMetric[] = [],
): Promise<CodeGenReducerResult> {
  const llm = createAiAnalysisLlm()
  const totalRows = Object.values(datasets).reduce((sum, d) => sum + d.rows.length, 0)
  const sandboxDatasets = Object.fromEntries(Object.entries(datasets).map(([name, d]) => [name, d.rows]))
  const sandboxMetrics = Object.fromEntries(metrics.flatMap((m) => (m.compute ? [[m.term, m.compute] as const] : [])))

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: buildSystemPrompt(datasets, metrics) },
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

    await emit?.(`代码已生成，正在沙箱中对全量 ${totalRows} 条数据执行…`)
    const run = runGeneratedReducer(code, sandboxDatasets, SANDBOX_TIMEOUT_MS, sandboxMetrics)
    const interpreted = interpretReducerRun(run, code)
    if (interpreted.ok) return interpreted
    if (interpreted.missingFields?.length) return interpreted
    lastError = interpreted.error
  }
  return { ok: false, error: lastError }
}
