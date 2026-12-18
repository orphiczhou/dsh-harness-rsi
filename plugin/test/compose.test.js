// plugin/test/compose.test.js — compose.js 单测（0 网络，0 模型）。
//
// DoD：负例 ≥3（来自更广的 §约束）：缺 contrast、autoAdopt=true 仍 adopted:false、回归候选处理。

import test from 'node:test'
import assert from 'node:assert/strict'

import { compose } from '../src/compose.js'

/** base 树（含 systemprompt.md） */
function baseTree() {
  return {
    'systemprompt.md': '你是记账执行器。[[HARNESS=base]]',
    'scripts/summarize.js': 'console.log("Total: 105.25")',
  }
}

/** 一个"修复"候选：把 105.25 改成 85.15 */
function invariantTree() {
  return {
    ...baseTree(),
    'scripts/summarize.js': 'console.log("Total: 85.15")',
  }
}

/** 一个引入错误的候选：加 bug 行 */
function regressTree() {
  return {
    ...baseTree(),
    'scripts/summarize.js': 'throw new Error("nope")\nconsole.log("Total: 105.25")',
  }
}

test('compose: 有 fixed 无 regressions → 选 fixed-clean 候选（confidence=high）', async () => {
  const contrastOut = {
    steps: 2,
    fixed: [
      { step: 1, label: 'invariant', kind: 'value-fix', baseObservation: 'Total: 105.25', candidateObservation: 'Total: 85.15' },
    ],
    regressions: [],
    summary: 'fixed 1, regressions 0',
  }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'invariant', tree: invariantTree(), diff: { alwaysOnCharDelta: 0 } },
    ],
    contrast: contrastOut,
    cfg: {},
  })
  assert.equal(out.decision.label, 'invariant')
  assert.equal(out.decision.confidence, 'high')
  assert.ok(out.decision.why.includes('fixed 1') || out.decision.why.includes('1 fixed'))
  // evidence 必须引用具体观察（含 85.15 / 105.25）
  assert.ok(out.decision.evidence.includes('85.15'))
  assert.ok(out.decision.evidence.includes('105.25'))
  // successor 必须等于候选树
  assert.deepEqual(out.successor, invariantTree())
  // 安全：adopted 永远 false（红线 4）
  assert.equal(out.adopted, false)
  assert.equal(out.pendingApproval, true)
})

test('compose: 缺 contrast → 返回 base 决策（不抛错）', async () => {
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [{ label: 'invariant', tree: invariantTree(), diff: {} }],
    contrast: null,
    cfg: {},
  })
  assert.equal(out.decision.label, 'base')
  assert.equal(out.decision.confidence, 'low')
  assert.equal(out.successor, null)
  assert.equal(out.adopted, false)
  assert.equal(out.pendingApproval, true)
})

test('compose: cfg.autoAdopt=true 仍 adopted=false + pendingApproval=true（红线 4）', async () => {
  const contrastOut = {
    steps: 2,
    fixed: [
      { step: 1, label: 'invariant', kind: 'value-fix', baseObservation: 'Total: 105.25', candidateObservation: 'Total: 85.15' },
    ],
    regressions: [],
    summary: 'fixed',
  }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [{ label: 'invariant', tree: invariantTree(), diff: {} }],
    contrast: contrastOut,
    cfg: { autoAdopt: true },
  })
  assert.equal(out.adopted, false, 'adopted must be false even when cfg.autoAdopt=true')
  assert.equal(out.pendingApproval, true)
  assert.equal(out.autoAdoptRequested, true)
})

test('compose: 候选无 fixed 但有 regressions → 选 regressions 最少的（confidence=low）', async () => {
  const contrastOut = {
    steps: 3,
    fixed: [],
    regressions: [
      { step: 2, label: 'regress', kind: 'new-error', baseObservation: '(none)', candidateError: 'ReferenceError: nope' },
      { step: 3, label: 'regress', kind: 'new-error', baseObservation: '(none)', candidateError: 'TypeError: x' },
    ],
    summary: 'no fix',
  }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'regress', tree: regressTree(), diff: {} },
    ],
    contrast: contrastOut,
    cfg: {},
  })
  assert.equal(out.decision.label, 'regress')
  assert.equal(out.decision.confidence, 'low')
  // evidence 必须包含具体错误
  assert.ok(out.decision.evidence.includes('ReferenceError') || out.decision.evidence.includes('TypeError'))
})

test('compose: 无 fixed 无 regressions → 选 diff.alwaysOnCharDelta 绝对值最大的', async () => {
  const contrastOut = {
    steps: 1,
    fixed: [],
    regressions: [],
    summary: 'no signal',
  }
  const tiny = { ...baseTree(), 'guardrails.md': 'tiny' }
  const big = { ...baseTree(), 'guardrails.md': 'x'.repeat(800) }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'tiny', tree: tiny, diff: { alwaysOnCharDelta: 4 } },
      { label: 'big', tree: big, diff: { alwaysOnCharDelta: 800 } },
    ],
    contrast: contrastOut,
    cfg: {},
  })
  assert.equal(out.decision.label, 'big')
  assert.equal(out.decision.confidence, 'low')
  assert.ok(out.decision.evidence.includes('big'))
})

test('compose: decision.why 引用 contrast.summary 的具体行', async () => {
  const contrastOut = {
    steps: 2,
    fixed: [{ step: 1, label: 'invariant', kind: 'value-fix', baseObservation: 'Total: 105.25', candidateObservation: 'Total: 85.15' }],
    regressions: [],
    summary: 'base rounds: 1; candidates: 1\ncandidate \'invariant\': last success lines: "Total: 85.15"',
  }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [{ label: 'invariant', tree: invariantTree(), diff: {} }],
    contrast: contrastOut,
    cfg: {},
  })
  assert.ok(out.decision.why.includes('invariant') || out.decision.why.includes("'"))
  assert.ok(out.decision.why.includes('Total: 85.15') || out.decision.why.includes('85.15'))
})

