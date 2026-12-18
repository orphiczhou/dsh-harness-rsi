// plugin/test/judge-consumption.test.js — R13/P1-5：compose/reflect 消费 judge verdict（0 模型）。
//
// 验收（loop A/B round-9 §5 P1-5）：
//   - judge 启用时 `decision.evidence` 引用 verdict + **两端 OBSERVATION**；
//   - judge 禁用（缺省）时 `label/confidence/why/evidence` 与当前**逐字一致**（此处用基线字符串钉住）；
//   - **R9 负控**：judge 对**未 probe** 候选的 verdict 一律忽略（不改选、不进 evidence 的 verdict 行）；
//   - `reflect` 负控：`fixed>0` 时 lesson 不得含 "did not fix"；judge 只进 evidence，不改 cue/lesson。
import test from 'node:test'
import assert from 'node:assert/strict'

import { contrast } from '../src/contrast.js'
import { compose } from '../src/compose.js'
import { reflect } from '../src/reflect.js'

const BASE = [
  '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"tasks/t05/ledger.csv"}',
  '[OBSERVATION] Total: -0.00',
].join('\n')
const CAND = [
  '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"tasks/t05/ledger.csv"}',
  '[OBSERVATION] Total: 0.00',
].join('\n')

function makeContrast() {
  return contrast({ base: { label: 'base', trajectory: BASE }, candidates: [{ label: 'invariant', trajectory: CAND, ok: true }] })
}

const FIX_LINE = 'step 1 [value-fix:SIGN_FIX]: base OBSERVATION "Total: -0.00" -> invariant OBSERVATION "Total: 0.00" (numbers ["-0.00"] -> ["0.00"])'
const EXPECTED_WHY = `chose 'invariant' based on 1 fixed vs 0 regressions across 1 base steps\n`
  + 'summary: base rounds: 1 (label=base); candidates: 1\n'
  + `- ${FIX_LINE}`
const EXPECTED_EVIDENCE = `${FIX_LINE}\nnot evaluated (never probed, excluded from selection): domain`

function composeArgs(judge) {
  return {
    baseTree: {},
    candidates: [{ label: 'invariant', tree: {}, diff: {} }, { label: 'domain', tree: {}, diff: {} }],
    probedLabels: ['invariant'],
    unprobedCandidates: [{ label: 'domain', reason: 'not-probed' }],
    contrast: makeContrast(),
    ...(judge ? { judge } : {}),
    cfg: {},
  }
}

/* -------------------- judge 缺省：逐字一致（R9/默认路径负控） -------------------- */

test('compose: judge 缺省 → label/confidence/why/evidence 与基线逐字一致（无 judge 字段）', async () => {
  const out = await compose({}, composeArgs(undefined))
  assert.equal(out.decision.label, 'invariant')
  assert.equal(out.decision.confidence, 'high')
  assert.equal(out.decision.why, EXPECTED_WHY)
  assert.equal(out.decision.evidence, EXPECTED_EVIDENCE)
  assert.equal('judge' in out.decision, false, 'judge disabled must not add a judge field')
  assert.deepEqual(out.decision.excluded, [{ label: 'domain', reason: 'not-probed' }])
})

test('reflect: judge 缺省 → cue/lesson/evidence 不出现 judge；fixed>0 lesson 不含 "did not fix"', async () => {
  const c = makeContrast()
  const composeOut = await compose({}, composeArgs(undefined))
  const r = await reflect({ task: 't', decision: composeOut.decision, contrast: c, mode: 'deterministic' })
  assert.equal(r.status, 'experience')
  assert.equal(r.experience.cue, "task: t → proposed harness 'invariant'")
  assert.equal(r.experience.lesson, "harness 'invariant' fixed 1 observation issue(s) (SIGN_FIX) with no regressions observed")
  assert.ok(!/did not fix/.test(r.experience.lesson))
  assert.ok(!/judge/.test(r.experience.evidence), r.experience.evidence)
})

/* -------------------- judge 启用：证据引用 verdict + 两端 OBSERVATION -------------------- */

test('compose: judge 启用且与选择一致 → evidence 引用 verdict + 两端 OBSERVATION；选择不变', async () => {
  const judge = {
    degraded: false,
    verdicts: [{ label: 'invariant', better: true, why: 'negative zero normalized', evidence: 'Total: 0.00' }],
  }
  const out = await compose({}, composeArgs(judge))
  assert.equal(out.decision.label, 'invariant')
  assert.equal(out.decision.confidence, 'high')
  assert.match(out.decision.evidence, /judge verdict \[invariant\]: better=true — "negative zero normalized"/)
  assert.ok(out.decision.evidence.includes('base OBSERVATION "Total: -0.00" -> invariant OBSERVATION "Total: 0.00"'),
    out.decision.evidence)
  assert.equal(out.decision.judge.agreesWithSelection, true)
  assert.deepEqual(out.decision.judge.accepted, ['invariant'])
  // 选择权威不变：核心证据行仍在最前，judge 行是追加的证据
  assert.ok(out.decision.evidence.startsWith(FIX_LINE), out.decision.evidence)
})

