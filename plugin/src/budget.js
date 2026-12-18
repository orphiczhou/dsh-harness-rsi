// plugin/src/budget.js — 预算硬上限（docs/30-interface.md §7，红线 5）。
//
// 契约（brief）：
//   createBudget(cfg) → { spend({calls,tokens}), exceeded, snapshot(), assertWithin() }
//   超限抛 BudgetExceededError，错误对象直接带**已用/上限**（error.used / error.limits）。
//
// 说明：
//   - `spend()` 先记账再检查：超限抛错时用量仍被保留（"超限即停并保留证据"）。
//   - `exceeded` 是布尔属性；要看原因用 `whyExceeded()`。
//   - wallMs 以显式 spend({elapsedMs}) 累计；未显式记账时退化为真实墙钟（测试可用显式值保持确定性）。

export class BudgetExceededError extends Error {
  /**
   * @param {string} message
   * @param {{ used?: object, limits?: object, meta?: object }} [info]
   */
  constructor(message, info = {}) {
    super(message)
    this.name = 'BudgetExceededError'
    this.code = 'BUDGET_EXCEEDED'
    this.used = info.used || {}
    this.limits = info.limits || {}
    this.meta = info.meta || { spent: this.used, max: this.limits }
  }
}

const DEFAULT_LIMITS = Object.freeze({ modelCalls: 8, tokens: 300000, wallMs: 900000 })

/**
 * @param {{ budget?: {modelCalls?:number,tokens?:number,wallMs?:number} } | {modelCalls?:number,tokens?:number,wallMs?:number}} [cfg]
 *   既接受完整 config（取 cfg.budget），也接受裸 limits 对象。
 */
export function createBudget(cfg = {}) {
  const src = cfg && typeof cfg === 'object' && cfg.budget && typeof cfg.budget === 'object'
    ? cfg.budget
    : (cfg || {})

  const limits = { ...DEFAULT_LIMITS }
  for (const key of ['modelCalls', 'tokens', 'wallMs']) {
    const v = src[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new Error(`budget.${key}: non-negative finite number required, got ${JSON.stringify(v)}`)
    }
    limits[key] = v
  }

  const spent = { modelCalls: 0, tokens: 0, elapsedMs: 0 }
  let explicitElapsed = 0
  const t0 = Date.now()

  function currentElapsed() {
    return explicitElapsed > 0 ? explicitElapsed : Date.now() - t0
  }

  function used() {
    return { modelCalls: spent.modelCalls, tokens: spent.tokens, elapsedMs: currentElapsed() }
  }

  /** 超限原因（未超限 → null）。 */
  function whyExceeded() {
    const u = used()
    if (u.modelCalls > limits.modelCalls) return `modelCalls ${u.modelCalls} > ${limits.modelCalls}`
    if (u.tokens > limits.tokens) return `tokens ${u.tokens} > ${limits.tokens}`
    if (u.elapsedMs > limits.wallMs) return `wallMs ${u.elapsedMs} > ${limits.wallMs}`
    return null
  }

  function snapshot() {
    return {
      used: used(),
      limits: { ...limits },
      exceeded: whyExceeded() !== null,
    }
  }

  function throwIfExceeded(verb) {
    const reason = whyExceeded()
    if (reason) {
      throw new BudgetExceededError(`budget exceeded (${verb}): ${reason}`, {
        used: used(),
        limits: { ...limits },
      })
    }
  }

  /**
   * 记账。入参：calls（别名 modelCalls）、tokens、elapsedMs，均非负数。
   * 超限抛 BudgetExceededError（先记账后检查，证据保留）。
   */
  function spend(delta = {}) {
    if (delta == null) delta = {}
    if (typeof delta !== 'object') throw new Error('spend: object required')
    const calls = delta.calls !== undefined ? delta.calls : delta.modelCalls
    const entries = [
      ['calls', calls, (v) => { spent.modelCalls += v }],
      ['tokens', delta.tokens, (v) => { spent.tokens += v }],
      ['elapsedMs', delta.elapsedMs, (v) => { explicitElapsed += v }],
    ]
    for (const [field, raw, apply] of entries) {
      if (raw === undefined || raw === null) continue
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
        throw new Error(`spend.${field}: non-negative finite number required, got ${JSON.stringify(raw)}`)
      }
      apply(raw)
    }
    throwIfExceeded('spend')
    return snapshot()
  }

  /** 不记账，仅断言当前未超限；超限抛 BudgetExceededError。 */
  function assertWithin() {
    throwIfExceeded('assert')
  }

  return {
    spend,
    assertWithin,
    snapshot,
    whyExceeded,
    get exceeded() {
      return whyExceeded() !== null
    },
    limits: { ...limits },
  }
}

