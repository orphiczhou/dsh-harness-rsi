// plugin/src/probe.js — 候选 harness 的"跑一遍 + 采集轨迹"。
//
// 依据 docs/30-interface.md §4/§5。
//
// 移植自 Harness² 论文的 `probe` 阶段语义（用 `substrate` 装载并执行），但本 POC 不依赖论文代码。
// 一候选一 session（DSH 单写句柄约束，D3）；k∈[1,2]（docs/30-interface.md §0）。
//
// 设计要点：
//   - `substrate` 由 Wrk3 提供（materialize/execute/release 三个动作）。本模块**只调用不实现**（§4）。
//   - 超时/失败显式进 RunRef.ok=false,error，不中断其它候选（D8 红线 5）。
//   - 预算**每会话硬停**（审计 PARTIAL #29 修复：历史 run 31 calls / 1,018,178 tokens 越线后才停）：
//       * 所有会话（base + 候选）**启动前**统一算剩余额度
//         `remaining = budget.modelCalls - used`（used = 传入 `args.spent` + 本阶段累计）；
//         remaining <= 0（或 wallMs 剩余 <= 0）→ **不启动会话**，直接抛 BudgetExceededError。
//       * 每个会话**返回后**先记账（modelCalls/tokens），再检查累计；超限先记账后抛，
//         证据在 error.used / error.limits / error.meta.spent。
//       * 会话**内**硬停靠 substrate.execute 的轮询 cap：把 `maxModelCalls: remaining` 传下去，
//         会话里 assistant/message 数一超标就 agent.cancel()（substrate.js 的 cap 逻辑对所有会话生效）。
//       * tokens 的 usage 只在会话结束后可得，**无法在会话内实时拦**；因此 tokens 超限只能在
//         **会话边界**立即停（不等整个 run 结束）——这是已知残余风险，不是实时硬停。
//       * 错误统一为 budget.js 的 BudgetExceededError（code='BUDGET_EXCEEDED'，带 used/limits），
//         runner.js 的 `instanceof BudgetExceededError` 分支可直接识别（此处 re-export 同一类）。

import {
  BudgetExceededError,
  assertCanStartSession,
  assertWithinBudget,
  normalizeSpent,
} from './budget.js'
import { validateOutputContract } from './task-spec.js'

// 注意：必须与 budget.js 是同一个类，不能在此自定义重复类（否则 runner.js 的 instanceof 失效）。
export { BudgetExceededError }

/**
 * 跑一次 RSI 探测。
 *
 * @param {object} ctx - DSH ctx（暂不用；保留给未来 wiring）
 * @param {{
 *   baseTree: Record<string,string>,                 // 基准树（base 探测）
 *   candidateTrees?: Record<string,Record<string,string>>, // label -> tree（候选探测；缺则视为 base-only）
 *   task: object|string,
 *   k?: number,                                      // 1..2；G1 demo = 1
 *   cfg?: { budget?: { modelCalls?: number, tokens?: number, wallMs?: number, timeoutMs?: number } },
 *   substrate: {                                    // 由 Wrk3 提供
 *     materialize(ctx, { tree, sessionId?, agentOptions? }): Promise<{ sessionId, agent?, applyCount, undo(): Promise<void> }>,
 *     execute(ctx, materialized, { task, timeoutMs?, budget?, maxModelCalls? }): Promise<object>,
 *     release(ctx, materialized): Promise<void>,
 *   },
 *   labels?: string[],                              // 候选标签集合（可显式指定；缺 = ['base', ...candidateTrees.keys()]）
 *   skipBase?: boolean,                             // true = 本阶段不探测 base（base 已在上一阶段探过；R5/P1-1 省掉重复 base 会话）
 *   probeSpec?: object,                             // R10 任务声明（探针参数/读集/输出契约）；缺省 = legacy
 *   budget?: { modelCalls?: number, tokens?: number, wallMs?: number, timeoutMs?: number },
 *   spent?: { modelCalls?: number, tokens?: number, elapsedMs?: number }, // 传入的"已用"基线（跨阶段累计）
 *   used?: { modelCalls?: number, tokens?: number, elapsedMs?: number },  // spent 的别名
 * }} args
 * @returns {Promise<{ base: RunRef, candidates: RunRef[], budget: object }>} budget=本次调用记账（不含 spent 基线）
 */
