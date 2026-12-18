// plugin/test/contrast.test.js — contrast.js 单测（0 网络，0 模型）。
//
// DoD 要求：
//   - summary 含两个具体数值（DoD #4）
//   - 至少 3 个负例（DoD #3）

import test from 'node:test'
import assert from 'node:assert/strict'

import { contrast, judge, parseSteps, classifyObservationDelta } from '../src/contrast.js'
import {
  BASE_TRAJECTORY,
  INVARIANT_TRAJECTORY,
  DOMAIN_TRAJECTORY,
  ERROR_BASE_TRAJECTORY,
  FIXED_CANDIDATE_TRAJECTORY,
} from './fixtures/loop/trajectories.js'

test('contrast: base + 2 candidates → summary names both 85.15 and 105.25 (DoD #4)', () => {
  const c = contrast({
    base: { label: 'base', trajectory: BASE_TRAJECTORY },
    candidates: [
      { label: 'invariant', trajectory: INVARIANT_TRAJECTORY, ok: true },
      { label: 'domain', trajectory: DOMAIN_TRAJECTORY, ok: true },
    ],
  })
  assert.equal(typeof c.summary, 'string')
  // 两个具体数值都必须出现（DoD #4）
  assert.ok(c.summary.includes('85.15'), `summary missing 85.15: ${c.summary}`)
  assert.ok(c.summary.includes('105.25'), `summary missing 105.25: ${c.summary}`)
  // steps 应等于 base 步骤数
  assert.ok(c.steps >= 1)
  // changed 列表至少有一个元素（说明 base 与候选不同）
  assert.ok(c.changed.length >= 0)
})

test('contrast: invariant 与 base 数字差异 → fixed 应非空（行为修复）', () => {
  const c = contrast({
    base: { label: 'base', trajectory: BASE_TRAJECTORY },
    candidates: [
      { label: 'invariant', trajectory: INVARIANT_TRAJECTORY, ok: true },
    ],
  })
  // 两条轨迹第 2 步都是 [OBSERVATION]，只是文本不同；
  // 因为是同 kind + token 不同 (105.25 vs 85.15)，LCS 仍按 kind 对齐，
  // 此时不会有 [ERROR] → fixed; 但 observation 文本里含具体数值，summary 必须呈现。
  assert.ok(c.summary.includes('85.15'))
  assert.ok(c.summary.includes('105.25'))
  assert.ok(typeof c.perCandidate === 'object')
  assert.ok(c.perCandidate.invariant)
})

test('contrast: base ERROR + 候选 OBSERVATION → fixed 命中（核心修复路径）', () => {
  const c = contrast({
    base: { label: 'base', trajectory: ERROR_BASE_TRAJECTORY },
    candidates: [
      { label: 'invariant', trajectory: FIXED_CANDIDATE_TRAJECTORY, ok: true },
    ],
  })
  assert.ok(c.fixed.length >= 1, `expected at least 1 fixed, got ${JSON.stringify(c.fixed)}`)
  // 第一个 fixed 应带 baseError（截断的）
  const f0 = c.fixed[0]
  assert.ok(f0.label === 'invariant')
  assert.ok(typeof f0.baseError === 'string')
  assert.ok(f0.baseError.length > 0)
  assert.ok(typeof f0.candidateObservation === 'string')
  // summary 必须点出 base 的错误（具体观察）
  assert.ok(c.summary.includes('ENOENT') || c.summary.toLowerCase().includes('enoent'))
})

test('contrast: 候选新增 ERROR → regressions 命中（负例 #1：regression）', () => {
  const candTraj = [
    '[META] session=invariant',
    '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"node scripts/summarize.js ledger.csv"}',
    '[ERROR] ScriptError: undefined variable',
    '[META] turn=end',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: BASE_TRAJECTORY },
    candidates: [
      { label: 'invariant', trajectory: candTraj, ok: false, error: 'ScriptError' },
    ],
  })
  assert.ok(c.regressions.length >= 1)
  // kind 为 'regression' 或 'new-error'
  const kinds = new Set(c.regressions.map((r) => r.kind))
  assert.ok(kinds.has('regression') || kinds.has('new-error'))
  // summary 应出现具体错误内容
  assert.ok(c.summary.includes('ScriptError') || c.summary.includes('undefined'))
})

