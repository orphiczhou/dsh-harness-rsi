// plugin/test/reflect.test.js — reflect 结构化结果（R6/P1-1：两种空结果必须可区分）。
//
// A/R2 裁定：`reflect` 正常返回空结果（status=done + outcome=no-signal）**可接受**，但必须：
//   ① outcome 显式且被单测覆盖；② 任何门禁不得把它计为 G2 成功；③「无证据」vs「grader 过滤」
//   两因可区分；④ 不得替代 failed（0 候选/超时/ENOENT/reflect throw 仍是 failed，见 runner.test.js）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { reflect, graderKeywordsIn } from '../src/reflect.js'

const DECISION = {
  label: 'invariant',
  why: 'step 1: base ERROR "not found" -> candidate OBSERVATION "Total: 85.15"',
  confidence: 'high',
}

const FIXED_CONTRAST = {
  summary: 'step 1: base ERROR -> candidate OBSERVATION Total: 85.15',
  fixed: [{ step: 1, label: 'invariant', baseError: 'not found', candidateObservation: 'Total: 85.15' }],
  regressions: [],
}

test('reflect: 有证据 → status=experience（experience/text 都非空）', async () => {
  const out = await reflect({ task: 'ledger sum', decision: DECISION, contrast: FIXED_CONTRAST })
  assert.equal(out.status, 'experience')
  assert.equal(out.reason, null)
  assert.ok(out.experience && out.experience.cue && out.experience.lesson && out.experience.evidence)
  assert.equal(out.experience.confidence, 'high')
  assert.ok(out.text.includes('- cue:'))
})

test('reflect: 无 fixed/regressions → status=no-signal + reason=no-evidence（不是裸 null）', async () => {
  const out = await reflect({
    task: 'ledger sum',
    decision: DECISION,
    contrast: { summary: '', fixed: [], regressions: [] },
  })
  assert.equal(out.status, 'no-signal')
  assert.equal(out.reason, 'no-evidence')
  assert.equal(out.experience, null)
  assert.equal(out.text, null)
  assert.deepEqual(out.detail, { fixed: 0, regressions: 0, denials: 0 })
})

test('reflect: 经验文本命中 grader 关键词 → status=filtered + reason=grader-keyword（与 no-evidence 区分）', async () => {
  const out = await reflect({
    // cue 会带上 task 文本 → 命中软过滤
    task: 'ledger 对账（rubric 只作参考）',
    decision: DECISION,
    contrast: FIXED_CONTRAST,
  })
  assert.equal(out.status, 'filtered')
  assert.equal(out.reason, 'grader-keyword')
  assert.equal(out.experience, null)
  assert.ok(out.detail.keywords.includes('rubric'))
  assert.ok(out.detail.fields.includes('cue'))
  // 过滤 ≠ 无证据：fixed/regressions 其实存在，只是经验文本不能入库
  assert.ok(graderKeywordsIn('rubric').includes('rubric'))
  assert.deepEqual(graderKeywordsIn('clean text'), [])
})

/* ---------- R9/P0-2：lesson 必须与 contrast.fixed 一致 ---------- */

/** 真实 R8 真模环形状（value-fix + 2 个回归；decision.label 曾被误选为未探测的 domain）。 */
function realShapeContrast() {
  return {
    summary: "base rounds: 1 (label=base); candidates: 1\nfixed (1):\n  step 1 [invariant/value-fix:SIGN_FIX]: base OBSERVATION \"Total: -0.00\" -> candidate OBSERVATION \"Total: 0.00\"",
    fixed: [{
      step: 1,
      label: 'invariant',
      kind: 'value-fix',
      changeClass: 'SIGN_FIX',
      baseObservation: 'Total: -0.00',
      candidateObservation: 'Total: 0.00',
    }],
    regressions: [
      { step: 1, label: 'invariant', kind: 'new-error', baseObservation: '(none)', candidateError: 'Error: read denied' },
      { step: 2, label: 'invariant', kind: 'new-error', baseObservation: '(none)', candidateError: 'Error: read denied' },
    ],
    denials: [],
  }
}

test('reflect: fixed>0 + regressions>0 → lesson 陈述修复（含 SIGN_FIX）、regressions 单列、无 "did not fix"', async () => {
  const out = await reflect({
    task: 't05 ledger',
    decision: { label: 'domain', confidence: 'low' },
    contrast: realShapeContrast(),
  })
  assert.equal(out.status, 'experience')
  const lesson = out.experience.lesson
  assert.ok(lesson.includes('SIGN_FIX'), lesson)
  assert.ok(/\bfixed 1\b/.test(lesson), lesson)
  assert.ok(!lesson.includes('did not fix'), `lesson must not contradict fixed>0: ${lesson}`)
  assert.ok(lesson.includes('regression(s) listed separately as cost'), lesson)
  // cue 指向产出 fix 的候选，而不是错的 decision.label
  assert.ok(out.experience.cue.includes("'invariant'"), out.experience.cue)
  assert.ok(out.experience.evidence.includes('regression step'))
  assert.ok(!String(out.text).includes('undefined'))
})

test('reflect: fixed=0 + regressions>0 → lesson 明说无 fix（不冒充修复）', async () => {
  const c = realShapeContrast()
  c.fixed = []
  const out = await reflect({
    task: 't05 ledger',
    decision: { label: 'regress', confidence: 'low' },
    contrast: c,
  })
  assert.equal(out.status, 'experience')
  assert.ok(out.experience.lesson.includes('produced no fix'), out.experience.lesson)
  assert.ok(out.experience.lesson.includes('2 new issue(s)'), out.experience.lesson)
  assert.ok(!out.experience.lesson.includes('fixed 1'), out.experience.lesson)
})

test('reflect: fixed>0 + denials → denial 单列为策略拒绝（不计回归）、lesson 仍陈述修复', async () => {
  const c = realShapeContrast()
  c.regressions = []
  c.denials = [
    { step: 1, label: 'invariant', kind: 'sandbox-denial', baseObservation: '(none)', error: 'tool "read" is not allowed' },
    { step: 2, label: 'invariant', kind: 'sandbox-denial', baseObservation: '(none)', error: 'tool "read" is not allowed' },
  ]
  const out = await reflect({
    task: 't05 ledger',
    decision: { label: 'invariant', confidence: 'high' },
    contrast: c,
  })
  assert.equal(out.status, 'experience')
  assert.ok(out.experience.lesson.includes('with no regressions observed'), out.experience.lesson)
  assert.ok(out.experience.lesson.includes('sandbox denial(s) recorded separately'), out.experience.lesson)
  assert.ok(out.experience.lesson.includes('not behavior regressions'), out.experience.lesson)
  assert.ok(out.experience.evidence.includes('sandbox denial step'))
  assert.ok(!out.experience.lesson.includes('did not fix'))
})

test('reflect: fixed>0 + 0 回归 → lesson 明确 "no regressions observed"（不变）', async () => {
  const c = realShapeContrast()
  c.regressions = []
  const out = await reflect({ task: 't05 ledger', decision: { label: 'invariant', confidence: 'high' }, contrast: c })
  assert.ok(out.experience.lesson.includes('with no regressions observed'), out.experience.lesson)
})
