import type { CapabilityDefinition, FieldClaim, InputClaim, SemanticType } from './capability'

/**
 * claims 的派生逻辑都在这里：权威来源索引、进系统提示词的权威来源表、注册表完整性校验、
 * 以及"标识型入参必须来自权威来源"的确定性校验。
 *
 * 为什么需要这一层：多个能力返回同名字段是常态（站点编码在 stationQuery 是全集、在 dispatch24h 是
 * 只含已接入结算配置的子集、在运单数据集里只是某条记录的属性），模型光看字段名和中文含义分不出来
 * 该用哪个。以前靠系统提示词里几段 prose 讲清楚，能力对的数量是 O(n²)，加一个能力就要改全局提示词；
 * 现在由各能力自己声明 claims，提示词里只留一张几行的权威来源表 + 一条通用规则。
 */

export type AuthoritativeSource = { capabilityId: string; field: string }

/** 语义类型 → 权威来源。完整性由 validateClaimsIntegrity 保证每个类型最多一个权威来源 */
export function buildAuthorityIndex(capabilities: readonly CapabilityDefinition[]): Map<SemanticType, AuthoritativeSource> {
  const index = new Map<SemanticType, AuthoritativeSource>()
  for (const capability of capabilities) {
    for (const claim of capability.claims ?? []) {
      if (claim.role === 'authoritative' && !index.has(claim.type)) {
        index.set(claim.type, { capabilityId: capability.id, field: claim.field })
      }
    }
  }
  return index
}

type ClaimWithOwner = { capabilityId: string; claim: FieldClaim }

function allClaims(capabilities: readonly CapabilityDefinition[]): ClaimWithOwner[] {
  return capabilities.flatMap((c) => (c.claims ?? []).map((claim) => ({ capabilityId: c.id, claim })))
}

function allInputClaims(capabilities: readonly CapabilityDefinition[]): Array<{ capabilityId: string; input: InputClaim }> {
  return capabilities.flatMap((c) => (c.inputClaims ?? []).map((input) => ({ capabilityId: c.id, input })))
}

/**
 * 进系统提示词的权威来源表——取代原来规则 2/9/10 那几段能力专属 prose。
 * 刻意只有几行：模型不需要扫完所有能力的字段表就知道"这类值该找谁要、哪个指标是官方口径"。
 */
export function renderAuthorityTable(capabilities: readonly CapabilityDefinition[]): string {
  const claims = allClaims(capabilities)
  const inputs = allInputClaims(capabilities)
  if (!claims.length && !inputs.length) return ''
  const authority = buildAuthorityIndex(capabilities)
  const lines: string[] = []

  for (const [type, source] of authority) {
    lines.push(`- ${type}：全集/真值来自 ${source.capabilityId}（字段 ${source.field}）`)

    // 自带候选名单的参数：直接从名单里选，不要绕去权威来源——那份名单可能只是子集，
    // 拿权威来源查到的值反而可能不在名单里、被参数校验拒掉
    for (const { capabilityId, input } of inputs) {
      if (input.type !== type || !input.candidateScopeNote) continue
      lines.push(
        `  · ${capabilityId}.${input.param} 自带候选名单：直接在这个参数 schema 给的名单里选，不用先调 ${source.capabilityId}；` +
          `但那份名单只是子集（${input.candidateScopeNote}），不能拿它反推某个值不存在或查不了`,
      )
    }

    // 自由字符串、且必须核对过才能用的参数：合并成一行，避免每个能力重复一遍同样的话
    const mustVerify = inputs.filter((i) => i.input.type === type && i.input.mustComeFromAuthoritativeSource)
    if (mustVerify.length) {
      lines.push(
        `  · ${mustVerify.map((i) => `${i.capabilityId}.${i.input.param}`).join('、')} 没有候选名单：没有可靠值时先调 ` +
          `${source.capabilityId} 查出真实值再传，系统会校验，猜的值会被直接拒绝`,
      )
    }

    const attributes = claims.filter((c) => c.claim.type === type && c.claim.role === 'attribute')
    if (attributes.length) {
      lines.push(
        `  · ${attributes.map((c) => `${c.capabilityId}.${c.claim.field}`).join('、')} 只是结果记录上的属性值，不是全集，不能当核对来源`,
      )
    }
  }

  // 可对齐的键：按语义类型分组，模型据此发现"这两个数据集能按这一列对齐"的链路
  // （比如运单明细的 consigneeRouteCode 和供应商配置的 routeCode 都是 route.code）
  const keysByType = new Map<SemanticType, string[]>()
  for (const { capabilityId, claim } of claims) {
    if (claim.role !== 'key') continue
    keysByType.set(claim.type, [...(keysByType.get(claim.type) ?? []), `${capabilityId}.${claim.field}`])
  }
  for (const [type, keys] of keysByType) {
    lines.push(
      `- ${type}（可对齐的键）：${keys.join('、')}` +
        (keys.length > 1
          ? '——这几列说的是同一种东西，可以把两批数据按它对齐后再统计；也可以用 $datasetColumn 把整列喂给另一个能力的数组型参数'
          : '——可以用 $datasetColumn 把整列喂给另一个能力的数组型参数'),
    )
  }

  return lines.join('\n')
}