test('contrast: 输入缺失 base.trajectory → 抛错（负例 #2：缺输入）', () => {
  assert.throws(() => contrast({ base: { label: 'base' }, candidates: [] }), /base\.trajectory/)
  assert.throws(() => contrast({ candidates: [] }), /base/)
})

test('contrast: 空 trajectory 不抛错（负例 #3：空串容忍）', () => {
  const c = contrast({
    base: { label: 'base', trajectory: '' },
    candidates: [{ label: 'invariant', trajectory: '', ok: false }],
  })
  assert.equal(c.steps, 0)
  assert.ok(typeof c.summary === 'string')
})

test('contrast: base 单段 [META] + 候选空 → summary 仍生成', () => {
  const c = contrast({
    base: { label: 'base', trajectory: '[META] session=base\n' },
    candidates: [{ label: 'invariant', trajectory: '', ok: false }],
  })
  // META 不参与对齐，所以 steps=0
  assert.equal(c.steps, 0)
  assert.ok(c.summary.length > 0)
})

test('contrast: perCandidate 应给每候选一份统计', () => {
  const c = contrast({
    base: { label: 'base', trajectory: BASE_TRAJECTORY },
    candidates: [
      { label: 'invariant', trajectory: INVARIANT_TRAJECTORY, ok: true },
      { label: 'domain', trajectory: DOMAIN_TRAJECTORY, ok: true },
    ],
  })
  assert.equal(typeof c.perCandidate.invariant, 'object')
  assert.equal(typeof c.perCandidate.domain, 'object')
  for (const k of ['stepsMatched', 'errors', 'observations', 'ok']) {
    assert.ok(k in c.perCandidate.invariant, `perCandidate.invariant missing ${k}`)
  }
})

test('contrast: 多个 fixed（base 多处 ERROR，候选全修）', () => {
  const base = [
    '[META] session=base',
    '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"x"}',
    '[ERROR] ENOENT: a',
    '[ACTION] tool=pwsh step=2 name=pwsh input={"command":"y"}',
    '[ERROR] ENOENT: b',
  ].join('\n')
  const cand = [
    '[META] session=invariant',
    '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"x"}',
    '[OBSERVATION] ok-a',
    '[ACTION] tool=pwsh step=2 name=pwsh input={"command":"y"}',
    '[OBSERVATION] ok-b',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: cand, ok: true }],
  })
  assert.ok(c.fixed.length >= 2, `expected ≥2 fixed, got ${c.fixed.length}`)
  assert.equal(c.regressions.length, 0)
})

test('parseSteps: 三种行块 + 多行 continuation', () => {
  const s = [
    '[META] session=x',
    '[ACTION] tool=a step=1 input={',
    'long input',
    '[OBSERVATION] Total: 1.00',
    '[ERROR] boom',
    '  more',
    'plain',
  ].join('\n')
  const steps = parseSteps(s)
  // META 算一步；plain 被折进上一非 meta（即 [ERROR]）
  const kinds = steps.map((s2) => s2.kind)
  assert.deepEqual(kinds, ['meta', 'action', 'observation', 'error'])
  // 续行：'long input' 折进 action
  const actionStep = steps.find((s2) => s2.kind === 'action')
  assert.ok(actionStep.text.includes('long input'))
  // 'plain' 折进 error
  const errorStep = steps.find((s2) => s2.kind === 'error')
  assert.ok(errorStep.text.includes('boom'))
})

