import vm from 'node:vm'

export type SandboxRunResult = { ok: true; result: unknown; unknownFieldAccesses: string[] } | { ok: false; error: string }

/**
 * 在隔离的 vm context 里跑一段代码（必须定义 function analyze(rows) {...}），
 * 不注入 require/网络/文件系统，只给 rows 这一个输入。
 * 威胁模型：防的是"生成的代码写挂了/死循环/跑太久"，不是防恶意代码逃逸——
 * 代码来源是我们自己发起的受信 LLM 调用，不是外部用户直接提交的代码，
 * node vm 不是真正的安全边界，但对这个场景够用。
 */
/** 明显退化/失控的生成结果直接拒绝，省掉一次 vm 编译 + 最多 timeoutMs 的等待 */
const MAX_CODE_LENGTH = 20_000

/**
 * 给每一行包一层 Proxy，拦截 get 操作：访问一个不在这一行自身/原型链上的 key，就是生成代码引用了
 * 数据集里真实不存在的字段——JS 访问不存在的 key 本身不会报错，只会悄悄拿到 undefined，沙箱如果不管
 * 这种情况，生成代码就能在"看起来执行成功"的外壳下编出建立在不存在字段上的结论。
 * 只包行对象、不包 rows 数组本身，所以 rows.filter/map/length 等数组方法不受影响；
 * `in` 走原型链，hasOwnProperty/toString 等继承方法不会被误判成"未知字段"。
 */
function guardRow(row: Record<string, string>, violations: Set<string>): Record<string, string> {
  return new Proxy(row, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !(prop in target)) violations.add(prop)
      return Reflect.get(target, prop, receiver)
    },
  })
}

export function runGeneratedReducer(code: string, rows: Record<string, string>[], timeoutMs: number): SandboxRunResult {
  if (code.length > MAX_CODE_LENGTH) return { ok: false, error: `生成的代码过长（${code.length} 字符），已拒绝执行` }
  const violations = new Set<string>()
  const guardedRows = rows.map((row) => guardRow(row, violations))
  const context = vm.createContext({ rows: guardedRows, result: undefined })
  try {
    const script = new vm.Script(`${code}\nresult = analyze(rows);`)
    script.runInContext(context, { timeout: timeoutMs })
    return { ok: true, result: context.result, unknownFieldAccesses: [...violations] }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