/* -------------------- 每会话剩余额度闸门（probe/proposer 共用） -------------------- */
//
// 审计 PARTIAL #29 修复：预算不能只在阶段边界检查（历史 run 越线后才停）。
// 会话**启动前**先算剩余额度（remaining = 上限 - 已用），剩余 <= 0 就不启动会话；
// 会话**返回后**立即记账再检查累计，超限先记账后抛（错误带 used/limits 作证据）。
//
// 残余风险：tokens 的 usage 只在会话结束后可得，**无法在会话内实时拦**。
// 会话内只有 modelCalls 能靠 substrate.execute 的轮询 cap 硬停；tokens 超限只能在
// **会话边界**立即停（不等整个 run 结束）。

/** 只取 budget 里显式给出的上限（未给 = 该项不限制；不注入 DEFAULT_LIMITS）。 */
export function pickBudgetLimits(budget) {
  const limits = {}
  const src = budget && typeof budget === 'object' ? budget : {}
  for (const key of ['modelCalls', 'tokens', 'wallMs']) {
    if (Number.isFinite(src[key])) limits[key] = src[key]
  }
  return limits
}

/** 归一化传入的"已用"基线：{modelCalls|calls, tokens, elapsedMs|wallMs}；非法/负数视为 0。 */
export function normalizeSpent(raw) {
  const out = { modelCalls: 0, tokens: 0, elapsedMs: 0 }
  if (!raw || typeof raw !== 'object') return out
  const calls = raw.modelCalls !== undefined ? raw.modelCalls : raw.calls
  if (typeof calls === 'number' && Number.isFinite(calls) && calls > 0) out.modelCalls = calls
  if (typeof raw.tokens === 'number' && Number.isFinite(raw.tokens) && raw.tokens > 0) out.tokens = raw.tokens
  const elapsed = raw.elapsedMs !== undefined ? raw.elapsedMs : raw.wallMs
  if (typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed > 0) out.elapsedMs = elapsed
  return out
}

/**
 * 会话启动前闸门：calls / wallMs 剩余 <= 0 → 不启动会话，抛 BudgetExceededError。
 * budget 未给对应上限时不做该项限制（向后兼容：未传 budget 的调用路径行为不变）。
 * @param {{modelCalls?:number,tokens?:number,wallMs?:number}} budget
 * @param {{modelCalls:number,tokens:number,elapsedMs:number}} used
 * @param {string} [scope]
 */
export function assertCanStartSession(budget, used, scope = 'session') {
  const limits = pickBudgetLimits(budget)
  if (limits.modelCalls !== undefined) {
    const remaining = limits.modelCalls - used.modelCalls
    if (remaining <= 0) {
      throw budgetError(scope, budget, used,
        `modelCalls remaining ${remaining} <= 0 (used ${used.modelCalls} / limit ${limits.modelCalls})`)
    }
  }
  if (limits.wallMs !== undefined) {
    const remainingWall = limits.wallMs - used.elapsedMs
    if (remainingWall <= 0) {
      throw budgetError(scope, budget, used,
        `wallMs remaining ${remainingWall} <= 0 (elapsed ${used.elapsedMs} / limit ${limits.wallMs})`)
    }
  }
  // tokens 已经超了（只能来自传入基线）→ 不再启动新会话。
  if (limits.tokens !== undefined && used.tokens > limits.tokens) {
    throw budgetError(scope, budget, used, `tokens ${used.tokens} > ${limits.tokens}`)
  }
}

/**
 * 会话返回后/收尾闸门：累计超限 → BudgetExceededError（used/limits 为累计值）。
 * 调用方必须**先记账再调用**（先记账后抛，证据保留）。
 * @param {{modelCalls?:number,tokens?:number,wallMs?:number}} budget
 * @param {{modelCalls:number,tokens:number,elapsedMs:number}} used
 * @param {string} [scope]
 */
export function assertWithinBudget(budget, used, scope = 'session') {
  const limits = pickBudgetLimits(budget)
  if (limits.modelCalls !== undefined && used.modelCalls > limits.modelCalls) {
    throw budgetError(scope, budget, used, `modelCalls ${used.modelCalls} > ${limits.modelCalls}`)
  }
  if (limits.tokens !== undefined && used.tokens > limits.tokens) {
    throw budgetError(scope, budget, used, `tokens ${used.tokens} > ${limits.tokens}`)
  }
  if (limits.wallMs !== undefined && used.elapsedMs > limits.wallMs) {
    throw budgetError(scope, budget, used, `wallMs ${used.elapsedMs} > ${limits.wallMs}`)
  }
}

function budgetError(scope, budget, used, reason) {
  const limits = pickBudgetLimits(budget)
  return new BudgetExceededError(`budget hard-stop (${scope}): ${reason}`, {
    used: { ...used },
    limits,
    meta: { scope, spent: { ...used }, max: limits },
  })
}