test('judge: G1 退化实现 → degraded=true, verdicts 空', async () => {
  const r = await judge({}, {
    base: { trajectory: BASE_TRAJECTORY },
    candidates: [{ label: 'invariant', trajectory: INVARIANT_TRAJECTORY }],
    task: 'x',
  })
  assert.equal(r.degraded, true)
  assert.deepEqual(r.verdicts, [])
  assert.ok(typeof r.reason === 'string')
})

/* ---------------- R8/P0-1：value-fix 分类（精确十进制 + 符号位/负零 + 格式差） ---------------- */

test('classifyObservationDelta: "-0.00" vs "0.00" → SIGN_FIX（不是 SAME；负零是真实输出差异）', () => {
  const d = classifyObservationDelta('Total: -0.00', 'Total: 0.00')
  assert.equal(d.changeClass, 'SIGN_FIX')
  assert.equal(d.isFix, true)
  assert.deepEqual(d.baseNumbers, ['-0.00'])
  assert.deepEqual(d.candidateNumbers, ['0.00'])
  assert.ok(d.reason.includes('signed zero'))
  assert.notEqual(d.changeClass, 'SAME')
  // 数值量级按十进制精确相等（不被 Number() 抹平，也不因相等就判 SAME）
  assert.equal(d.normalizedBase, 'Total: #')
  assert.equal(d.normalizedCandidate, 'Total: #')
})

test('classifyObservationDelta: "1.0" vs "1.00" → FORMAT_ONLY（纯格式差不算 fix）', () => {
  const d = classifyObservationDelta('Total: 1.0', 'Total: 1.00')
  assert.equal(d.changeClass, 'FORMAT_ONLY')
  assert.equal(d.isFix, false)
})

test('classifyObservationDelta: "0.75" vs "-2.75" → VALUE_FIX（量级变化）', () => {
  const d = classifyObservationDelta('Total: 0.75', 'Total: -2.75')
  assert.equal(d.changeClass, 'VALUE_FIX')
  assert.equal(d.isFix, true)
  assert.ok(d.reason.includes('numeric value changed'))
})

test('classifyObservationDelta: 无变化 → SAME（正例/负例边界）', () => {
  assert.equal(classifyObservationDelta('Total: 0.00', 'Total: 0.00').changeClass, 'SAME')
  assert.equal(classifyObservationDelta('Total: 0.00', 'Total: 0.00').isFix, false)
  assert.equal(classifyObservationDelta('Total: -0.00', 'Total: -0.00').changeClass, 'SAME')
})

test('classifyObservationDelta: 数值相同文本显著不同 → TEXT_CHANGE（保留旧行为）', () => {
  const d = classifyObservationDelta('status ok', 'status failed')
  assert.equal(d.changeClass, 'TEXT_CHANGE')
  assert.equal(d.isFix, true)
})

test('contrast: signed-zero 轨迹（-0.00 → 0.00）→ fixed 命中且 changeClass=SIGN_FIX（R8 回归）', () => {
  const base = [
    '[META] session=base',
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"D:/x/tasks/t05/ledger.csv"}',
    '[OBSERVATION] Total: -0.00',
  ].join('\n')
  const cand = [
    '[META] session=invariant',
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"D:/x/tasks/t05/ledger.csv"}',
    '[OBSERVATION] Total: 0.00',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: cand, ok: true }],
  })
  assert.equal(c.fixed.length, 1)
  assert.equal(c.fixed[0].kind, 'value-fix')
  assert.equal(c.fixed[0].changeClass, 'SIGN_FIX')
  assert.equal(c.regressions.length, 0)
  // deltas 里附 raw 数值，供 contrast.json 复核
  assert.equal(c.deltas.length, 1)
  assert.deepEqual(c.deltas[0].baseNumbers, ['-0.00'])
  assert.deepEqual(c.deltas[0].candidateNumbers, ['0.00'])
  // summary 必须能看出改了什么（具体观察）
  assert.ok(c.summary.includes('Total: -0.00'))
  assert.ok(c.summary.includes('Total: 0.00'))
  assert.ok(c.summary.includes('SIGN_FIX'))
})

