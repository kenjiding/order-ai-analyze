# CLAUDE.md — Claude Code 协作规范

与 `AGENTS.md` 共享同一套工程约定；Claude Code 会优先读取本文件。详细中文规范见 `AGENTS.md`。

## 12 Rules

1. **Think before coding.** State assumptions out loud. Surface tradeoffs. Push back when a simpler approach exists. No silent guesses.
2. **Simplicity first.** Minimum code that solves the stated problem. No speculative features. No abstractions for single-use code.
3. **Surgical changes.** Touch only what the task requires. Don't "improve" adjacent code, comments, or formatting. Match existing style.
4. **Goal-driven execution.** Define success criteria up front, then loop until verified. Prefer stating the goal over dictating steps.
5. **Don't make the model do non-language work.** Retries, routing, rate-limiting, arithmetic, time — deterministic code, not prompts.
6. **Hard token budget.** Every loop gets a ceiling. If the same input has been re-chewed for 90 minutes, stop.
7. **Surface conflicts, don't average them.** Two codebase patterns disagreeing → pick one visibly and say why.
8. **Read before you write.** Understand adjacent code before adding new code.
9. **Tests are gated by correctness, not "pass."** Assertions must be tied to behavior, not shape.
10. **Long-running operations need checkpoints.** Commit between steps.
11. **Convention beats novelty.** Use the codebase's established pattern.
12. **Fail visibly, not silently.** Surface partial failures, skipped rows, truncated output, retry exhaustion.

## Project specifics

- **UI control size (mandatory)**: Ant Design and MUI controls use **middle / medium only**. Omit the `size` prop on `Button`, `Input`, `Select`, `DatePicker`, `Table`, `Form`, `Radio.Group`, `IconButton`, etc. **Never** use `size="small"` or `size="large"`. For tighter layout, adjust spacing or `className` — not control size. Details: `.cursor/rules/ui-component-size.mdc` and `AGENTS.md` §前端工程规范.

- **Page structure**: Page-scoped code lives under `src/pages/<PageName>/`. Shared shell under `src/components/`.

- **UI libraries**: Prefer Ant Design (themed in `src/theme/antdTheme.ts`); use MUI only where already established (e.g. Tabs, Tooltip in ScannerEfficiency).

- **Permissions (mandatory)**: every new page must be wired into the permission system — no route/menu without a matching permission. Register `menu:<page-id>` in `server/src/permissions/registry.ts`, add the constant in `src/hooks/usePermission.tsx`'s `PERMISSION_KEYS`, and set `permissionKey` on its `src/components/Layout/sidebarMenu.ts` entry — this makes it assignable from "用户管理" and auto-enforced by `ProtectedRoute`. Full flow: `AGENTS.md` §权限接入.

- **Menu i18n (mandatory)**: `sidebarMenu.ts`'s `label`/`description` are placeholders only — never rendered. The sidebar reads `menu.json`'s `items.<page-id>` (both locales); the permission-assignment UI reads `permission.json`'s `menu:<page-id>` (both locales). Skip either and the menu either shows a raw untranslated key or silently falls back to the Chinese label in English mode. Every new menu item needs all 4 keys added: `src/i18n/locales/{zh-CN,en}/menu.json` → `items.<page-id>`, and `src/i18n/locales/{zh-CN,en}/permission.json` → `menu:<page-id>`. Full flow: `AGENTS.md` §菜单多语言接入.

- **Page content i18n is opt-in**: the mandatory menu i18n above only covers the sidebar entry and permission label. For a page's own content (labels, table columns, button text, etc.), do NOT add i18n unless the user explicitly asks for that page to support multiple languages. Default to hardcoded Chinese text in new/changed pages.

- **AI 分析 agent（mandatory）**: agent 跟运营系统是分开的两件东西——**不要把运营系统封装的业务逻辑搬进 `server/src/aiAnalysis/`**（通用接口/基础函数可以复用）。新增东西先分清是哪一类：新**数据来源** → 加取数能力（只改它自己那个文件 + `toolRegistry.ts` + `routingEval.ts` 用例，不往 `core/orchestrator.ts` 的全局规则加能力专属 prose；跨能力知识用 `claims`/`inputClaims` 声明；`availableFields` 只放一行短标签）；新**业务指标/判定规则** → 往 `core/businessGlossary.ts` 的口径登记表加一条（`rule`/`fields`/`denominator`/`unknown` 四项必填）+ 往 `metricEval/fixtures/` 补黄金标准，**不要加能力、也不要加算好的字段**。某条指标必须精确时给那条口径填 `compute?`/`verify?`，不是新建能力。完整流程：`AGENTS.md` §AI 分析 agent 的两条接入路径。

- **AI 分析 agent 新增/修 bug 必须架构优先，禁止局部打补丁（mandatory）**：agent 模块任何新增功能或修 bug，先确认是"现有通用机制（取数能力的 `claims`/`inputClaims` 声明、`businessGlossary.ts` 口径登记表、`analyze_dataset` 现场写代码的输出契约）没覆盖到"，再决定怎么改——**不允许为某个具体场景单开一个结构化参数或专属分支去"打补丁"**，哪怕参数名看起来通用（比如"按任意字段分组"），只要是为了迎合某一类具体问法才加的，就是枚举，不是泛化，下一个"千奇百怪"的需求又要再加一个。真正缺口在于某个通用契约没覆盖到，就扩展那个契约本身，让模型在契约范围内自己写代码产出任意结构——不是在调用层加分支。详见 `AGENTS.md` §AI 分析 agent 的两条接入路径。

- **调试/验证脚本用后即删（mandatory）**：为排查问题、验证假设临时写的脚本（例如 `server/src/tmp-*.ts` 这类对比真实数据、调用 iMile/Janus 接口核实字段的脚本），跑完拿到结论后必须立即删除，不得留在仓库里，也不能提交。每次这类调试结束前，用 `git status` 核对一遍，确认没有遗留的临时文件。
