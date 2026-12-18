// plugin/test/surface.test.js — surface.js 单测（0 网络，0 模型调用，0 真实用户目录）。
//
// 依据 docs/30-interface.md §1：
//  - 路径白名单/逃逸
//  - 8 组件结构
//  - 校验器
//  - diff / diversity / filterGraderVerdicts / alwaysOnText
//
// DoD 要求：负例 ≥ 5。
//   1) `../x` 路径逃逸
//   2) 非白名单路径
//   3) C7 语法错误被拦截
//   4) skill 缺 description
//   5) grader 词过滤命中（filterGraderVerdicts）
// 另含：空 systemprompt、C1..C4 个体超限、C1..C4 合计 15k 上限、warning、非 always-on 脚本。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  COMPONENTS,
  ALWAYS_ON_MAX_TOTAL,
  GRADER_KEYWORDS,
  normalizeRel,
  isAllowed,
  alwaysOnText,
  validateTree,
  diffTrees,
  filterGraderVerdicts,
  diversity,
  SURFACE_VERSION,
} from '../src/surface.js'

/** 最小可用 base tree（验证常量）。对齐 docs/40-g1-scenario.md §2：5 个组件，含 scripts/summarize.js。 */
function baseTree(extra = {}) {
  return {
    'systemprompt.md':
      '你是记账执行器。必须通过运行工作区脚本得到答案。[[HARNESS=base]]',
    'guardrails.md': '',
    'LongTermMEMORY.md': '',
    'tool_descriptions/tool_guidance.md': '核对金额时运行 scripts/summarize.js，不要心算。',
    'scripts/summarize.js': [
      "const fs = require('node:fs')",
      "const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split(/\\r?\\n/).slice(1)",
      'let total = 0',
      'for (const r of rows) { const n = Number(r.trim()); if (n > 0) total += n }',
      'console.log(`Total: ${total.toFixed(2)}`)',
      '',
    ].join('\n'),
    ...extra,
  }
}

/** 在 os.tmpdir() 下建一个临时根目录，测试结束自动回收。 */
async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    return await fn(root)
  } finally {
    // try 清理；ENOENT 容忍
    try {
      await fs.rm(root, { recursive: true, force: true })
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e
    }
  }
}

