import { createDeepSeekClient } from '../openaiClient'
import { extractCode } from './codeGenReducer'
import { UNTRUSTED_DATA_RULE, sanitizeBusinessRow } from './core/trustBoundary'

/** 1 次首发 + 最多 2 次带报错重写，跟 codeGenReducer 同一个节流约定（规则 6） */
const MAX_ATTEMPTS = 3
/** 明显退化/失控的生成结果直接拒绝，不占重试次数去跑后面的校验 */
const MAX_CODE_LENGTH = 20_000

function buildSystemPrompt(fieldDescriptions: Record<string, string>, sampleRows: Record<string, string>[], intent: string): string {
  return [
    '你是一个数据可视化渲染代码生成器。你会收到一批记录的字段说明和几条样例，需要写一段在浏览器里运行的 ' +
      'JavaScript 渲染函数，把这批数据可视化出来（画图、排版表格/卡片等，自己判断最合适的呈现方式）。',
    '可用字段及含义：',
    JSON.stringify(fieldDescriptions, null, 2),
    '数据样例（只是示例，不代表全部数据，实际数据条数和具体数值很可能不同——绝对不能把这几条样例的具体数值' +
      '当成真实答案抄进代码里，运行时传入的 data 参数才是真实完整数据）：',
    JSON.stringify(sampleRows.slice(0, 3).map(sanitizeBusinessRow), null, 2),
    UNTRUSTED_DATA_RULE,
    `用户想要的可视化效果：${intent}`,
    '要求：',
    '1. 只输出一个函数：function render(container, data) { ... }，不要输出任何解释文字，不要用 ```包裹。',
    '2. container 是一个已经有宽高的空 DOM 元素，data 是运行时传入的真实完整数据数组（结构跟上面的样例一致，' +
      '所有字段值都是字符串，数值/日期需要自己转换）。你写的函数只能通过 data 参数读取数值，绝对不能在代码里' +
      '硬编码任何具体的业务数值——样例里看到的数字也不能照抄进代码，哪怕只是当成"举例"。',
    '3. 只能用全局已提供的 G2（AntV G2 5.x，比如 const chart = new G2.Chart({ container, autoFit: true }); ' +
      "chart.data(data); chart.interval().encode('x', ...).encode('y', ...).tooltip({ items: [{ channel: 'y' }] }); " +
      'chart.render();）画图，或者直接操作 container 的原生 DOM/innerHTML 做排版（表格、卡片等）。' +
      'tooltip/label/style 等这类配置只能链在 mark 后面（chart.interval()/chart.line()/chart.area() 等调用返回的' +
      '那个对象，像示例里 .tooltip(...) 紧跟在 .encode(...) 后面那样），chart 这个顶层对象本身没有 tooltip 方法，' +
      '不能写 chart.tooltip(...)——这是实测出现过的报错，必须避免。不允许 import/require、不允许创建 <script>、' +
      '不允许发起任何网络请求（fetch/XHR/WebSocket 等）——这些能力在运行环境里本来就不可用，调用了也只会报错。',
    '4. 根据用户想要的效果和数据本身的特点（维度多少、是不是时间序列、数值量级差异大不大等）自己判断最合适的' +
      '图表类型/布局，不要生搬硬套固定模板，也不要盲目加不必要的装饰。',
    '5. 做好空数据/异常数据的兜底（比如某个数值字段转换失败就跳过那一行，而不是让整个函数抛出异常），但不要' +
      '悄悄吞掉明显的数据缺口。',
    '6. 必须做自适应：container 的实际宽高由外层页面决定，同一份代码可能在一个很窄的小卡片里渲染，也可能' +
      '在用户点击放大后、一个大得多的浮层里原样重新渲染一遍——不能写死任何像素宽高，也不能只适配某一种尺寸。' +
      '用 G2 时必须传 autoFit: true（已经在上面示例里写了），让图表自动跟随 container 的实际宽高、容器大小变化' +
      '时自动重新布局；自己写 HTML/CSS 时一律用 width:100%/height:100%、flex/grid 等相对单位撑满 container，' +
      '文字/表格允许换行或出现横向滚动，不要用固定 px 宽度导致在窄容器里被截断、在宽容器里却留一大块空白。',
  ].join('\n\n')
}

