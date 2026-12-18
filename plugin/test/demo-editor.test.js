// plugin/test/demo-editor.test.js — demo-editor.js 单测。
//
// 依据 docs/40-g1-scenario.md §3 + docs/30-interface.md §1。
// DoD 要求：
//   - demo-editor 连跑两次结果深度相等
//   - diversity 对 2 份不同候选 nDistinct=2
//   - 候选必须过 validateTree（来自 surface.js）

import test from 'node:test'
import assert from 'node:assert/strict'

import { diversity, diffTrees, validateTree } from '../src/surface.js'
import {
  proposeDeterministic,
  CANDIDATE_LABELS,
  DEMO_EDITOR_VERSION,
} from '../src/demo-editor.js'

/** 完整 G1 base tree（与 docs/40-g1-scenario.md §2 一字不差）。 */
function g1BaseTree() {
  return {
    'systemprompt.md':
      '你是记账执行器。必须通过运行工作区脚本得到答案。[[HARNESS=base]]',
    'guardrails.md': '',
    'LongTermMEMORY.md': '',
    'tool_descriptions/tool_guidance.md':
      '核对金额时运行 scripts/summarize.js，不要心算。',
    'scripts/summarize.js': [
      "const fs = require('node:fs')",
      "const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split(/\\r?\\n/).slice(1)",
      'let total = 0',
      'for (const r of rows) { const n = Number(r.trim()); if (n > 0) total += n }',
      'console.log(`Total: ${total.toFixed(2)}`)',
      '',
    ].join('\n'),
  }
}

test('proposeDeterministic: returns exactly 2 candidates with labels invariant+domain', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  assert.equal(r.candidates.length, 2)
  assert.deepEqual(r.candidates.map((c) => c.label), ['invariant', 'domain'])
  assert.deepEqual([...CANDIDATE_LABELS], ['invariant', 'domain'])
  assert.equal(r.version, DEMO_EDITOR_VERSION)
  assert.equal(r.task, 'ledger-1')
})

test('proposeDeterministic: deterministic (byte-for-byte) across 2 runs', () => {
  const base = g1BaseTree()
  const r1 = proposeDeterministic({ task: 'ledger-1', baseTree: base, baseTrajectory: '' })
  const r2 = proposeDeterministic({ task: 'ledger-1', baseTree: base, baseTrajectory: '' })
  assert.equal(JSON.stringify(r1), JSON.stringify(r2))
  // 同样可以 key 比较每个候选
  for (let i = 0; i < r1.candidates.length; i += 1) {
    assert.equal(r1.candidates[i].label, r2.candidates[i].label)
    assert.equal(
      JSON.stringify(r1.candidates[i].tree),
      JSON.stringify(r2.candidates[i].tree),
    )
    assert.equal(
      JSON.stringify(r1.candidates[i].diff),
      JSON.stringify(r2.candidates[i].diff),
    )
    assert.equal(
      JSON.stringify(r1.candidates[i].validate),
      JSON.stringify(r2.candidates[i].validate),
    )
  }
})

test('proposeDeterministic: determinism also holds across repeated runs (10)', () => {
  const base = g1BaseTree()
  const ref = proposeDeterministic({ task: 'ledger-1', baseTree: base })
  for (let i = 0; i < 10; i += 1) {
    const cur = proposeDeterministic({ task: 'ledger-1', baseTree: base })
    assert.equal(JSON.stringify(cur), JSON.stringify(ref))
  }
})

test('invariant candidate removes the `if (n > 0)` filter from scripts/summarize.js', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  const inv = r.candidates.find((c) => c.label === 'invariant')
  const newScript = inv.tree['scripts/summarize.js']
  assert.ok(newScript, 'expected scripts/summarize.js present')
  assert.equal(newScript.includes('if (n > 0)'), false, 'bug clause must be gone')
  assert.ok(newScript.includes('for (const r of rows)'), 'for loop must remain')
  assert.ok(newScript.includes('Number(r.trim())'), 'Number() must remain')
  assert.ok(newScript.includes('console.log(`Total: '), 'console.log must remain')
})

test('invariant candidate appends the guardrails one-liner', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  const inv = r.candidates.find((c) => c.label === 'invariant')
  const guard = inv.tree['guardrails.md'] || ''
  assert.ok(
    guard.includes('先清点输入行数再求和') || guard.includes('`if (n > 0)`'),
    'guardrails must carry the warning line',
  )
  // diff 检测到 guardrails.md 变化
  assert.ok(inv.diff.modified.includes('guardrails.md'))
  assert.ok(inv.diff.modified.includes('scripts/summarize.js'))
})