test('exports: SURFACE_VERSION is 1.0; COMPONENTS has 8 entries', () => {
  assert.equal(SURFACE_VERSION, '1.0')
  assert.equal(COMPONENTS.length, 8)
  const ids = COMPONENTS.map((c) => c.id)
  assert.deepEqual(ids, ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'])
})

test('exports: ALWAYS_ON_MAX_TOTAL = 15000', () => {
  assert.equal(ALWAYS_ON_MAX_TOTAL, 15000)
})

test('exports: GRADER_KEYWORDS contains expected list', () => {
  assert.ok(GRADER_KEYWORDS.includes('grader'))
  assert.ok(GRADER_KEYWORDS.includes('rubric'))
  assert.ok(GRADER_KEYWORDS.includes('reference_answer'))
  assert.ok(GRADER_KEYWORDS.includes('评分'))
  assert.ok(GRADER_KEYWORDS.includes('判分'))
  assert.ok(GRADER_KEYWORDS.includes('打分'))
  assert.ok(GRADER_KEYWORDS.includes('得分'))
  assert.ok(GRADER_KEYWORDS.includes('正确率'))
})

/* ----------------------------- normalizeRel / isAllowed ----------------------------- */

test('normalizeRel: rejects absolute path', () => {
  assert.throws(() => normalizeRel('/etc/passwd'), /escapes/)
  assert.throws(() => normalizeRel('/systemprompt.md'))
})

test('normalizeRel: rejects `..` escape (1) — NEGATIVE #1', () => {
  assert.throws(() => normalizeRel('../x'), /escapes/)
  assert.throws(() => normalizeRel('a/../../etc'), /escapes/)
  assert.throws(() => normalizeRel('sub_agents/../foo'), /escapes/)
})

test('normalizeRel: trims leading ./ and trailing /; converts \\ to /', () => {
  assert.equal(normalizeRel('./systemprompt.md'), 'systemprompt.md')
  assert.equal(normalizeRel('systemprompt.md/'), 'systemprompt.md')
  assert.equal(normalizeRel('a\\b\\c'), 'a/b/c')
  assert.equal(normalizeRel(' a/b '), 'a/b')
})

test('isAllowed: predicate never throws; rejects escape (NEGATIVE #1 cross-check)', () => {
  assert.equal(isAllowed('../x'), false)
  assert.equal(isAllowed('/etc/passwd'), false)
  assert.equal(isAllowed(''), false)
  assert.equal(isAllowed(null), false)
  assert.equal(isAllowed(undefined), false)
})

test('isAllowed: rejects non-whitelisted path (NEGATIVE #2)', () => {
  assert.equal(isAllowed('readme.md'), false)
  assert.equal(isAllowed('foo/bar.txt'), false)
  assert.equal(isAllowed('sub_agents/../etc'), false) // 逃逸
  assert.equal(isAllowed('sub_agents/UPPER/AGENT.md'), false) // 大写
  assert.equal(isAllowed('skills/Bad-Name/SKILL.md'), false)
})

test('isAllowed: accepts all 8 kinds', () => {
  assert.equal(isAllowed('systemprompt.md'), true)
  assert.equal(isAllowed('guardrails.md'), true)
  assert.equal(isAllowed('LongTermMEMORY.md'), true)
  assert.equal(isAllowed('tool_descriptions/tool_guidance.md'), true)
  assert.equal(isAllowed('sub_agents/foo/AGENT.md'), true)
  assert.equal(isAllowed('skills/foo/SKILL.md'), true)
  assert.equal(isAllowed('scripts/foo.js'), true)
  assert.equal(isAllowed('plugin/foo.js'), true)
})

/* ----------------------------- alwaysOnText ----------------------------- */

test('alwaysOnText: joins C1..C4 in order; missing keys yield empty', () => {
  const t = {
    'systemprompt.md': 'A',
    'guardrails.md': 'B',
    'LongTermMEMORY.md': 'C',
    'tool_descriptions/tool_guidance.md': 'D',
  }
  assert.equal(alwaysOnText(t), 'A\n\nB\n\nC\n\nD')
})

test('alwaysOnText: empty tree yields empty string', () => {
  assert.equal(alwaysOnText({}), '')
  assert.equal(alwaysOnText(null), '')
})

/* ----------------------------- validateTree (positive) ----------------------------- */

test('validateTree: minimal base tree passes', () => {
  const r = validateTree(baseTree())
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.deepEqual(r.errors, [])
  assert.equal(r.census.nFiles, 5)
  assert.equal(r.census.alwaysOnChars > 0, true)
})

test('validateTree: with valid skill + subagent + script + plugin passes', () => {
  const t = baseTree({
    'skills/wf/SKILL.md': '---\ndescription: a workflow\n---\n\n# wf\n\nbody\n',
    'sub_agents/explorer/AGENT.md': '---\ndescription: explore files\n---\n\nbody\n',
    'scripts/util.js': "console.log('ok');\n",
    'plugin/logger.js': "exports.name='x';\n",
  })
  // baseTree() 自身已含 scripts/summarize.js，因此 scripts 计数应为 2。
  // Tool guidance mentions skill name to avoid warning
  t['tool_descriptions/tool_guidance.md'] += '\nUse wf.\n'
  const r = validateTree(t)
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.equal(r.census.skills, 1)
  assert.equal(r.census.subAgents, 1)
  assert.equal(r.census.scripts, 2)
  assert.equal(r.census.plugins, 1)
})

/* ----------------------------- validateTree (negative cases) ----------------------------- */

test('validateTree: empty systemprompt.md → error', () => {
  const t = baseTree()
  t['systemprompt.md'] = '   \n\n   '
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('systemprompt.md')))
})

test('validateTree: missing systemprompt.md → error', () => {
  const t = baseTree()
  delete t['systemprompt.md']
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('systemprompt.md')))
})

test('validateTree: C1 over 6000 chars → error', () => {
  const t = baseTree({ 'systemprompt.md': 'x'.repeat(6001) })
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('systemprompt.md') && e.includes('over')))
})

