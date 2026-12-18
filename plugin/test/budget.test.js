// plugin/test/budget.test.js — 预算**每会话硬停**单测（审计 PARTIAL #29 修复的验收）。
//
// 验收点：
//   ① remaining=0 → 不启动会话（假 substrate 断言 materialize 未被调用）；
//   ② 第一会话用掉 N 后，第二会话收到的 maxModelCalls = 剩余值；
//   ③ 累计超限抛 budget.js 的 BudgetExceededError 且 used/limits 正确（先记账后抛）；
//   ④ wallMs 剩余为 0 不启动会话。
// 另含：未传 budget 的向后兼容、proposer 编辑器会话的启动前闸门、错误类同一性（runner instanceof）。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BudgetExceededError,
  normalizeSpent,
  assertCanStartSession,
} from '../src/budget.js'
import { runProbe, BudgetExceededError as ProbeBudgetError } from '../src/probe.js'
import { propose } from '../src/proposer.js'

const BASE_TREE = { 'systemprompt.md': 'base' }
const CANDIDATE_TREES = { invariant: { 'systemprompt.md': 'fixed' } }

/**
 * 假 substrate：记录 materialize/execute 次数与每次 execute 的参数。
 * usageByLabel 可按会话 label 覆盖返回的 usage（模拟"这个会话烧了多少"）。
 */
function makeSubstrate({ usageByLabel = {} } = {}) {
  const state = { materialized: [], executed: [], execOpts: [], released: 0 }
  const substrate = {
    async materialize(_ctx, { tree, label }) {
      if (!tree || typeof tree !== 'object') throw new Error('materialize: tree required')
      state.materialized.push(label)
      return { sessionId: `sess-${label}`, label, agent: {} }
    },
    async execute(_ctx, materialized, opts) {
      state.executed.push(materialized.label)
      state.execOpts.push(opts)
      const extra = usageByLabel[materialized.label] || {}
      return {
        ok: true,
        trajectory: '[OBSERVATION] ok',
        usage: { modelCalls: 1, tokens: 100, elapsedMs: 5, ...extra },
      }
    },
    async release() { state.released += 1 },
  }
  return { substrate, state }
}

const runArgs = (substrate, extra = {}) => ({
  baseTree: BASE_TREE,
  candidateTrees: CANDIDATE_TREES,
  task: 't',
  k: 2,
  labels: ['base', 'invariant'],
  substrate,
  ...extra,
})

async function rejection(promise) {
  try { await promise } catch (e) { return e }
  return null
}

/* ---------------- ① remaining=0 不启动会话 ---------------- */

test('remaining=0（入口）：runProbe 直接抛 BudgetExceededError，一个会话都不启动', async () => {
  const { substrate, state } = makeSubstrate()
  const err = await rejection(runProbe({}, runArgs(substrate, { budget: { modelCalls: 0 } })))

  assert.ok(err instanceof BudgetExceededError)
  assert.equal(err.code, 'BUDGET_EXCEEDED')
  assert.equal(err.used.modelCalls, 0)
  assert.equal(err.limits.modelCalls, 0)
  assert.equal(state.materialized.length, 0, 'materialize 不得被调用（会话未启动）')
  assert.equal(state.executed.length, 0)
})

test('remaining=0（第一会话用尽后）：第二会话不启动（materialize 只发生 1 次）', async () => {
  const { substrate, state } = makeSubstrate({
    usageByLabel: { base: { modelCalls: 1, tokens: 10 } },
  })
  const err = await rejection(runProbe({}, runArgs(substrate, { budget: { modelCalls: 1 } })))

  assert.ok(err instanceof BudgetExceededError)
  assert.equal(err.used.modelCalls, 1)
  assert.equal(err.limits.modelCalls, 1)
  assert.deepEqual(state.materialized, ['base'])
  assert.equal(state.executed.length, 1)
})

/* ---------------- ② 第二会话收到剩余额度 ---------------- */

test('第二会话收到的 maxModelCalls = 剩余额度（limit - 已用）', async () => {
  const { substrate, state } = makeSubstrate({
    usageByLabel: { base: { modelCalls: 1 }, invariant: { modelCalls: 1 } },
  })
  const out = await runProbe({}, runArgs(substrate, {
    budget: { modelCalls: 3, tokens: 300000, wallMs: 900000, timeoutMs: 1234 },
  }))

  assert.equal(out.candidates.length, 1)
  assert.equal(state.execOpts.length, 2, 'base + 1 候选各一次会话')
  // base 会话：剩余 3
  assert.equal(state.execOpts[0].label, 'base')
  assert.equal(state.execOpts[0].maxModelCalls, 3)
  // 候选会话：base 用掉 1 后剩余 2
  assert.equal(state.execOpts[1].label, 'invariant')
  assert.equal(state.execOpts[1].maxModelCalls, 2)
  // 现有 timeoutMs 继续透传
  assert.equal(state.execOpts[0].timeoutMs, 1234)
  assert.equal(out.budget.modelCalls, 2)
})

/* ---------------- ③ 累计超限：先记账后抛 ---------------- */

test('会话返回累计超 modelCalls：先记账后抛 BudgetExceededError（used/limits 正确）', async () => {
  const { substrate, state } = makeSubstrate({
    usageByLabel: { base: { modelCalls: 2, tokens: 50 } },
  })
  const err = await rejection(runProbe({}, runArgs(substrate, { budget: { modelCalls: 1 } })))

  assert.ok(err instanceof BudgetExceededError)
  assert.match(err.message, /modelCalls 2 > 1/)
  assert.equal(err.used.modelCalls, 2, '超出后的调用数必须留在证据里')
  assert.equal(err.used.tokens, 50)
  assert.equal(err.limits.modelCalls, 1)
  assert.equal(err.meta.spent.modelCalls, 2, '先记账后抛：meta.spent 保留账本')
  assert.equal(state.materialized.length, 1, '越线后不得再启动后续会话')
})