test('compose: 多候选时选 fixed-clean 数最多且无 regressions 的', async () => {
  const contrastOut = {
    steps: 4,
    fixed: [
      { step: 1, label: 'inv1', kind: 'value-fix', baseObservation: 'A', candidateObservation: 'A2' },
      { step: 2, label: 'inv1', kind: 'value-fix', baseObservation: 'B', candidateObservation: 'B2' },
      { step: 3, label: 'inv2', kind: 'value-fix', baseObservation: 'C', candidateObservation: 'C2' },
    ],
    regressions: [
      { step: 4, label: 'inv2', kind: 'new-error', baseObservation: '(none)', candidateError: 'Error X' },
    ],
    summary: 'mixed',
  }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'inv1', tree: invariantTree(), diff: {} },
      { label: 'inv2', tree: baseTree(), diff: {} },
    ],
    contrast: contrastOut,
    cfg: {},
  })
  assert.equal(out.decision.label, 'inv1')
  assert.equal(out.decision.confidence, 'high')
})

/* ---------- R9/P0-1：只在已 probe 候选上决策 ---------- */

/** 真实 R8 真模环形状：invariant 有 SIGN_FIX + 2 个回归；domain 从未被 probe（0 回归）。 */
function realShapeContrast() {
  return {
    steps: 1,
    fixed: [
      {
        step: 1,
        label: 'invariant',
        kind: 'value-fix',
        changeClass: 'SIGN_FIX',
        baseObservation: 'Total: -0.00',
        candidateObservation: 'Total: 0.00',
        baseNumbers: ['-0.00'],
        candidateNumbers: ['0.00'],
      },
    ],
    regressions: [
      { step: 1, label: 'invariant', kind: 'new-error', baseObservation: '(none)', candidateError: 'Error: read denied' },
      { step: 2, label: 'invariant', kind: 'new-error', baseObservation: '(none)', candidateError: 'Error: read denied' },
    ],
    summary: "base rounds: 1 (label=base); candidates: 1\ncandidate 'invariant': rounds=3",
  }
}

test('compose: 未 probe 的候选（regressions=0）不得被选中——有 fix 的已探测候选优先', async () => {
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'invariant', tree: invariantTree(), diff: { alwaysOnCharDelta: 8 } },
      { label: 'domain', tree: regressTree(), diff: { alwaysOnCharDelta: 1014 } },
    ],
    probedLabels: ['invariant'],
    contrast: realShapeContrast(),
    cfg: {},
  })
  assert.equal(out.decision.label, 'invariant')
  // 有 fix 且有观察 → 不得 low（有回归代价 → medium；clean → high）
  assert.equal(out.decision.confidence, 'medium')
  assert.ok(out.decision.why.includes('OBSERVATION'))
  assert.ok(out.decision.why.includes('-0.00'))
  assert.ok(out.decision.evidence.includes('cost'), `regressions must be listed as cost: ${out.decision.evidence}`)
  // 未探测候选只作未评估记录
  assert.deepEqual(out.decision.excluded, [{ label: 'domain', reason: 'not-probed' }])
  assert.ok(!out.decision.why.includes("chose 'domain'"))
})

test('compose: probedLabels=[] → 保持 base（一个候选都没探测过时绝不选候选）', async () => {
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'invariant', tree: invariantTree(), diff: {} },
      { label: 'domain', tree: regressTree(), diff: {} },
    ],
    probedLabels: [],
    contrast: realShapeContrast(),
    cfg: {},
  })
  assert.equal(out.decision.label, 'base')
  assert.equal(out.successor, null)
  assert.equal(out.decision.evaluatedLabels.length, 0)
  assert.equal(out.decision.excluded.length, 2)
})

test('compose: 缺 probedLabels 时用 contrast.perCandidate 限定候选（未探测候选不参与）', async () => {
  const contrastOut = {
    ...realShapeContrast(),
    // contrast 只可能包含被探测候选的轨迹 → 用它反推探测集合
    perCandidate: { invariant: { stepsMatched: 1, errors: 2, observations: 1, denials: 2, ok: false } },
  }
  const out = await compose({}, {
    baseTree: baseTree(),
    candidates: [
      { label: 'invariant', tree: invariantTree(), diff: {} },
      { label: 'domain', tree: regressTree(), diff: { alwaysOnCharDelta: 5000 } },
    ],
    contrast: contrastOut,
    cfg: {},
  })
  assert.equal(out.decision.label, 'invariant')
  assert.deepEqual(out.decision.excluded.map((x) => x.label), ['domain'])
})

test('compose: 有 fix + 0 regressions → confidence=high；有 fix + regressions → medium（不 low）', async () => {
  const clean = realShapeContrast()
  clean.regressions = []
  const outClean = await compose({}, {
    baseTree: baseTree(),
    candidates: [{ label: 'invariant', tree: invariantTree(), diff: {} }],
    probedLabels: ['invariant'],
    contrast: clean,
    cfg: {},
  })
  assert.equal(outClean.decision.label, 'invariant')
  assert.equal(outClean.decision.confidence, 'high')
  const outCost = await compose({}, {
    baseTree: baseTree(),
    candidates: [{ label: 'invariant', tree: invariantTree(), diff: {} }],
    probedLabels: ['invariant'],
    contrast: realShapeContrast(),
    cfg: {},
  })
  assert.equal(outCost.decision.confidence, 'medium')
})

test('compose: 抛错 → 传入 args=null', async () => {
  await assert.rejects(() => compose({}, null), /args is required/)
})