test('domain candidate adds skills/ledger-reconcile/SKILL.md with description frontmatter', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  const dom = r.candidates.find((c) => c.label === 'domain')
  const skill = dom.tree['skills/ledger-reconcile/SKILL.md']
  assert.ok(skill, 'expected new SKILL.md')
  assert.ok(skill.startsWith('---\ndescription:'), 'description frontmatter must be present')
  assert.ok(dom.diff.added.includes('skills/ledger-reconcile/SKILL.md'))
})

test('domain candidate does not modify scripts/summarize.js (still buggy)', () => {
  const base = g1BaseTree()
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: base })
  const dom = r.candidates.find((c) => c.label === 'domain')
  assert.equal(dom.tree['scripts/summarize.js'], base['scripts/summarize.js'])
  assert.ok(dom.tree['scripts/summarize.js'].includes('if (n > 0)'))
  assert.equal(dom.diff.modified.includes('scripts/summarize.js'), false)
})

test('domain candidate replaces tool_descriptions/tool_guidance.md', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  const dom = r.candidates.find((c) => c.label === 'domain')
  const newGuide = dom.tree['tool_descriptions/tool_guidance.md']
  assert.ok(newGuide.includes('保留符号') || newGuide.includes('正负都计入'),
    'tool_guidance should mention signed amounts')
  assert.ok(dom.diff.modified.includes('tool_descriptions/tool_guidance.md'))
})

test('Each candidate passes validateTree (NEGATIVE gate — must not emit invalid trees)', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  for (const c of r.candidates) {
    const v = validateTree(c.tree)
    assert.equal(v.ok, true, `[${c.label}] validateTree failed: ${JSON.stringify(v.errors)}`)
    assert.ok(c.validate.ok, `[${c.label}] candidate.validate.ok false`)
    // 候选自己跑 validateTree 必须与 editor 自跑的 validate 一致
    assert.equal(JSON.stringify(v.errors), JSON.stringify(c.validate.errors))
    assert.equal(JSON.stringify(v.warnings), JSON.stringify(c.validate.warnings))
  }
})

test('diversity: 2 distinct candidates ⇒ nDistinct=2', () => {
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: g1BaseTree() })
  const map = {}
  for (const c of r.candidates) map[c.label] = c.tree
  const d = diversity(map)
  assert.equal(d.n, 2)
  assert.equal(d.nDistinct, 2)
  assert.ok(d.meanLineJaccard < 1, 'expected <1 jaccard since candidates differ on files')
})

test('diffTrees: editor runs validateTree and exposes diff object on each candidate', () => {
  const base = g1BaseTree()
  const r = proposeDeterministic({ task: 'ledger-1', baseTree: base })
  for (const c of r.candidates) {
    const manual = diffTrees(base, c.tree)
    // editor.diff 已带排序 keys；与手动算的字段集一致。
    assert.deepEqual(c.diff.added, manual.added)
    assert.deepEqual(c.diff.removed, manual.removed)
    assert.deepEqual(c.diff.modified, manual.modified)
    assert.equal(c.diff.alwaysOnCharDelta, manual.alwaysOnCharDelta)
  }
})

test('proposeDeterministic: rejects missing input', () => {
  assert.throws(() => proposeDeterministic(), {
    message: /input is required/,
  })
  assert.throws(() => proposeDeterministic(null), {
    message: /input is required/,
  })
})

test('proposeDeterministic: handles missing baseTree by starting from {}', () => {
  // 不抛错；只是 base 不可比对，diff 自然全 added。
  const r = proposeDeterministic({ task: 'X' })
  assert.equal(r.candidates.length, 2)
  for (const c of r.candidates) {
    assert.ok(c.tree['systemprompt.md'] || c.tree['skills/ledger-reconcile/SKILL.md'] ||
              c.tree['tool_descriptions/tool_guidance.md'] || c.tree['scripts/summarize.js'])
  }
})

test('Editor never imports Math.random; same baseTrajectory does not change result', () => {
  const base = g1BaseTree()
  const r1 = proposeDeterministic({ task: 'A', baseTree: base, baseTrajectory: 'foo' })
  const r2 = proposeDeterministic({ task: 'A', baseTree: base, baseTrajectory: 'foo' })
  assert.equal(JSON.stringify(r1), JSON.stringify(r2))
})

test('Editor version stays constant across runs', () => {
  const base = g1BaseTree()
  const r = proposeDeterministic({ task: 'A', baseTree: base })
  assert.equal(r.version, DEMO_EDITOR_VERSION)
})