/** 纯函数：只做语法检查 + "render 函数确实存在"的检查，不执行渲染逻辑本身（没有 DOM，跑不起来，也不需要跑——
 * 真正的运行结果留给浏览器沙箱执行时再校验，这里只挡"明显写挂了的代码"，省一轮网络往返的浪费）。 */
export function validateRenderCodeSyntax(code: string): string | undefined {
  try {
    // 故意用 Function 构造器做语法检查；new Function 本身只编译不执行，必须真的调用一次才能触发
    // 下面"render 是否已定义"的检查——但只调用到这一句检查，不会碰 container/data，不会尝试跑
    // 模型写的渲染逻辑本身（没有 DOM，跑不起来，留给浏览器沙箱执行时再校验）
    const fn = new Function(
      'container',
      'data',
      'G2',
      `${code}\nif (typeof render !== 'function') throw new Error('必须定义 function render(container, data) {...}')`,
    )
    fn()
    return undefined
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/** 只扫带小数点的数字——0/1/100/24 这类整数在图表代码里（像素尺寸、轴刻度、小时数标签）太常见，
 * 全量扫会把正常代码误判成"抄了真实数据"；而业务统计结果（比如达标率 80.71%）几乎总带小数，
 * 模型如果把看到的样例数值当真实答案写死，几乎一定会在这个子集里露出马脚。 */
function collectDecimalLiterals(rows: Record<string, string>[]): Set<string> {
  const set = new Set<string>()
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (/^-?\d+\.\d+$/.test(value)) set.add(value)
    }
  }
  return set
}

/** 纯函数：生成代码里出现的、只存在于真实完整数据（而不是模型看过的样例）中的小数，判定为编造/抄错。 */
export function scanForLeakedLiterals(code: string, realRows: Record<string, string>[], sampleRows: Record<string, string>[]): string[] {
  const sampleNumbers = collectDecimalLiterals(sampleRows)
  const realNumbers = collectDecimalLiterals(realRows)
  const codeNumbers = code.match(/-?\d+\.\d+/g) ?? []
  return [...new Set(codeNumbers)].filter((n) => realNumbers.has(n) && !sampleNumbers.has(n))
}

export type RenderCodeGenResult = { ok: true; renderCode: string } | { ok: false; error: string }

/**
 * 核心思路跟 codeGenReducer 完全一致，只是产出从"算出一个小结果"换成"写一段渲染函数"：
 * 模型只看字段说明 + 3 条样例，不碰全量数据，运行时真实数据由后端直接注入浏览器沙箱——
 * 模型没机会抄错/编造数字，只负责"怎么画"这件纯语言/呈现层的工作（规则 5）。
 */
export async function runRenderCodeGen(
  intent: string,
  rows: Record<string, string>[],
  fieldDescriptions: Record<string, string>,
  emit?: (label: string) => Promise<void>,
): Promise<RenderCodeGenResult> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim()
  if (!apiKey) throw new Error('未配置 DEEPSEEK_API_KEY')
  const client = createDeepSeekClient(apiKey)
  const model = process.env.DEEPSEEK_AI_ANALYSIS_MODEL?.trim() ?? 'deepseek-chat'
  const sampleRows = rows.slice(0, 3)

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: buildSystemPrompt(fieldDescriptions, sampleRows, intent) },
    { role: 'user', content: intent },
  ]

  let lastError = ''
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (lastError) {
      await emit?.(`生成的可视化代码有问题（${lastError}），正在重新生成…`)
      messages.push({ role: 'user', content: `上一次生成的代码有问题：${lastError}\n请修正后重新只输出 render 函数。` })
    } else {
      await emit?.('正在编写可视化代码…')
    }
    const completion = await client.chat.completions.create({ model, temperature: 0.3, messages })
    const code = extractCode(completion.choices[0]?.message.content ?? '')
    messages.push({ role: 'assistant', content: code })

    if (code.length > MAX_CODE_LENGTH) {
      lastError = `生成的代码过长（${code.length} 字符）`
      continue
    }
    const syntaxError = validateRenderCodeSyntax(code)
    if (syntaxError) {
      lastError = syntaxError
      continue
    }
    const leaked = scanForLeakedLiterals(code, rows, sampleRows)
    if (leaked.length) {
      lastError = `代码里出现了疑似编造/抄错的数值（${leaked.join('、')}），不允许在代码里硬编码任何具体数值，所有数值必须从 data 参数读取`
      continue
    }
    return { ok: true, renderCode: code }
  }
  return { ok: false, error: lastError }
}