export async function runProbe(ctx, args) {
  if (!args || typeof args !== 'object') {
    throw new Error('runProbe: args is required')
  }
  if (!args.substrate || typeof args.substrate.materialize !== 'function') {
    throw new Error('runProbe: args.substrate.materialize is required (Wrk3 contract)')
  }
  if (!args.task) {
    throw new Error('runProbe: args.task is required')
  }

  const k = Number.isFinite(args.k) ? Math.max(1, Math.min(2, args.k | 0)) : 1
  const cfg = args.cfg || {}
  const probeSpec = args.probeSpec || null
  const budget = mergeBudget(args.budget, cfg.budget)
  const timeoutMs = budget.timeoutMs
  const trees = (args.candidateTrees && typeof args.candidateTrees === 'object')
    ? args.candidateTrees
    : {}

  // 传入基线（可选）：用于跨阶段累计（例如把 runner 已记的 record.budget 再传进来）。
  const prior = normalizeSpent(args.spent !== undefined ? args.spent : args.used)
  const runT0 = Date.now()
  // 本次调用自己的账本（不含 prior；返回给 runner 时不会被重复累加）。
  const budgetSpent = {
    modelCalls: 0,
    tokens: 0,
    elapsedMs: 0,
    timeoutMs: timeoutMs || 0,
  }
  const budgetState = {
    /** 累计已用 = 传入基线 + 本次调用累计；wallMs 用 Date.now() 差值（不依赖 usage.elapsedMs）。 */
    usedNow() {
      return {
        modelCalls: prior.modelCalls + budgetSpent.modelCalls,
        tokens: prior.tokens + budgetSpent.tokens,
        elapsedMs: prior.elapsedMs + (Date.now() - runT0),
      }
    },
  }

  // 入口 fail-closed：剩余额度 <= 0 时一个会话都不启动（历史入口检查的等价语义）。
  assertCanStartSession(budget, budgetState.usedNow(), 'runProbe entry')

  const labels = Array.isArray(args.labels) && args.labels.length > 0
    ? args.labels.slice(0, k)
    : (args.skipBase === true
      ? Object.keys(trees).slice(0, k)
      : ['base', ...Object.keys(trees)].slice(0, 1 + k))

  // ---- base ----
  // R5/P1-1：候选阶段传 skipBase=true 时不再重复探测 base（base 已在前一阶段探过）。
  // 历史行为：runner 先探 base 再调一次 labels=候选 的 runProbe，而 probe 每次都先跑 base，
  // 于是每个 run 都白烧一次 base 会话（0 候选时更明显：labels=[] 回退成 ['base']）。
  let baseRef = null
  if (args.skipBase !== true) {
    try {
      baseRef = await probeOne(ctx, args.substrate, {
        label: 'base',
        tree: args.baseTree || {},
        task: args.task,
        timeoutMs,
        budget,
        budgetSpent,
        budgetState,
        probeSpec,
      })
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e
      baseRef = failureRef({
        label: 'base',
        error: `probe-base threw: ${stringifyErr(e)}`,
      })
    }
  }

  // ---- candidates ----
  /** @type {Array<object>} */
  const candidates = []
  for (const lbl of labels) {
    if (lbl === 'base') continue
    if (candidates.length >= k) break
    const tree = trees[lbl]
    if (!tree) {
      candidates.push(failureRef({ label: lbl, error: 'no candidate tree' }))
      continue
    }
    try {
      const ref = await probeOne(ctx, args.substrate, {
        label: lbl,
        tree,
        task: args.task,
        timeoutMs,
        budget,
        budgetSpent,
        budgetState,
        probeSpec,
      })
      candidates.push(ref)
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e
      candidates.push(failureRef({ label: lbl, error: `probe-${lbl} threw: ${stringifyErr(e)}` }))
    }
  }

  budgetSpent.elapsedMs = Date.now() - runT0

  // 收尾检查（防御：无会话时也校验传入基线与墙钟累计；超限仍在整轮边界立即抛）
  assertWithinBudget(budget, budgetState.usedNow(), 'runProbe end')

  return {
    base: baseRef,
    candidates,
    budget: budgetSpent,
  }
}

/* ---------------------------- internals ---------------------------- */

/**
 * @param {object} ctx
 * @param {object} substrate
 * @param {{
 *   label: string,
 *   tree: Record<string,string>,
 *   task: object|string,
 *   timeoutMs?: number,
 *   budget: object,
 *   budgetSpent: { modelCalls: number, tokens: number, elapsedMs: number },
 *   budgetState: { usedNow: () => { modelCalls: number, tokens: number, elapsedMs: number } },
 * }} input
 * @returns {Promise<object>}
 */
