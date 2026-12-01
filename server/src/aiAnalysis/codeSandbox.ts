import vm from 'node:vm'

export type SandboxRunResult = { ok: true; result: unknown } | { ok: false; error: string }

/**
 * 在隔离的 vm context 里跑一段代码（必须定义 function analyze(rows) {...}），
 * 不注入 require/网络/文件系统，只给 rows 这一个输入。
 * 威胁模型：防的是"生成的代码写挂了/死循环/跑太久"，不是防恶意代码逃逸——
 * 代码来源是我们自己发起的受信 LLM 调用，不是外部用户直接提交的代码，
 * node vm 不是真正的安全边界，但对这个场景够用。
 */
/** 明显退化/失控的生成结果直接拒绝，省掉一次 vm 编译 + 最多 timeoutMs 的等待 */
const MAX_CODE_LENGTH = 20_000

export function runGeneratedReducer(code: string, rows: Record<string, string>[], timeoutMs: number): SandboxRunResult {
  if (code.length > MAX_CODE_LENGTH) return { ok: false, error: `生成的代码过长（${code.length} 字符），已拒绝执行` }
  const context = vm.createContext({ rows, result: undefined })
  try {
    const script = new vm.Script(`${code}\nresult = analyze(rows);`)
    script.runInContext(context, { timeout: timeoutMs })
    return { ok: true, result: context.result }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
