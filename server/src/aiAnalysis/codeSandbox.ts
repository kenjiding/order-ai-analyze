import vm from 'node:vm'

/** 哪一份数据集上访问了哪个不存在的字段。数据集名跟 analyze(datasets) 的 key 一致。
 * 刻意是结构化的而不是拼成 "d1.foo" 字符串：调用方一边要按**裸字段名**反查能力目录
 * （见 fieldIndex.ts），一边要把"是哪份数据缺"原样告诉模型，两个用途各取所需，不用解析字符串。 */
export type UnknownFieldAccess = { dataset: string; field: string }

export type SandboxRunResult = { ok: true; result: unknown; unknownFieldAccesses: UnknownFieldAccess[] } | { ok: false; error: string }

/**
 * 在隔离的 vm context 里跑一段代码（必须定义 function analyze(datasets) {...}），
 * 不注入 require/网络/文件系统，输入只有 datasets，外加调用方显式放进来的确定性口径函数 metrics。
 * 威胁模型：防的是"生成的代码写挂了/死循环/跑太久"，不是防恶意代码逃逸——
 * 代码来源是我们自己发起的受信 LLM 调用，不是外部用户直接提交的代码，
 * node vm 不是真正的安全边界，但对这个场景够用。
 */
/** 明显退化/失控的生成结果直接拒绝，省掉一次 vm 编译 + 最多 timeoutMs 的等待 */
const MAX_CODE_LENGTH = 20_000

/** Set 里一条记录的内部编码，\u0000 不会出现在数据集名或字段名里，用它当分隔符做去重 */
const SEP = '\u0000'

/**
 * 给每一行包一层 Proxy，拦截 get 操作：访问一个不在这一行自身/原型链上的 key，就是生成代码引用了
 * 数据集里真实不存在的字段——JS 访问不存在的 key 本身不会报错，只会悄悄拿到 undefined，沙箱如果不管
 * 这种情况，生成代码就能在"看起来执行成功"的外壳下编出建立在不存在字段上的结论。
 * 只包行对象、不包行数组本身，所以 filter/map/length 等数组方法不受影响；
 * `in` 走原型链，hasOwnProperty/toString 等继承方法不会被误判成"未知字段"。
 * 按数据集分别记：多份数据集一起算时，"哪份数据缺这个字段"是模型自纠真正需要的信息。
 */
function guardRow(
  row: Record<string, string>,
  dataset: string,
  violations: Set<string>,
  targets: WeakMap<object, Record<string, string>>,
): Record<string, string> {
  const proxy = new Proxy(row, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !(prop in target)) violations.add(`${dataset}${SEP}${prop}`)
      return Reflect.get(target, prop, receiver)
    },
  })
  targets.set(proxy, row)
  return proxy
}

/** 注入沙箱的确定性函数：入参是一批行，返回小结果。已登记口径的 compute 就是这个形状 */
export type SandboxMetric = (rows: Record<string, string>[]) => unknown

/**
 * 把宿主侧的确定性函数包一层再放进沙箱：入参里的行是带"未知字段守卫"的 Proxy，要换回真实行再交给它。
 * 守卫防的是模型**现场写的代码**引用了不存在的字段；口径函数是我们自己写的，它对可选字段的容错
 * （`row.xxx?.trim()`、缺了就判定不了）是刻意的，不该被守卫误报成"生成的代码访问了不存在的字段"。
 */
function bindMetric(fn: SandboxMetric, targets: WeakMap<object, Record<string, string>>): SandboxMetric {
  return (rows) => {
    if (!Array.isArray(rows)) throw new Error('口径函数的入参必须是一个行数组（比如 datasets.d1，或者它 filter 之后的结果）')
    return fn(rows.map((row) => targets.get(row) ?? row))
  }
}

export function runGeneratedReducer(
  code: string,
  /** 数据集名 → 全量行。名字就是生成代码里 datasets 的 key（d1/d2…，见 datasetAnalyzer.analyzeDataset） */
  datasets: Record<string, Record<string, string>[]>,
  timeoutMs: number,
  /** 术语名 → 确定性判定函数，生成代码里用 metrics["术语名"](行数组) 调用（见 codeGenReducer 提示词） */
  metrics: Record<string, SandboxMetric> = {},
): SandboxRunResult {
  if (code.length > MAX_CODE_LENGTH) return { ok: false, error: `生成的代码过长（${code.length} 字符），已拒绝执行` }
  const violations = new Set<string>()
  const targets = new WeakMap<object, Record<string, string>>()
  const guarded = Object.fromEntries(
    Object.entries(datasets).map(([name, rows]) => [name, rows.map((row) => guardRow(row, name, violations, targets))]),
  )
  const boundMetrics = Object.fromEntries(Object.entries(metrics).map(([term, fn]) => [term, bindMetric(fn, targets)]))
  const context = vm.createContext({ datasets: guarded, metrics: boundMetrics, result: undefined })
  try {
    const script = new vm.Script(`${code}\nresult = analyze(datasets);`)
    script.runInContext(context, { timeout: timeoutMs })
    const unknownFieldAccesses = [...violations].map((v) => {
      const [dataset, field] = v.split(SEP)
      return { dataset, field }
    })
    return { ok: true, result: context.result, unknownFieldAccesses }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