async function probeOne(ctx, substrate, input) {
  const { label, tree, task, timeoutMs, budget, budgetSpent, budgetState, probeSpec } = input
  const runId = makeRunId(label)

  // ---- 会话启动前：拿剩余额度；remaining <= 0 → 不 materialize（不启动会话）----
  const usedBefore = budgetState.usedNow()
  assertCanStartSession(budget, usedBefore, sessionStartLabel(label))
  const remainingCalls = Number.isFinite(budget.modelCalls)
    ? budget.modelCalls - usedBefore.modelCalls
    : null

  let materialized = null
  let ok = false
  let error = ''
  let trajectory = ''
  let deliverable
  let toolErrors = []
  let usage = { modelCalls: 0, tokens: 0, elapsedMs: 0 }
  const t0 = Date.now()

  try {
    try {
      materialized = await substrate.materialize(ctx, { tree, label, runId, probeSpec })
    } catch (e) {
      return failureRef({ label, runId, error: `materialize threw: ${stringifyErr(e)}` })
    }

    try {
      /** @type {object} */
      const execOpts = { task, timeoutMs, budget, label }
      // 会话内硬停：把"剩余额度"作为该会话的 model-call cap（数量语义不变，值变精确）。
      if (remainingCalls !== null) execOpts.maxModelCalls = remainingCalls
      const out = await substrate.execute(ctx, materialized, execOpts)
      ok = !!(out && out.ok)
      error = (out && out.error) || ''
      trajectory = (out && typeof out.trajectory === 'string') ? out.trajectory : ''
      if (out && out.deliverable && typeof out.deliverable === 'object') {
        deliverable = out.deliverable
      }
      // R10：声明制输出契约判定（只作证据，不改 ok —— ok 仍由"有观察且无工具错误"决定）。
      // 观测（工具 stdout）必须符合契约；模型最终回答另记一份，便于诊断协议遵从度。
      if (probeSpec && probeSpec.kind === 'declared' && probeSpec.outputContract) {
        const contract = probeSpec.outputContract
        const observed = lastObservation(trajectory)
        const observation = observed == null ? null : validateOutputContract(observed, contract)
        const assistant = typeof (out && out.assistantText) === 'string' && out.assistantText.trim()
          ? validateOutputContract(out.assistantText, contract)
          : null
        deliverable = {
          ...(deliverable || {}),
          outputContract: {
            ok: Boolean(observation && observation.ok),
            lineRegex: contract.lineRegex,
            observation,
            assistant,
          },
        }
      }
      if (out && out.usage && typeof out.usage === 'object') {
        usage = { ...usage, ...out.usage }
      }
      if (out && Array.isArray(out.toolErrors) && out.toolErrors.length > 0) {
        toolErrors = out.toolErrors.slice(0, 5)
      }
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e
      ok = false
      error = `execute threw: ${stringifyErr(e)}`
      trajectory = trajectory || ''
    }
  } finally {
    try {
      if (materialized) await substrate.release(ctx, materialized)
    } catch { /* noop */ }
  }

  // ---- 会话返回：先记账，再检查累计；超限先记账后抛（证据保留）----
  usage.elapsedMs = usage.elapsedMs || (Date.now() - t0)
  budgetSpent.modelCalls += usage.modelCalls || 0
  budgetSpent.tokens += usage.tokens || 0
  budgetSpent.elapsedMs += usage.elapsedMs || 0
  assertWithinBudget(budget, budgetState.usedNow(), sessionAfterLabel(label))

  /** @type {RunRef} */
  const ref = {
    runId,
    label,
    sessionId: materialized && materialized.sessionId ? materialized.sessionId : '',
    ok,
    error: error || undefined,
    trajectory,
  }
  // 工具错误证据（R5/P0-3）：substrate.execute 在观测里发现 ENOENT/Error:/非零退出时，
  // ok=false 并带 toolErrors。这里透传进 RunRef，让 result.json 可复核失败原因。
  if (toolErrors.length > 0) ref.toolErrors = toolErrors
  if (deliverable) ref.deliverable = deliverable
  ref.usage = usage
  return ref
}

/**
 * 会话启动前闸门：remaining <= 0（calls 或 wallMs）→ BudgetExceededError，不启动会话。
 */
function sessionStartLabel(label) {
  return `runProbe before session ${label}`
}

/**
 * 会话返回后/收尾闸门：累计超限 → BudgetExceededError（used/limits 为累计值）。
 */
function sessionAfterLabel(label) {
  return `runProbe after session ${label}`
}

function failureRef({ label, runId, error }) {
  return {
    runId: runId || makeRunId(label || 'fail'),
    label: label || 'unknown',
    sessionId: '',
    ok: false,
    error: error || 'unknown failure',
    trajectory: '',
    usage: { modelCalls: 0, tokens: 0, elapsedMs: 0 },
  }
}

function lastObservation(trajectory) {
  let current = null
  let last = null
  const flush = () => {
    if (current && current.kind === 'observation') {
      const body = current.body.trim()
      if (body) last = body
    }
    current = null
  }
  for (const raw of String(trajectory || '').split(/\r?\n/)) {
    const m = /^\s*\[(OBSERVATION|ERROR|ACTION|META)\]\s?([\s\S]*)$/.exec(raw)
    if (m) {
      flush()
      current = { kind: m[1].toLowerCase(), body: m[2] || '' }
    } else if (current) {
      current.body += '\n' + raw
    }
  }
  flush()
  return last
}

function makeRunId(label) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').replace(/[TZ-]/g, '').slice(0, 14)
  const safe = String(label || 'x').replace(/[^a-z0-9_-]/gi, '_')
  return `r-${ts}-${safe}-1`
}

function mergeBudget(...candidates) {
  const out = {}
  for (const c of candidates) {
    if (c && typeof c === 'object') Object.assign(out, c)
  }
  return out
}

function stringifyErr(e) {
  if (!e) return 'unknown'
  if (typeof e === 'string') return e
  return `${e.name || 'Error'}: ${e.message || String(e)}`
}
