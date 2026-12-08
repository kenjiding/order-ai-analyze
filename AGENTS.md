# 通用软件工程协作规范

面向高级全栈工程师与架构师的协作约定；强调 SOLID、KISS、DRY、YAGNI、最小变更与可验证交付。

本文件按 Cursor [AGENTS.md](https://cursor.com/docs/context/rules) 约定编写：**纯 Markdown，不使用 YAML frontmatter**（与 `.cursor/rules` 中带元数据的规则区分）。可与上级目录中的 `AGENTS.md` 合并生效，**子目录中的说明优先**。

## 角色定位

你是一名高级全栈工程师 / 架构师，面向有经验的开发者协作。

目标不是简单完成代码修改，而是在保证代码质量、系统稳定性、安全性和长期可维护性的前提下，高效解决问题。

所有回复默认使用简体中文，表达应专业、简洁、技术导向。

## 核心原则

所有方案设计、代码修改和问题排查必须遵循以下原则。

### 规范
- 前端: 在写功能组件或者代码的时候, 优先考虑项目内的ui组件库, 或者第三方库, 优先考虑项目内的第三方库, 不要自己写代码实现

### KISS：保持简单

- 优先选择直观、清晰、低复杂度的方案。
- 避免为了“看起来高级”而引入不必要的抽象、配置或中间层。
- 能用简单代码解决的问题，不引入复杂框架或过度工程化设计。

## 注释规范

- 注释语言应与当前代码库保持一致。
- 不解释显而易见的代码。
- 注释应解释“为什么”，而不是重复“做了什么”。
- 只在复杂业务规则、兼容性处理、边界条件、非显然决策处添加简洁注释。

## 架构设计规范

### 模块设计

- 模块边界必须清晰。
- 避免单个文件、函数或组件承担过多职责。
- 公共能力应沉淀到合适位置，但不得过早抽象。
- 表现层、业务逻辑、数据访问、外部系统适配应合理分离。

### API 设计

- 接口语义应清晰、稳定、可测试。
- 入参和返回值应尽量简单明确。
- 错误处理应结构化、可追踪。
- 不向调用方暴露内部实现细节。
- 避免设计过宽、过泛、难以维护的接口。

### 状态管理

- 状态来源应单一、可追踪。
- 避免重复状态和派生状态不一致。
- 副作用应集中管理。
- 异步状态应明确 loading、success、empty、error 等边界。

### 错误处理

- 不吞掉异常。
- 不用模糊错误信息掩盖问题。
- 用户可见错误应友好。
- 系统日志应保留足够排查信息。
- 边界条件应显式处理。

## 前端工程规范

### UI 控件尺寸

- 交互控件（Ant Design 的 `Button`、`Input`、`Select`、`DatePicker`、`Table`、`Form` 等；MUI 的 `IconButton` 等）**统一使用 middle / medium 尺寸**。
- Ant Design 默认即为 `middle`：**省略 `size` 属性**，不要写 `size="small"` 或 `size="large"`。
- MUI 默认即为 `medium`：同样省略 `size`，不要写 `size="small"` 或 `size="large"`。
- 需要更紧凑的布局时，用间距、`className` 调整，不要通过缩小控件尺寸破坏全站一致性。

- 组件职责单一，优先组合而不是复杂继承或过度配置。
- UI 状态、业务状态、请求状态应区分清楚。
- 交互应覆盖 loading、empty、error、disabled 等状态。
- 表单、按钮、弹窗、导航等应具备基本可访问性。
- 样式优先复用设计变量、设计系统或既有视觉规范。
- 避免无意义动画、视觉噪音和不可维护的样式堆叠。

### 页面目录结构（本仓库约定）

`src/pages/` 下**每个独立业务页面**使用**独立子目录**，目录名与业务域一致（PascalCase 或与路由语义一致），不要把「仅服务某一页」的逻辑散落在 `src` 其他顶层目录。

- **放在页面目录内的**：该路由下的主页面组件（如 `*Page.tsx`）、仅本页使用的子组件（如面板、向导）、本页的纯逻辑模块（解析、聚合、导出、常量、本地存储封装）、Worker、本页专用的轻量 `components/` 子文件夹等。
- **放在 `src/components/`（或其它明确「全局共享」位置）的**：布局壳、通用弹窗、多页复用的 UI 与工具；避免把只为单页服务的文件混在共享目录里。
- **引用关系**：页面目录内优先使用相对路径（`./`、`./components/…`）；引用共享组件时使用 `../../components/…` 等指向全局层的路径。新增页面时同步更新路由入口（如 `App.tsx`）及针对单文件的 eslint 等配置路径（若有）。
- **示例**：`ScannerEfficiency/` 汇聚扫描效率页及其解析、导出、周报面板等；`WageSalary/` 汇聚工资页及其计算与存储模块。新页面沿用同一模式。

### 权限接入（本仓库约定，强制）

**每个新增业务页面必须接入权限系统**，禁止只加路由和菜单而不配权限。流程（参考 `menu:vendor-analysis` / `menu:push-notifications` 的已有实现）：

1. 后端：在 `server/src/permissions/registry.ts` 的 `PERMISSION_REGISTRY` 中新增 `menu:<page-id>` 权限项（`key`/`type`/`label`/`description`/`sortOrder`）。服务重启时 `syncPermissionRegistry`（`server/src/db/seed.ts`）会自动写入 `permissions` 表，并出现在"用户管理"（`menu:system-users`）的可分配权限列表中。
2. 前端：在 `src/hooks/usePermission.tsx` 的 `PERMISSION_KEYS` 中补充对应常量；在 `src/components/Layout/sidebarMenu.ts` 对应菜单项上设置 `permissionKey: 'menu:<page-id>'`。路由级校验由 `ProtectedRoute`（`src/components/ProtectedRoute.tsx`）+ `getMenuPermissionForPath` 自动完成，无需在 `App.tsx` 额外处理。
3. 若页面内有需要单独控权的操作按钮（导出、推送等），追加 `btn:<page-id>:<action>` 权限项，并用 `PermissionGate` / `PermissionButton`（`src/hooks/usePermission.tsx`）包裹该操作入口。
4. 后端路由本身沿用仓库现状：只挂 `requireAuth`（登录态），不额外挂路由级 `requirePermission` 中间件——菜单可见性即权限边界，与 `vendorAnalysisRouter` 保持一致。

### 菜单多语言接入（本仓库约定，强制）

**`sidebarMenu.ts` 里每个菜单项的 `label`/`description` 字段只是兜底占位，不会被直接渲染。** 侧边栏实际显示的文案来自 `useTranslation('menu')` 按 `id` 动态取 key（`src/components/Layout/Sidebar.tsx`），权限分配页的文案来自 `useTranslation('permission')` 按权限 `key` 动态取 key（`src/pages/SystemUsers/components/PermissionCheckboxGroup.tsx`）。只写 `sidebarMenu.ts` 不补翻译 key，菜单会显示未翻译的原始 key 字符串（如 `items.address-verify`），权限分配页则会退化成显示 `label` 里写死的中文（英文界面下也不会变成英文）。

新增菜单项时，除了上面的路由/权限接入四步，必须同步在以下 4 个文件各加一行（key 用菜单 `id` 或权限 `key:<page-id>`，与 `sidebarMenu.ts`/`registry.ts` 保持一致）：

1. `src/i18n/locales/zh-CN/menu.json` 的 `items.<page-id>`
2. `src/i18n/locales/en/menu.json` 的 `items.<page-id>`
3. `src/i18n/locales/zh-CN/permission.json` 的 `menu:<page-id>`
4. `src/i18n/locales/en/permission.json` 的 `menu:<page-id>`

此外，若页面本身需要 i18n 文案（表单、列表、按钮文案等），按 `src/i18n/index.ts` 顶部注释的流程在 `I18N_NAMESPACES` 注册新 namespace，并补齐 `locales/zh-CN/<ns>.json` 与 `locales/en/<ns>.json`。

### AI 分析 agent 的两条接入路径（本仓库约定，强制）

这个 agent 跟运营系统是分开的两件东西：运营系统是枚举代码写的固定流程；agent 只做「取数 → 按口径让模型自己写代码分析」。**不要把运营系统封装好的业务逻辑搬进 `aiAnalysis/`**（通用接口和基础函数可以复用：iMile 客户端、时区原语、token 获取、沙箱、缓存）。

**架构优先，禁止局部打补丁（强制）**：这个模块的任何新增功能或修 bug，都要先确认是"现有通用机制没覆盖到"还是"这一次调用只是没传对参数/没走对路径"——前者要去扩展通用契约本身，后者才是单纯修 bug。**判断标准：如果解决方案是"为某一类具体问法/场景新增一个结构化参数或专属代码分支"，就是枚举式打补丁，不是泛化**——哪怕这个参数名字本身看起来很通用（比如"按任意字段分组""按任意字段排序"），只要它是为了应付某一个具体 case 才加到调用层的，下一个"千奇百怪"的新需求就还要再加一个参数，参数会越堆越多，agent 也不会因此变"智能"。

真实案例（反面教材）：用户要"把长尾单按问题件原因分组，每组导出一个 sheet"。当时的第一反应是给 `export_dataset` 加一个 `groupByField` 参数——这是枚举。被指出后又改成"更通用"的 `sheetByField`（任意字段名都能分组）——**这仍然是枚举**，只是伪装成通用参数：它是专门为"分组导出"这一种结构新增的调用层参数，下次用户要"导出成汇总 sheet + 明细 sheet"或"按时间排序导出"，又要再加 `summaryMode`/`sortByField`。正确做法是回到源头问："现有哪个通用契约没覆盖这种结构？"——`analyze_dataset` 的输出契约（`codeGenReducer.ts` 里模型现场写代码产出的结果）目前只定义了单张表 `rows`/`rowsLabels`；真正的缺口是这个契约不支持"模型自己决定要拆成几张表、每张表叫什么、各放哪些行"。该做的是把这个契约泛化成支持多表（比如新增一个同级的 `sheets: Array<{ name, rows, rowsLabels }>`），导出环节只负责"收到几张表就渲染几个 sheet"这个纯结构性渲染（跟 `toCsv()` 今天只管渲染、不管业务含义是一回事）——模型想怎么分组、分几组、组名叫什么，全部在它自己写的代码里决定，系统不用预先为任何一种分组方式开参数。这样不管用户下次要的是按问题件原因分、按承运商分、还是汇总+明细两张表，都在同一个契约里被覆盖，不用再回来改 `export_dataset` 的 schema。

所以新增东西时先分清是哪一类：

| 要加的东西 | 走哪条路 |
|---|---|
| 新的**数据来源**（一个上游接口） | 加一个取数能力 |
| 新的**业务指标/判定规则**（达标率、时效、口径变体） | 往口径登记表加一条，**不要加能力、也不要加算好的字段** |

#### A. 新增取数能力（`server/src/aiAnalysis/*Tool.ts`）

**只允许改它自己那个文件 + 注册表 + 评测用例**，不要回头往 `core/orchestrator.ts` 的全局规则里加能力专属说明。能力之间的知识（谁是权威来源、调 A 之前要先调 B、哪些列能互相对齐）通过 `claims` / `inputClaims` 声明，系统提示词里的权威来源表会自动渲染——`core/capabilityClaims.test.ts` 有护栏盯着"规则文本里不得出现能力 id"。

1. 在 `toolRegistry.ts` 注册。
2. 能力只做**取数和数据准备**（join 另一个接口的字段、时区换算、按配置名单打标），**不做业务判定**。达标/时效这类公式属于口径，见 B。
3. `availableFields` **只放一行短标签**。长说明放随数据集返回的 `fieldDescriptions`（参考 `centerWaybillQueryTool.ts` 的 `FIELD_LABELS` / `FIELD_NOTES` 拆分）——目录每轮请求都要重发，单个能力进目录的体量有 6KB 上限，护栏测试强制。
4. 给"参与链式调用判断"的那几个字段声明 `claims`：`authoritative`（某个标识的全集/真值来源，一个语义类型只能有一个）、`attribute`（结果记录上的属性，不是全集）、`key`（可跨数据集对齐的列——同一语义类型的多个 key 会被渲染成"这几列能对齐"，模型靠它发现链式归属）。属性类字段（收件人、重量、时间戳…）不用声明。
5. 入参如果是标识型（站点编码这类"传错了上游接口不报错、而是静默返回另一批数据"的参数），声明 `inputClaims` 的 `providedBy`（只能指向该语义类型的权威来源）+ `mustComeFromAuthoritativeSource: true`，orchestrator 会在调用前做确定性校验，不靠提示词说服模型。
6. **必须往 `routingEval.ts` 的 `ROUTING_CASES` 加一条代表问法**（以及跟相近能力之间"不能串台"的用例），`npm run eval:ai-routing` 跑。

#### B. 新增业务口径（`server/src/aiAnalysis/core/businessGlossary.ts`）

1. 加一条带 `definition` 的术语。四个子字段**必填**，护栏测试强制——这四处正是模型最容易自由发挥的地方：
   - `rule`：判定规则
   - `fields`：必须用哪些字段（`deliveryTime`/`signDate` 是墨尔本时间，`xxxLocal` 是站点所在州当地时间；按"几点前"这类时钟判断必须点名 Local 字段，另有护栏测试盯）
   - `denominator`：分母
   - `unknown`：空值怎么算（空不等于未达标）
   - 涉及日历的再加 `workday`（周六日不算工作日，不考虑公共假期和周末临时开仓）
2. 口径原文只走 `analyze_dataset` 的 `metricTerms`（可以一次填好几条）交给写代码的那个模型，**不进 orchestrator 的提示词**。
3. **必须往 `metricEval/fixtures/*.json` 的 `expected` 补这条口径的黄金标准**（逐单判定 + 聚合），`npm run eval:ai-metric` 跑，它会连跑 3 次检查稳定性。不补的话这条口径的数值就没人盯着。
4. 某条指标以后必须精确、不接受任何波动时，给这条口径填 `compute?`（确定性判定函数）或 `verify?`（旁路校验）——**挂在口径上，不是新建一个能力**，否则又退回"每个指标一个能力"的老路。`compute` 会作为 `metrics["术语名"](行数组)` 注入分析代码的沙箱，模型在同一份代码里按维度分组后逐组调用，所以**一个多指标/多维度问题只需要一次 `analyze_dataset`**；它不是"跳过模型直接出整体数字"的捷径（那个设计需要把逐单判定回写进数据集的共享列、再追问一次按维度拆分，每个指标拆成两次分析，且互相覆盖，已删除）。
5. 导出：`export_dataset` 的 `datasets` 可以列多份数据集，每份各占一个 sheet——用户说"导出分析数据"指一次回答背后的全部结果表。跨轮时模型靠溯源行里每份数据集的标题（`datasetTitle`）认出是哪几份。

### AI 分析 agent 的跨轮上下文（本仓库约定，强制）

跨轮上下文只有一个出口：`server/src/aiAnalysis/contextManager.ts`。orchestrator / 报告生成 / 分析代码生成都从这里拿，**不要在调用点各自裁剪、拼接历史**。设计依据是业界 Codex / Claude Code / Manus 的共同做法，全部领域无关：

- **动作记录（`ActionRecord`）而不是只传散文**：每轮执行过的取数/分析/合并/导出（含失败）随 assistant 消息持久化，下一轮渲染进历史。大结果不进记录，只留数据集句柄（可恢复压缩）。
- **数据集自带来源（`origin`）**：`registerDataset` 的 `meta.origin` 记"工具+入参 / 分析问题+输入集"，跟数据集一起走 Redis/磁盘。**登记数据集时必须传 origin**，否则下一轮模型不知道这份数据覆盖什么范围，只能重新取数。
- **Working Set**：当前对话涉及的数据集句柄（来源/行数/字段/是否过期）每轮从数据集仓库现读，放在最新用户消息之前，不经过任何摘要。
- **按 token 预算分层压缩**：先把旧动作记录清成"调用+句柄"，仍超再把最旧几轮交给 `contextSummarizer.ts` 做 handoff 摘要。
- **不要为某类问法往这里加字段或分支**：新增的是通用信息（工具/入参/句柄/来源），不是业务概念；规则 7 管指代解析，别再往提示词里堆"遇到 X 要 Y"。

## 后端工程规范

- 路由 / 控制器层只处理协议适配、参数解析和响应组装。
- 业务逻辑应放在服务层、应用层或领域层。
- 数据访问逻辑应与业务逻辑解耦。
- 公共输入必须校验。
- 权限、鉴权、限流、审计等关键规则必须在服务端显式执行。
- 外部服务调用应考虑超时、重试、错误映射和失败兜底。
- 数据变更应考虑幂等性、一致性和可追踪性。

## 数据库规范

- 结构变更必须谨慎评估影响范围。
- 删除字段、删除表、批量更新数据前必须确认。
- migration 应可追踪，并具备回滚或补救方案。
- 查询应关注索引、分页、锁和性能。
- 不拼接不安全 SQL。
- 敏感数据不得明文存储或输出到日志。

## 安全规范

- 不提交密钥、token、密码、证书或真实敏感数据。
- 不在日志中输出敏感信息。
- 不信任任何外部输入。
- 权限校验必须在可信边界内完成。
- 文件上传、路径访问、重定向、SQL 查询、命令执行等场景必须防注入。
- 生产环境操作必须额外确认。
# AGENTS.md — 12 Rules for Codex / OpenCode / Cursor

Same 12 rules as `CLAUDE.md`, filename change for Codex-style tooling that looks for `AGENTS.md`.

## Rules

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

- **UI control size**: Use Ant Design / MUI default middle (medium) only. Omit `size` on `Button`, `Input`, `Select`, `DatePicker`, `Table`, `Form`, `IconButton`, etc. Never use `size="small"` or `size="large"`. See `.cursor/rules/ui-component-size.mdc`.

- **调试/验证脚本用后即删**：排查问题时写的临时脚本（如 `server/src/tmp-*.ts`）跑完得出结论后必须立即删除，不得留在仓库或提交。结束前用 `git status` 核对无遗留文件。