test('tokens 超限在**会话边界**立即抛（不等 run 结束）', async () => {
  const { substrate, state } = makeSubstrate({
    usageByLabel: { base: { modelCalls: 1, tokens: 101 } },
  })
  const err = await rejection(runProbe({}, runArgs(substrate, {
    budget: { modelCalls: 8, tokens: 100 },
  })))

  assert.ok(err instanceof BudgetExceededError)
  assert.match(err.message, /tokens 101 > 100/)
  assert.equal(err.used.tokens, 101)
  assert.equal(err.limits.tokens, 100)
  // base 会话跑完即停：候选会话没有被启动
  assert.deepEqual(state.materialized, ['base'])
  assert.equal(state.executed.length, 1)
})

/* ---------------- ④ wallMs 剩余为 0 不启动 ---------------- */

test('wallMs 剩余=0：不启动会话（elapsed 由传入 spent 提供）', async () => {
  const { substrate, state } = makeSubstrate()
  const err = await rejection(runProbe({}, runArgs(substrate, {
    budget: { modelCalls: 8, wallMs: 5000 },
    spent: { modelCalls: 0, tokens: 0, elapsedMs: 5000 },
  })))

  assert.ok(err instanceof BudgetExceededError)
  assert.match(err.message, /wallMs remaining .* <= 0/)
  assert.ok(err.used.elapsedMs >= 5000)
  assert.equal(err.limits.wallMs, 5000)
  assert.equal(state.materialized.length, 0)
})

/* ---------------- 向后兼容 / 共享闸门 / 错误类同一性 ---------------- */

test('未传 budget：行为不变（无 calls 限制；execute 不收 maxModelCalls）', async () => {
  const { substrate, state } = makeSubstrate()
  const out = await runProbe({}, runArgs(substrate))

  assert.equal(out.base.ok, true)
  assert.equal(out.candidates.length, 1)
  for (const opts of state.execOpts) {
    assert.equal(opts.maxModelCalls, undefined, '无 budget 时不得注入 maxModelCalls')
  }
  assert.equal(out.budget.modelCalls, 2)
})

test('proposer real 模式：remaining<=0 不启动编辑器会话（ctx.agents.create 未被调用）', async () => {
  let createCalls = 0
  const ctx = {
    agents: {
      create: async () => { createCalls += 1; throw new Error('editor session must not start') },
    },
  }
  const err = await rejection(propose({
    mode: 'real',
    ctx,
    task: 't',
    baseTree: BASE_TREE,
    budget: { modelCalls: 0 },
  }))
  assert.ok(err instanceof BudgetExceededError)
  assert.equal(err.limits.modelCalls, 0)
  assert.equal(createCalls, 0, 'remaining<=0 时不得 materialize 编辑器会话')

  // 传入 spent 基线时 remaining = limit - spent
  const err2 = await rejection(propose({
    mode: 'real',
    ctx,
    task: 't',
    baseTree: BASE_TREE,
    budget: { modelCalls: 2 },
    spent: { modelCalls: 2, tokens: 0, elapsedMs: 0 },
  }))
  assert.ok(err2 instanceof BudgetExceededError)
  assert.equal(err2.used.modelCalls, 2)
  assert.equal(err2.limits.modelCalls, 2)
  assert.equal(createCalls, 0)

  // tokens 基线已超：同样不启动会话（tokens 无法会话内实时拦，只能拒绝再开新会话）
  const err3 = await rejection(propose({
    mode: 'real',
    ctx,
    task: 't',
    baseTree: BASE_TREE,
    budget: { tokens: 100 },
    spent: { modelCalls: 0, tokens: 101, elapsedMs: 0 },
  }))
  assert.ok(err3 instanceof BudgetExceededError)
  assert.equal(err3.used.tokens, 101)
  assert.equal(err3.limits.tokens, 100)
  assert.equal(createCalls, 0)
})

test('BudgetExceededError 与 budget.js 同一个类（runner.js 的 instanceof 分支可识别）', () => {
  assert.equal(ProbeBudgetError, BudgetExceededError)
  const e = new BudgetExceededError('x', { used: { modelCalls: 9 }, limits: { modelCalls: 8 } })
  assert.equal(e.name, 'BudgetExceededError')
  assert.equal(e.code, 'BUDGET_EXCEEDED')
  assert.equal(e.used.modelCalls, 9)
  assert.equal(e.limits.modelCalls, 8)
})

test('共享闸门 helpers：normalizeSpent / assertCanStartSession 口径', () => {
  assert.deepEqual(normalizeSpent({ calls: 3, tokens: 7, wallMs: 9 }), { modelCalls: 3, tokens: 7, elapsedMs: 9 })
  assert.deepEqual(normalizeSpent(null), { modelCalls: 0, tokens: 0, elapsedMs: 0 })

  // 无上限不抛
  assert.doesNotThrow(() => assertCanStartSession({}, { modelCalls: 100, tokens: 100, elapsedMs: 100 }))
  // calls 剩余==0 → 抛
  assert.throws(
    () => assertCanStartSession({ modelCalls: 2 }, { modelCalls: 2, tokens: 0, elapsedMs: 0 }),
    (e) => e instanceof BudgetExceededError && e.used.modelCalls === 2 && e.limits.modelCalls === 2,
  )
  // wallMs 剩余==0 → 抛
  assert.throws(
    () => assertCanStartSession({ wallMs: 100 }, { modelCalls: 0, tokens: 0, elapsedMs: 100 }),
    (e) => e instanceof BudgetExceededError && e.limits.wallMs === 100,
  )
})