test('compose: judge 对未 probe 候选的 verdict → 忽略（R9 负控：不改选、不出 verdict 行）', async () => {
  const judge = {
    degraded: false,
    verdicts: [{ label: 'domain', better: true, why: 'looks cleaner', evidence: '' }],
  }
  const out = await compose({}, composeArgs(judge))
  assert.equal(out.decision.label, 'invariant', 'judge must not override selection with an unprobed candidate')
  assert.ok(out.decision.evidence.includes('judge verdict(s) ignored (candidate not probed, R9): domain'), out.decision.evidence)
  assert.ok(!out.decision.evidence.includes('judge verdict [domain]'), out.decision.evidence)
  assert.deepEqual(out.decision.judge.ignored, ['domain'])
  assert.equal(out.decision.judge.agreesWithSelection, null)
})

test('compose: judge 偏好别的**已 probe**候选 → 只记 advisory，不改选（R9 负控）', async () => {
  const c = makeContrast()
  const judge = {
    degraded: false,
    verdicts: [{ label: 'domain', better: true, why: 'x', evidence: 'y' }],
  }
  // 两个候选都 probe（eligible 含 domain），但 deterministic 选择器仍选有 fix 的 invariant
  const out = await compose({}, {
    baseTree: {},
    candidates: [{ label: 'invariant', tree: {}, diff: {} }, { label: 'domain', tree: {}, diff: {} }],
    probedLabels: ['invariant', 'domain'],
    contrast: c,
    judge,
    cfg: {},
  })
  assert.equal(out.decision.label, 'invariant')
  assert.ok(out.decision.evidence.includes("judge preferred 'domain' over chosen 'invariant' (advisory only"), out.decision.evidence)
  assert.equal(out.decision.judge.agreesWithSelection, false)
})

test('compose: judge degraded → 一行 degraded 说明，选择不变（不阻塞）', async () => {
  const out = await compose({}, composeArgs({ degraded: true, verdicts: [], reason: 'structured output invalid' }))
  assert.equal(out.decision.label, 'invariant')
  assert.ok(out.decision.evidence.includes('judge: degraded (no structured verdicts: structured output invalid)'), out.decision.evidence)
  assert.equal(out.decision.judge.degraded, true)
})

/* -------------------- reflect 消费 judge -------------------- */

test('reflect: judge 启用 → evidence 引用 verdict + 两端 OBSERVATION；cue/lesson 与 fixed 一致', async () => {
  const c = makeContrast()
  const judge = {
    degraded: false,
    verdicts: [{ label: 'invariant', better: true, why: 'negative zero normalized', evidence: 'Total: 0.00' }],
  }
  const composeOut = await compose({}, composeArgs(judge))
  const r = await reflect({ task: 't', decision: composeOut.decision, contrast: c, judge, mode: 'deterministic' })
  assert.equal(r.status, 'experience')
  assert.ok(r.experience.evidence.includes('judge verdict [invariant]: better=true — "negative zero normalized"'), r.experience.evidence)
  assert.ok(r.experience.evidence.includes('base OBSERVATION "Total: -0.00" -> invariant OBSERVATION "Total: 0.00"'), r.experience.evidence)
  // cue/lesson 不因 judge 改变；fixed>0 不得出现 "did not fix"（R9 回归负控）
  assert.equal(r.experience.cue, "task: t → proposed harness 'invariant'")
  assert.equal(r.experience.lesson, "harness 'invariant' fixed 1 observation issue(s) (SIGN_FIX) with no regressions observed")
  assert.ok(!/did not fix/.test(r.experience.lesson))
})

test('reflect: judge degraded → evidence 一行说明，不阻塞经验产出', async () => {
  const c = makeContrast()
  const composeOut = await compose({}, composeArgs(undefined))
  const r = await reflect({
    task: 't', decision: composeOut.decision, contrast: c,
    judge: { degraded: true, verdicts: [], reason: 'no structured verdicts' }, mode: 'deterministic',
  })
  assert.equal(r.status, 'experience')
  assert.ok(r.experience.evidence.includes('judge: degraded'), r.experience.evidence)
  assert.ok(!/did not fix/.test(r.experience.lesson))
})