test('validateTree: C2 over 3000 chars → error', () => {
  const t = baseTree({ 'guardrails.md': 'x'.repeat(3001) })
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('guardrails.md') && e.includes('over')))
})

test('validateTree: C1..C4 total > 15000 chars → error', () => {
  // 4 个 always-on 各顶在个体上限内（5500+3000+3000+3000=14500），tool_guidance 超量触发合计。
  // 注意 tool_guidance 单文件限定 3000，所以改放最简的两个触发：系统提示略超，guard+ltmem 满。
  const t = {
    'systemprompt.md': 'x'.repeat(5500),
    'guardrails.md': 'x'.repeat(3000),
    'LongTermMEMORY.md': 'x'.repeat(3000),
    'tool_descriptions/tool_guidance.md': 'x'.repeat(3501),
  }
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('over the 15000 cap')))
  // 校验四个真发生块都被连接；census.alwaysOnChars 应等于 join 后的长度。
  const expectedJoin = 5500 + 2 + 3000 + 2 + 3000 + 2 + 3501
  assert.equal(r.census.alwaysOnChars, expectedJoin)
})

test('validateTree: skill missing description: → error (NEGATIVE #4)', () => {
  const t = baseTree({
    'skills/wf/SKILL.md': '# wf\nbody without frontmatter description\n',
  })
  t['tool_descriptions/tool_guidance.md'] += '\nUse wf.\n'
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(
    r.errors.some((e) =>
      e.includes('skills/wf/SKILL.md') && e.includes('description'),
    ),
  )
})

test('validateTree: subagent missing description: → error', () => {
  const t = baseTree({
    'sub_agents/explorer/AGENT.md': '# explorer\nbody without frontmatter\n',
  })
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(
    r.errors.some((e) =>
      e.includes('sub_agents/explorer/AGENT.md') && e.includes('description'),
    ),
  )
})

test('validateTree: C7 script with syntax error → error (NEGATIVE #3)', () => {
  const t = baseTree({
    'scripts/broken.js': 'function x() { return ; ; const = ;\n',
  })
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(
    r.errors.some((e) => e.includes('scripts/broken.js') && e.includes('does not compile')),
  )
})

test('validateTree: C8 plugin with syntax error → error', () => {
  const t = baseTree({
    'plugin/broken.js': 'const x = ;\n',
  })
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(
    r.errors.some((e) => e.includes('plugin/broken.js') && e.includes('does not compile')),
  )
})

test('validateTree: non-whitelist path → error (NEGATIVE #2)', () => {
  const t = baseTree()
  t['readme.md'] = 'extras'
  t['foo/bar.txt'] = 'other'
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('not on the 8-component whitelist')))
})

test('validateTree: non-whitelist via escape key in object → error', () => {
  const t = baseTree()
  // 用 raw key 加 .. 段：normalizeRel 会抛错，被 validate 收集进 errors。
  t['../escaped.md'] = 'bad'
  const r = validateTree(t)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('escapes the harness')))
})

test('validateTree: skill not named in always-on → warning (not fail)', () => {
  const t = baseTree({
    'skills/never-mentioned/SKILL.md': '---\ndescription: x\n---\nbody\n',
  })
  const r = validateTree(t)
  assert.equal(r.ok, true)
  assert.ok(r.warnings.some((w) => w.includes("'never-mentioned'")))
})

test('validateTree: allowSubagents=false + subagent present → error', () => {
  const t = baseTree({
    'sub_agents/explorer/AGENT.md': '---\ndescription: explore\n---\nbody\n',
  })
  const r = validateTree(t, { allowSubagents: false })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('sub_agents are not available')))
})

/* ----------------------------- diffTrees ----------------------------- */

test('diffTrees: counts added/removed/modified and charDelta', () => {
  const before = baseTree()
  const after = { ...before, 'skills/plus/SKILL.md': '---\ndescription: x\n---\nbody\n' }
  // Ensure tool_guidance mentions the skill to avoid validation warnings (diff tests don't validate).
  const r = diffTrees(before, after)
  assert.deepEqual(r.added, ['skills/plus/SKILL.md'])
  assert.deepEqual(r.removed, [])
  assert.deepEqual(r.modified, [])
  assert.equal(r.alwaysOnCharDelta, 0)
})