/**
 * 注册表完整性校验（给护栏测试用，不在运行时拦请求）。
 * 返回问题描述列表，空数组表示合规。这几条约束是"加能力不会悄悄把 agent 弄傻"的机制保证：
 * 同一个语义类型出现两个权威来源，说明作者没把两件不同的事区分开，必须显式拆开。
 */
export function validateClaimsIntegrity(capabilities: readonly CapabilityDefinition[]): string[] {
  const problems: string[] = []
  const ids = new Set(capabilities.map((c) => c.id))
  const claims = allClaims(capabilities)

  const authoritativeByType = new Map<SemanticType, AuthoritativeSource[]>()
  for (const { capabilityId, claim } of claims) {
    if (claim.role === 'authoritative') {
      const list = authoritativeByType.get(claim.type) ?? []
      list.push({ capabilityId, field: claim.field })
      authoritativeByType.set(claim.type, list)
    }
  }

  for (const [type, sources] of authoritativeByType) {
    if (sources.length > 1) {
      problems.push(
        `语义类型 ${type} 有多个权威来源（${sources.map((s) => `${s.capabilityId}.${s.field}`).join('、')}）——` +
          '同一个类型只能有一个权威来源，如果它们其实是不同的东西，拆成不同的语义类型',
      )
    }
  }

  const authority = buildAuthorityIndex(capabilities)
  for (const capability of capabilities) {
    for (const input of capability.inputClaims ?? []) {
      for (const provider of input.providedBy ?? []) {
        if (!ids.has(provider)) {
          problems.push(`${capability.id} 的入参 ${input.param} 的 providedBy 指向不存在的能力 ${provider}`)
          continue
        }
        if (authority.get(input.type)?.capabilityId !== provider) {
          problems.push(
            `${capability.id} 的入参 ${input.param}（${input.type}）的 providedBy 指向 ${provider}，` +
              '但它不是这个语义类型的权威来源——providedBy 只能指向权威来源',
          )
        }
      }
      // 要求必须来自权威来源、却没有任何能力能提供这个类型 → agent 永远满足不了这个入参，直接死锁
      if (input.mustComeFromAuthoritativeSource && !authority.has(input.type)) {
        problems.push(
          `${capability.id} 的入参 ${input.param} 要求值必须来自权威来源，但没有任何能力声明了 ${input.type} 的权威来源`,
        )
      }
      // "子集"是相对全集说的：没有权威全集来源，这句边界说明无从参照
      if (input.candidateScopeNote && !authority.has(input.type)) {
        problems.push(
          `${capability.id} 的入参 ${input.param} 写了候选名单边界说明，但没有任何能力声明 ${input.type} 的权威来源——` +
            '"只是子集"要有全集才说得通',
        )
      }
    }
  }

  return problems
}