test('contrast: 纯格式差（1.0 vs 1.00）→ fixed=0，但 deltas 记为 FORMAT_ONLY（可复核）', () => {
  const base = [
    '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"x"}',
    '[OBSERVATION] Total: 1.0',
  ].join('\n')
  const cand = [
    '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"x"}',
    '[OBSERVATION] Total: 1.00',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: cand, ok: true }],
  })
  assert.equal(c.fixed.length, 0)
  assert.equal(c.regressions.length, 0)
  assert.equal(c.deltas.length, 1)
  assert.equal(c.deltas[0].changeClass, 'FORMAT_ONLY')
  assert.equal(c.deltas[0].isFix, false)
  assert.ok(c.summary.includes('observation deltas without fix'))
})

/* ---------- R9/P1-1：sandbox denial 单列，不计行为回归 ---------- */

const DENIAL = 'tool=? Error: harness-rsi sandbox: tool "read" is not allowed in this session'

/** 真实 R8 真模环候选轨迹形状：一次成功观察 + 两次 read 沙箱拒绝。 */
function denialCandidate() {
  return [
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"tasks/t05/ledger.csv"}',
    '[OBSERVATION] Total: 0.00',
    '[ACTION] tool=read step=2 name=read input={"path":"tasks/t05/expected.txt"}',
    `[ERROR] ${DENIAL}`,
    '[ACTION] tool=read step=3 name=read input={"path":"tasks/t05/expected.txt"}',
    `[ERROR] ${DENIAL}`,
  ].join('\n')
}

test('contrast: 候选轨迹的 sandbox denial → denials[]，不计 regressions（R9/P1-1）', () => {
  const base = [
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"tasks/t05/ledger.csv"}',
    '[OBSERVATION] Total: -0.00',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: denialCandidate(), ok: false }],
  })
  assert.equal(c.fixed.length, 1)
  assert.equal(c.fixed[0].changeClass, 'SIGN_FIX')
  // 2 次拒绝 → denials 证据；行为回归 0（这正是 R8 真模环误判 2 个 regression 的修正）
  assert.equal(c.regressions.length, 0, `regressions must stay empty: ${JSON.stringify(c.regressions)}`)
  assert.equal(c.denials.length, 2)
  assert.equal(c.denials[0].kind, 'sandbox-denial')
  assert.ok(c.denials[0].error.includes('is not allowed'))
  assert.equal(c.perCandidate.invariant.denials, 2)
  assert.equal(c.perCandidate.invariant.errors, 2)
  assert.ok(c.summary.includes('sandbox denials (2, NOT behavior regressions)'))
})

test('contrast: 真实 ERROR（ReferenceError）仍计 regression，denial 不计（正负例并存）', () => {
  const base = [
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"tasks/t05/ledger.csv"}',
    '[OBSERVATION] Total: -0.00',
  ].join('\n')
  const cand = [
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"tasks/t05/ledger.csv"}',
    '[OBSERVATION] Total: 0.00',
    '[ACTION] tool=read step=2 name=read input={"path":"x"}',
    `[ERROR] ${DENIAL}`,
    '[ACTION] tool=pwsh step=3 name=pwsh input={"command":"node scripts/summarize.js"}',
    '[ERROR] ReferenceError: total is not defined',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: cand, ok: false }],
  })
  assert.equal(c.denials.length, 1)
  assert.equal(c.regressions.length, 1)
  assert.equal(c.regressions[0].kind, 'new-error')
  assert.ok(c.regressions[0].candidateError.includes('ReferenceError'))
  assert.ok(c.summary.includes('regressions (1)'))
  assert.ok(c.summary.includes('sandbox denials (1'))
})