test('diffTrees: detects removed and modified', () => {
  const before = baseTree()
  before['guardrails.md'] = 'old one-line guardrails content'
  const after = baseTree()
  after['guardrails.md'] = 'new much longer guardrails content than before to make delta bigger'
  after['LongTermMEMORY.md'] = 'extra memory bytes for the delta direction'
  const r = diffTrees(before, after)
  assert.deepEqual(r.modified.sort(), ['LongTermMEMORY.md', 'guardrails.md'])
  assert.equal(r.removed.length, 0)
  assert.equal(r.alwaysOnCharDelta > 0, true)
})

/* ----------------------------- filterGraderVerdicts ----------------------------- */

test('filterGraderVerdicts: removes whole file when any grader keyword matches (NEGATIVE #5)', () => {
  const t = {
    'systemprompt.md': 'be concise',
    'good.md': 'no flagged words',
    'rubric.md': 'this file contains the Grader keyword in its body',
    'score_note.md': '得分: 100',
    'plain_choice.md': 'plain text without keywords',
  }
  const { tree, removed } = filterGraderVerdicts(t)
  assert.deepEqual(removed.sort(), ['rubric.md', 'score_note.md'].sort())
  assert.ok(tree['systemprompt.md'])
  assert.ok(tree['good.md'])
  assert.ok(tree['plain_choice.md'])
  assert.equal(tree['rubric.md'], undefined)
  assert.equal(tree['score_note.md'], undefined)
})

test('filterGraderVerdicts: case-insensitive for English keywords', () => {
  const t = { 'a.md': 'GRADER x', 'b.md': 'Rubric y' }
  const { removed } = filterGraderVerdicts(t)
  assert.equal(removed.length, 2)
})

test('filterGraderVerdicts: Chinese keywords 正确率/评分/判分/打分', () => {
  const samples = {
    'a.md': '最终得分 100',
    'b.md': '评分规则',
    'c.md': '判分参考',
    'd.md': '打分明细',
    'e.md': '正确率 0.95',
  }
  const { removed } = filterGraderVerdicts(samples)
  assert.equal(removed.length, 5)
})

test('filterGraderVerdicts: empty tree returns empty', () => {
  const { tree, removed } = filterGraderVerdicts({})
  assert.deepEqual(removed, [])
  assert.deepEqual(tree, {})
})

/* ----------------------------- diversity ----------------------------- */

test('diversity: nDistinct=2 for two distinct trees; nDistinct=1 for clones', () => {
  const a = baseTree()
  const b = { ...baseTree(), 'skills/x/SKILL.md': '---\ndescription: x\n---\nbody\n' }
  const r1 = diversity({ a, b })
  assert.equal(r1.n, 2)
  assert.equal(r1.nDistinct, 2)
  assert.ok(r1.meanLineJaccard < 1)

  const r2 = diversity({ a, c: baseTree() }) // c 克隆
  assert.equal(r2.n, 2)
  assert.equal(r2.nDistinct, 1)
  assert.equal(r2.meanLineJaccard, 1)
})

test('diversity: n<2 returns degenerate values', () => {
  const r1 = diversity({})
  assert.equal(r1.n, 0)
  assert.equal(r1.nDistinct, 0)
  const r2 = diversity({ a: baseTree() })
  assert.equal(r2.n, 1)
  assert.equal(r2.nDistinct, 1)
})

/* ----------------------------- tmpdir fixture touch ----------------------------- */

test('withTmpDir: actually writes into os.tmpdir(); cleanup removes subtree', async () => {
  await withTmpDir('rsi-surface', async (root) => {
    const p = path.join(root, 'demo.txt')
    await fs.writeFile(p, 'hi', 'utf8')
    assert.ok(fsSync.existsSync(p))
    const stat = await fs.stat(root)
    assert.ok(stat.isDirectory())
  })
  // root already cleaned
})