/** 本次 run 里登记过的数据集 → 产出它的能力，用于判断某个数据集的某一列是不是权威来源 */
export type RunDataset = { datasetId: string; capabilityId: string }

export type AuthoritativeColumn = { datasetId: string; capabilityId: string; field: string; type: SemanticType }

export function collectAuthoritativeColumns(
  runDatasets: readonly RunDataset[],
  capabilities: readonly CapabilityDefinition[],
): AuthoritativeColumn[] {
  const byId = new Map(capabilities.map((c) => [c.id, c]))
  return runDatasets.flatMap((dataset) =>
    (byId.get(dataset.capabilityId)?.claims ?? [])
      .filter((claim) => claim.role === 'authoritative')
      .map((claim) => ({ datasetId: dataset.datasetId, capabilityId: dataset.capabilityId, field: claim.field, type: claim.type })),
  )
}

function paramValues(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : []
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean)
  return []
}

/**
 * 确定性校验：标了 mustComeFromAuthoritativeSource 的入参，值必须确实出现在本次 run 某个权威来源
 * 数据集的对应列里。为什么要代码挡而不是写进提示词——centerWaybillQuery 底层的到件扫描接口是按单个
 * 站点查的，站点传错不报错，而是静默返回另一个站点的数据，靠提示词说服模型"不要猜"挡不住静默错误。
 *
 * $datasetColumn 引用在调用这个函数之前已经被 resolveDatasetColumnRefs 换成真实值，所以这里只需要
 * 做成员判断，不用区分"引用来的"还是"模型自己填的"：引用了非权威来源的列同样通不过成员判断。
 */
export async function verifyAuthoritativeInputs(
  capability: CapabilityDefinition,
  params: unknown,
  columns: readonly AuthoritativeColumn[],
  readColumn: (datasetId: string, field: string) => Promise<string[] | undefined>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const inputs = (capability.inputClaims ?? []).filter((i) => i.mustComeFromAuthoritativeSource)
  if (!inputs.length || typeof params !== 'object' || params === null) return { ok: true }
  const args = params as Record<string, unknown>

  for (const input of inputs) {
    const values = paramValues(args[input.param])
    if (!values.length) continue // 没传值由能力自己的 validateParams 决定是否必填，这里不越权

    const relevant = columns.filter((c) => c.type === input.type)
    if (!relevant.length) {
      const provider = input.providedBy?.join('/') ?? '对应的权威来源能力'
      return {
        ok: false,
        error:
          `参数 ${input.param} 的值必须先用 ${provider} 查出来核对过才能用（传错了上游接口不会报错，会静默返回另一批数据）。` +
          `先调用 ${provider}，从它的结果里找到匹配的值，再调用本能力。`,
      }
    }

    const known = new Set<string>()
    for (const column of relevant) {
      const got = await readColumn(column.datasetId, column.field)
      for (const value of got ?? []) if (value) known.add(value)
    }
    const unknownValues = values.filter((v) => !known.has(v))
    if (unknownValues.length) {
      const provider = input.providedBy?.join('/') ?? relevant.map((c) => c.capabilityId).join('/')
      return {
        ok: false,
        error:
          `参数 ${input.param} 里的 [${unknownValues.join('、')}] 不在 ${provider} 查出来的权威名单里，不能直接用。` +
          `先用 ${provider} 核对出真实值（名称可能跟编码不一致），再用核对后的值调用本能力；` +
          '不要凭猜测填这个参数。',
      }
    }
  }

  return { ok: true }
}

/**
 * 这里原来有 buildDerivedCaveats：本次 run 用了"简化口径"的能力、而"官方口径"那个能力没被调用时，
 * 自动往报告里加一条口径说明。随 officialMetric/derived 这对角色一起移除——指标口径现在登记在
 * core/businessGlossary.ts，"这个数字是代码算的还是模型按口径现场算的"由
 * CollectedCapabilityResult.computedBy 表达，报告层据此提示，不需要在这里再推一份。
 */