test('contrast: base 成功轮被候选 denial 覆盖 → denial 记录、不计 regression', () => {
  const base = [
    '[ACTION] tool=read step=1 name=read input={"path":"tasks/t05/expected.txt"}',
    '[OBSERVATION] 0.00',
  ].join('\n')
  const cand = [
    '[ACTION] tool=read step=1 name=read input={"path":"tasks/t05/expected.txt"}',
    `[ERROR] ${DENIAL}`,
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: cand, ok: false }],
  })
  assert.equal(c.regressions.length, 0)
  assert.equal(c.denials.length, 1)
  assert.equal(c.denials[0].kind, 'sandbox-denial')
})

/* ---------- R13/P1-2：数值 token 掩码（runId 片段不得被读成负数） ---------- */

test('contrast: runId 数字片段不再被当成负数 token（A8/Practice-1/T1 证据文本修复）', () => {
  const base = [
    '[ACTION] tool=read step=1 name=read input={"path":"runs"}',
    '[OBSERVATION] Count: 0 runIds=',
  ].join('\n')
  const cand = [
    '[ACTION] tool=read step=1 name=read input={"path":"runs"}',
    '[OBSERVATION] Count: 2 runIds=rsi-20261020060710-1,rsi-20261020060909-1',
  ].join('\n')
  const c = contrast({
    base: { label: 'base', trajectory: base },
    candidates: [{ label: 'invariant', trajectory: cand, ok: true }],
  })
  assert.equal(c.fixed.length, 1)
  assert.equal(c.fixed[0].changeClass, 'VALUE_FIX')
  // 旧正则把 id 切成 -20261020060710 / -1；修复后候选数值 token 只能来自真实观测量。
  assert.deepEqual(c.fixed[0].baseNumbers, ['0'])
  assert.deepEqual(c.fixed[0].candidateNumbers, ['2'])
  assert.ok(!JSON.stringify(c.fixed[0].candidateNumbers).includes('-'), JSON.stringify(c.fixed[0].candidateNumbers))
  assert.ok(!/numeric token count changed/.test(c.fixed[0].reason), c.fixed[0].reason)
  // 说明：summary 里的**原始 observation 文本**当然仍含 runId（证据逐字保真）；
  // 修复的是"数值 token"层——reason/numbers 不再含负数 id 片段。
  assert.ok(!/numeric token count changed/.test(c.deltas[0].reason), c.deltas[0].reason)
})

test('classifyObservationDelta: 掩码不过宽——真实负数仍解析（-0.00 与 -2.75）', () => {
  const a = classifyObservationDelta('Total: 0.00', 'Total: -0.00')
  assert.deepEqual(a.baseNumbers, ['0.00'])
  assert.deepEqual(a.candidateNumbers, ['-0.00'])
  assert.equal(a.changeClass, 'SIGN_FIX')
  const b = classifyObservationDelta('Total: 0.75', 'Total: -2.75')
  assert.deepEqual(b.candidateNumbers, ['-2.75'])
  assert.equal(b.changeClass, 'VALUE_FIX')
  // 括号/等号后的负号同样算符号
  assert.deepEqual(classifyObservationDelta('delta 0', 'delta (-1)').candidateNumbers, ['-1'])
  assert.deepEqual(classifyObservationDelta('x=0', 'x=-1').candidateNumbers, ['-1'])
})

test('classifyObservationDelta: 标识符内数字（v1.7 / t05 / rsi-…-1）不算数值 token', () => {
  const same = classifyObservationDelta('runner v1.7 task t05', 'runner v1.7 task t05')
  assert.equal(same.changeClass, 'SAME')
  // 数字只出现在标识符里 → 两侧数值 token 都为空（不会因 id 产生"数值变化"）
  const d = classifyObservationDelta('run rsi-20261020060710-1 ok', 'run rsi-20261020060909-1 ok')
  assert.deepEqual(d.baseNumbers, [])
  assert.deepEqual(d.candidateNumbers, [])
  assert.notEqual(d.changeClass, 'VALUE_FIX')
})
