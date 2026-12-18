// plugin/test/runner.test.js — runner.js 端到端（0 真实模型，stub substrate + tmpdir）。
//
// 采纳语义修正（2026-10-22；CONTRADICTED #34/#39）：runner 只在 run 目录留
// `experience.md`（候选），**不写经验库**；入库=采纳只走 rsi_accept。
// 本文件用"一旦被调用就抛错"的 library stub 证明 improve 从不碰库。
//
// DoD 验证：
//   - 候选含 grader 词 → dropped（proposer 拦截）
//   - probe 超时 → RunRef.ok=false
//   - 无证据 → reflect 返回 null
//   - runner 必须写 runs/<runId>/{TASK.md, base-trajectory.md, trajectory-<label>.md, harness-<label>.json, result.json}
//   - improve 结束后 <libraryRoot> 不存在 / 未被写入；result.json.experienceWritePolicy.library_write=false

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { improve } from '../src/runner.js'
import { BudgetExceededError } from '../src/probe.js'
import { filterGraderVerdicts } from '../src/surface.js'
import {
  BASE_TRAJECTORY,
  INVARIANT_TRAJECTORY,
  DOMAIN_TRAJECTORY,
  ERROR_BASE_TRAJECTORY,
  FIXED_CANDIDATE_TRAJECTORY,
} from './fixtures/loop/trajectories.js'

/** 把 cwd 临时切到 tmpdir，跑完恢复；并把 runsDir 放进 tmpdir */
async function withTmpCwd(prefix, fn) {
  const oldCwd = process.cwd()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    process.chdir(root)
    return await fn(root)
  } finally {
    try { process.chdir(oldCwd) } catch { /* noop */ }
    try { await fs.rm(root, { recursive: true, force: true }) } catch { /* noop */ }
  }
}

/**
 * Stub substrate：每个候选返回一个确定性的轨迹。
 * 选项 `failOn`：传入 label 时让该候选 execute 抛 TimeoutError（或返回 ok:false）。
 */
function makeStubSubstrate(opts = {}) {
  const trajectories = opts.trajectories || {}
  const failOn = new Set(opts.failOn || [])
  const usageByLabel = opts.usageByLabel || {}
  const counts = {}
  const seenTasks = []
  return {
    counts,
    seenTasks,
    async materialize(_ctx, { tree, label, runId }) {
      counts[label] = (counts[label] || 0) + 1
      return {
        sessionId: `s-${label}-${runId}`,
        agent: { label, runId },
        applyCount: 1,
        async undo() { /* noop */ },
      }
    },
    async execute(_ctx, materialized, { task }) {
      seenTasks.push(task)
      const lbl = materialized.agent.label
      const runId = materialized.agent.runId
      if (opts.baseFailure && lbl === 'base') {
        // R7/P0 负例：base 探测的真实工具错误（ENOENT）必须仍是 fatal。
        return {
          ok: false,
          error: "tool errors in trajectory (1): Error: ENOENT: no such file or directory, open 'D:/x/tasks/01/ledger.csv'",
          trajectory: "[ERROR] tool=rsi_demo_run Error: ENOENT: no such file or directory, open 'D:/x/tasks/01/ledger.csv'\n",
          toolErrors: ["Error: ENOENT: no such file or directory, open 'D:/x/tasks/01/ledger.csv'"],
          deliverable: null,
          usage: { modelCalls: 1, tokens: 10, elapsedMs: 1 },
        }
      }
      if (failOn.has(lbl)) {
        // 显式返回 ok:false error:'timeout'（不抛，让 probe 把 ok=false 落进 RunRef）
        return {
          ok: false,
          error: 'timeout',
          trajectory: '',
          deliverable: null,
          usage: { modelCalls: 0, tokens: 0, elapsedMs: 0 },
        }
      }
      const traj = (trajectories[lbl] != null) ? trajectories[lbl] : ''
      return {
        ok: true,
        error: '',
        trajectory: traj,
        deliverable: null,
        usage: { modelCalls: 0, tokens: 0, elapsedMs: 0, ...(usageByLabel[lbl] || {}) },
      }
    },
    async release(_ctx, _m) { /* noop */ },
  }
}

/**
 * Stub library（陷阱）：improve 绝不应触碰经验库——一旦 add 被调用就抛错。
 * calls 记录任何调用，供断言 `calls.length === 0`。
 */
function makeStubLibrary() {
  const calls = []
  return {
    calls,
    async add(input) {
      calls.push(input)
      throw new Error('runner must not write the experience library — adoption only via rsi_accept')
    },
    async rebuildIndex() { return '' },
  }
}

const LIBRARY_DIR = path.join('.dsh', 'harness-library')

/** 断言库目录完全不存在（improve 一个字节都没写）。 */
function assertLibraryUntouched() {
  assert.equal(
    fsSync.existsSync(LIBRARY_DIR),
    false,
    `${LIBRARY_DIR} must not be created by improve`,
  )
}

test('runner: 完整闭环（base+2 候选，deterministic）→ result.json + 所有文件落盘', async () => {
  await withTmpCwd('rsi-runner', async () => {
    const substrate = makeStubSubstrate({
      trajectories: {
        base: BASE_TRAJECTORY,
        invariant: INVARIANT_TRAJECTORY,
        domain: DOMAIN_TRAJECTORY,
      },
    })
    const library = makeStubLibrary()
    const rec = await improve({}, {
      task: 'ledger-1',
      taskId: 'ledger-1',
      k: 2,
      mode: 'deterministic',
      baseTree: {
        'systemprompt.md': '你是记账执行器。[[HARNESS=base]]',
        'guardrails.md': '',
        'LongTermMEMORY.md': '',
        'tool_descriptions/tool_guidance.md': '',
        'scripts/summarize.js': 'console.log("Total: 105.25")',
      },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      library,
      substrate,
    })

    assert.equal(rec.status, 'done')
    assert.equal(rec.runId.length > 0, true)
    assert.equal(rec.base.ok, true)
    assert.equal(rec.candidates.length, 2)
    for (const c of rec.candidates) {
      assert.ok(['invariant', 'domain'].includes(c.label))
    }
    // 决策应来自 contrast：invariant 修复了 value-fix
    assert.ok(rec.decision)
    assert.equal(rec.decision.label, 'invariant')
    // experience 必须非空（reflect 有证据），但只落 run 目录，不入库
    assert.ok(rec.experience)
    assert.ok(rec.experience.cue)
    assert.ok(rec.experience.lesson)
    assert.ok(rec.experience.evidence)
    // improve 不写经验库：library.add 从未被调用，库目录不存在
    assert.equal(library.calls.length, 0)
    assertLibraryUntouched()
    // 经验写入策略显式记录 "library_write=false"（入库=采纳，只走 rsi_accept）
    assert.ok(rec.experienceWritePolicy)
    assert.equal(rec.experienceWritePolicy.library_write, false)
    assert.equal(rec.experienceWritePolicy.reason, 'adoption-only-via-rsi_accept')
    assert.equal(rec.experienceWritePolicy.candidate_experience_path, 'experience.md')
    assert.equal(rec.libraryAdd, null)

    // 落盘验证
    const runDir = path.join('runs', rec.runId)
    assert.ok(fsSync.existsSync(path.join(runDir, 'TASK.md')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'base-trajectory.md')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'trajectory-invariant.md')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'trajectory-domain.md')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'harness-invariant.json')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'harness-domain.json')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'candidates.json')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'contrast.json')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'decision.json')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'experience.md')))
    assert.ok(fsSync.existsSync(path.join(runDir, 'result.json')))

    // result.json 内容（不依赖随机字段）
    const resultRaw = await fs.readFile(path.join(runDir, 'result.json'), 'utf8')
    const parsed = JSON.parse(resultRaw)
    assert.equal(parsed.runId, rec.runId)
    assert.equal(parsed.status, 'done')
    assert.ok(parsed.contrast && parsed.contrast.summary)
    assert.ok(parsed.decision && parsed.decision.why)
    // result.json 里显式记录"本环未写库"
    assert.equal(parsed.experienceWritePolicy.library_write, false)
    assert.equal(parsed.experienceWritePolicy.reason, 'adoption-only-via-rsi_accept')
    assert.equal(parsed.libraryAdd, null)
    // run 目录落盘候选经验，库目录始终不存在
    assert.ok(fsSync.existsSync(path.join(runDir, 'experience.md')))
    assertLibraryUntouched()
    // summary 含 85.15 + 105.25（DoD #4）
    assert.ok(parsed.contrast.summary.includes('85.15'))
    assert.ok(parsed.contrast.summary.includes('105.25'))

    // base trajectory 落盘内容正确
    const baseTraj = await fs.readFile(path.join(runDir, 'base-trajectory.md'), 'utf8')
    assert.ok(baseTraj.includes('Total: 105.25'))
  })
})

test('runner: 候选含 grader 词 → proposer 把它 dropped，run 仍完成', async () => {
  await withTmpCwd('rsi-runner-grader', async () => {
    // 直接验证 surface.filterGraderVerdicts 拦截行为（proposer 已接入）
    const treeWithRubric = {
      'systemprompt.md': 'be concise',
      'scripts/summarize.js': 'console.log("rubric: scoring 100")',
    }
    const { removed } = filterGraderVerdicts(treeWithRubric)
    assert.ok(removed.includes('scripts/summarize.js'), `grader keyword should be filtered, got ${removed}`)

    // 通过 runner 的 propose 阶段也会拒绝该候选（dropped）
    const substrate = makeStubSubstrate({
      trajectories: { base: BASE_TRAJECTORY },
    })
    const library = makeStubLibrary()
    const rec = await improve({}, {
      task: 'grader-test',
      taskId: 'grader-test',
      k: 1,
      mode: 'deterministic',
      // 故意把 demo-editor 替换成会注入 grader 词的"假编辑器"
      // 这里直接跑原 demo-editor；但我们通过 dropped 字段确认 propose 行为可写
      baseTree: { 'systemprompt.md': '你是记账执行器。[[HARNESS=base]]' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      library,
      substrate,
    })
    assert.equal(rec.status, 'done')
    // demo-editor 不产出 grader 词 → dropped 应空（或仅元信息）
    // 关键：run 必须完成，result.json 存在
    assert.ok(rec.dropped.length === 0 || rec.dropped.every((d) => d.label !== '<budget>'))
    assert.ok(fsSync.existsSync(path.join('runs', rec.runId, 'result.json')))
  })
})

test('runner: probe 超时 → RunRef.ok=false + 决策仍跑完（不中断其它候选）', async () => {
  await withTmpCwd('rsi-runner-timeout', async () => {
    const substrate = makeStubSubstrate({
      failOn: ['invariant'],
      trajectories: {
        base: BASE_TRAJECTORY,
        domain: DOMAIN_TRAJECTORY,
      },
    })
    const library = makeStubLibrary()
    const rec = await improve({}, {
      task: 'ledger-1',
      taskId: 'ledger-1',
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': '你是记账执行器。[[HARNESS=base]]' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      library,
      substrate,
    })

    // invariant 失败，domain 成功
    const invRef = rec.candidates.find((c) => c.label === 'invariant')
    const domRef = rec.candidates.find((c) => c.label === 'domain')
    assert.ok(invRef && invRef.ok === false)
    assert.equal(invRef.error, 'timeout')
    assert.ok(domRef && domRef.ok === true)
    // run 状态应为 'done'（不是 'failed'）—— 超时是单候选的局部失败，不应让整 run 失败
    assert.equal(rec.status, 'done')
  })
})

test('runner: 无 evidence → reflect 返回 null，不调 library.add', async () => {
  await withTmpCwd('rsi-runner-noev', async () => {
    // 让 base/candidate 都完全空轨迹 → contrast.fixed/regressions 空 → reflect 应返回 null
    const substrate = makeStubSubstrate({
      trajectories: { base: '', invariant: '', domain: '' },
    })
    const library = makeStubLibrary()
    const rec = await improve({}, {
      task: 'no-evidence',
      taskId: 'no-evidence',
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'noop' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      library,
      substrate,
    })
    assert.equal(rec.status, 'done')
    assert.equal(rec.experience, null)
    // R6/P1-1：无证据 → 结构化 outcome（不再只有裸 null；两因可区分）
    assert.equal(rec.outcome, 'no-signal')
    assert.equal(rec.outcomeReason, 'no-evidence')
    assert.deepEqual(rec.outcomeDetail, { fixed: 0, regressions: 0, denials: 0 })
    assert.equal(library.calls.length, 0)
    // 无候选经验 → 没有 experience.md，也没有 experienceWritePolicy 落库路径
    assert.equal(rec.experienceWritePolicy.library_write, false)
    assert.equal(rec.experienceWritePolicy.candidate_experience_path, null)
    assert.equal(fsSync.existsSync(path.join('runs', rec.runId, 'experience.md')), false)
    assertLibraryUntouched()
    // result.json 仍存在（红线："任何一步失败都要写 result.json"）
    assert.ok(fsSync.existsSync(path.join('runs', rec.runId, 'result.json')))
  })
})

test('runner: 写 runs 失败 → result.json 落盘 + record.status=failed', async () => {
  await withTmpCwd('rsi-runner-fail', async () => {
    // 让 substrate 的 materialize 抛错 → probe 阶段失败 → runner 应该捕获并标记 failed
    const brokenSubstrate = {
      async materialize() { throw new Error('materialize blew up') },
      async execute() { return { ok: false, trajectory: '', usage: {} } },
      async release() { /* noop */ },
    }
    const library = makeStubLibrary()
    const rec = await improve({}, {
      task: 'fail-test',
      taskId: 'fail-test',
      k: 1,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'x' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      library,
      substrate: brokenSubstrate,
    })
    // runner 应把它包装成 failed 状态
    assert.equal(rec.status, 'failed')
    assert.ok(rec.error && rec.error.includes('materialize'))
    // 仍然写 result.json（红线）
    assert.ok(fsSync.existsSync(path.join('runs', rec.runId, 'result.json')))
  })
})

test('runner: BudgetExceededError 应落 status=budget-exceeded + result.json', async () => {
  await withTmpCwd('rsi-runner-budget', async () => {
    const substrate = makeStubSubstrate({
      trajectories: { base: BASE_TRAJECTORY, invariant: INVARIANT_TRAJECTORY },
    })
    const library = makeStubLibrary()
    const rec = await improve({}, {
      task: 'budget-test',
      taskId: 'budget-test',
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'x' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs', budget: { modelCalls: 0 } },
      library,
      substrate,
    })
    // budget.modelCalls=0 时 probe 会抛 BudgetExceededError（probe.js 入口检查）
    assert.equal(rec.status, 'budget-exceeded')
    assert.ok(rec.error && rec.error.toLowerCase().includes('budget'))
    // 仍写 result.json
    assert.ok(fsSync.existsSync(path.join('runs', rec.runId, 'result.json')))
  })
})

test('BudgetExceededError: 直接测试导出', () => {
  const e = new BudgetExceededError('hi', { budget: { modelCalls: 0 } })
  assert.equal(e.name, 'BudgetExceededError')
  assert.ok(e instanceof Error)
})

/* ------------- R5/P0-1：失败语义（0 候选 / 编辑器超时 → 绝不 status=done） ------------- */

test('runner: 编辑器超时 → status=failed + 证据落盘 + 不再二次探测 base（P1-1）', async () => {
  await withTmpCwd('rsi-runner-editor-timeout', async () => {
    const substrate = makeStubSubstrate({ trajectories: { base: BASE_TRAJECTORY } })
    const proposeStub = async () => ({
      candidates: [],
      dropped: [],
      mode: 'real',
      version: '1.2',
      usage: { modelCalls: 1, tokens: 100, elapsedMs: 90000 },
      editor: { ok: false, error: 'timeout after 90000ms', timedOut: true, timeoutMs: 90000, partialTextChars: 0, partialParse: 'no-text', partialText: '' },
      error: 'editor session failed: timeout after 90000ms',
    })
    const rec = await improve({}, {
      task: 'ledger-1',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs', budget: { modelCalls: 8, tokens: 300000 } },
      substrate,
      propose: proposeStub,
    })

    // 红线：0 候选 / 超时 不得 status=done
    assert.equal(rec.status, 'failed')
    assert.match(rec.error, /timeout/)
    assert.equal(rec.failure.stage, 'propose')
    assert.equal(rec.failure.kind, 'editor-timeout')
    assert.equal(rec.experience, null)
    assert.equal(rec.experienceWritePolicy.library_write, false)
    assert.equal(rec.experienceWritePolicy.candidate_experience_path, null)

    // P1-1：候选为 0 时不再用 labels=[] 二次探测 base —— base 会话只启动 1 次
    assert.equal(substrate.counts.base, 1, `base sessions = ${substrate.counts.base}（应只探测 1 次）`)
    assert.equal(substrate.counts.invariant, undefined)
    assert.equal(substrate.counts.domain, undefined)

    // 编辑器记账（此前 90s 超时被记为 0 calls）
    assert.equal(rec.budget.modelCalls, 1)

    // dropped 单一来源：candidates.json 与 result.json 一致（P2-2）
    const runDir = path.join('runs', rec.runId)
    assert.ok(fsSync.existsSync(path.join(runDir, 'candidates.json')), 'candidates.json must exist even on failure')
    const candidatesDoc = JSON.parse(await fs.readFile(path.join(runDir, 'candidates.json'), 'utf8'))
    const resultDoc = JSON.parse(await fs.readFile(path.join(runDir, 'result.json'), 'utf8'))
    assert.deepEqual(candidatesDoc.dropped, resultDoc.dropped)
    assert.equal(candidatesDoc.candidates.length, 0)
    assert.ok(resultDoc.dropped.some((d) => d.label === '<proposer>' && /timeout/.test(d.reason)))
    // result.json 仍落盘
    assert.equal(resultDoc.status, 'failed')
  })
})

test('runner: propose 返回 0 候选（无 error）→ status=failed（不静默完成）', async () => {
  await withTmpCwd('rsi-runner-no-candidates', async () => {
    const substrate = makeStubSubstrate({ trajectories: { base: BASE_TRAJECTORY } })
    const proposeStub = async () => ({
      candidates: [],
      dropped: [{ label: 'invariant', reason: 'validateTree failed: systemprompt.md is missing' }],
      mode: 'real',
      version: '1.2',
      usage: { modelCalls: 1, tokens: 10, elapsedMs: 5 },
    })
    const rec = await improve({}, {
      task: 'no-candidates',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
      propose: proposeStub,
    })
    assert.equal(rec.status, 'failed')
    assert.equal(rec.failure.kind, 'no-candidates')
    assert.match(rec.error, /no candidates/i)
    assert.equal(substrate.counts.base, 1)
  })
})

test('runner: 超时但已产出候选 → 候选证据保留（harness/editor-partial.json）且 status=failed', async () => {
  await withTmpCwd('rsi-runner-partial-candidates', async () => {
    const substrate = makeStubSubstrate({ trajectories: { base: BASE_TRAJECTORY } })
    const partial = JSON.stringify({ candidates: [{ label: 'invariant', edits: [{ path: 'systemprompt.md', content: 'x' }] }] })
    const proposeStub = async () => ({
      candidates: [{
        label: 'invariant',
        tree: { 'systemprompt.md': 'recovered partial candidate' },
        diff: { added: [], removed: [], modified: ['systemprompt.md'], alwaysOnCharDelta: 4 },
        notes: 'recovered',
      }],
      dropped: [],
      mode: 'real',
      version: '1.2',
      usage: { modelCalls: 1, tokens: 50, elapsedMs: 50 },
      editor: { ok: false, error: 'timeout after 50ms', timedOut: true, timeoutMs: 50, partialTextChars: partial.length, partialParse: 'parsed', partialText: partial, recoveredCandidates: 1 },
      error: 'editor session failed: timeout after 50ms (recovered 1 candidate(s) from partial text)',
    })
    const rec = await improve({}, {
      task: 'partial',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
      propose: proposeStub,
    })
    // 超时仍是失败；但已产出候选不丢
    assert.equal(rec.status, 'failed')
    assert.equal(rec.editor.timedOut, true)
    assert.equal(rec.editor.partial_text_path, 'editor-partial.txt')
    const runDir = path.join('runs', rec.runId)
    assert.ok(fsSync.existsSync(path.join(runDir, 'harness-invariant.json')), 'recovered candidate tree must be persisted')
    const doc = JSON.parse(await fs.readFile(path.join(runDir, 'candidates.json'), 'utf8'))
    assert.equal(doc.candidates.length, 1)
    assert.equal(doc.candidates[0].label, 'invariant')
    assert.equal(await fs.readFile(path.join(runDir, 'editor-partial.txt'), 'utf8'), partial)
    // 失败即停：未再启动候选探测会话
    assert.equal(substrate.counts.invariant, undefined)
  })
})

test('runner: budget.modelCalls = base + 候选 + 编辑器会话 usage 之和（P1-2 记账）', async () => {
  await withTmpCwd('rsi-runner-budget-sum', async () => {
    const substrate = makeStubSubstrate({
      trajectories: { base: BASE_TRAJECTORY, invariant: INVARIANT_TRAJECTORY, domain: DOMAIN_TRAJECTORY },
      usageByLabel: { base: { modelCalls: 2, tokens: 20 }, invariant: { modelCalls: 2, tokens: 30 }, domain: { modelCalls: 2, tokens: 40 } },
    })
    const proposeStub = async () => ({
      candidates: [
        { label: 'invariant', tree: { 'systemprompt.md': 'inv' }, diff: { added: ['scripts/x.js'], removed: [], modified: [], alwaysOnCharDelta: 3 }, notes: '' },
        { label: 'domain', tree: { 'systemprompt.md': 'dom' }, diff: { added: [], removed: [], modified: ['systemprompt.md'], alwaysOnCharDelta: 3 }, notes: '' },
      ],
      dropped: [],
      mode: 'real',
      version: '1.2',
      usage: { modelCalls: 3, tokens: 300, elapsedMs: 10 },
      editor: { ok: true, error: '', timedOut: false, timeoutMs: 300000, partialTextChars: 10, partialParse: 'parsed' },
    })
    const rec = await improve({}, {
      task: 'budget-sum',
      k: 2,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs', budget: { modelCalls: 20, tokens: 300000 } },
      substrate,
      propose: proposeStub,
    })
    assert.equal(rec.status, 'done')
    // base 2 + invariant 2 + domain 2 + editor 3 = 9（编辑器调用此前漏计）
    assert.equal(rec.budget.modelCalls, 9)
    assert.equal(rec.budget.tokens, 390)
    assert.equal(rec.editor.timeoutMs, 300000)
    // 会话启动数 = base 1 + 2 候选（编辑器走的是 propose 桩，不经 substrate）
    assert.deepEqual(substrate.counts, { base: 1, invariant: 1, domain: 1 })
  })
})

/* ------------- R6/P1-1：no-signal 两因可区分 + 门禁不得当成功 ------------- */

test('runner: 有证据但经验文本命中 grader 软过滤 → outcome=no-signal-filtered（不是 no-signal）', async () => {
  await withTmpCwd('rsi-runner-filtered', async () => {
    const substrate = makeStubSubstrate({
      trajectories: { base: ERROR_BASE_TRAJECTORY, invariant: FIXED_CANDIDATE_TRAJECTORY, domain: FIXED_CANDIDATE_TRAJECTORY },
    })
    const rec = await improve({}, {
      // 任务文本里出现评分词 → reflect 的 cue 命中软过滤（grader-keyword）
      task: 'ledger 对账（rubric 只作参考，不属于任务输入）',
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
    })
    assert.equal(rec.status, 'done')
    assert.equal(rec.experience, null)
    // 两因必须可区分：grader 过滤 ≠ 真·无信号
    assert.equal(rec.outcome, 'no-signal-filtered')
    assert.equal(rec.outcomeReason, 'grader-keyword')
    assert.ok(Array.isArray(rec.outcomeDetail.keywords) && rec.outcomeDetail.keywords.includes('rubric'))
    assert.ok(Array.isArray(rec.outcomeDetail.fields) && rec.outcomeDetail.fields.includes('cue'))
    assert.equal(fsSync.existsSync(path.join('runs', rec.runId, 'experience.md')), false)
  })
})

test('runner: done+no-signal 不得被当作成功经验（CLI/记录显式 reason）', async () => {
  await withTmpCwd('rsi-runner-nosignal', async () => {
    const { formatExperienceStatus } = await import('../index.js')
    const substrate = makeStubSubstrate({ trajectories: { base: '', invariant: '', domain: '' } })
    const rec = await improve({}, {
      task: 'no-evidence',
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'noop' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
    })
    assert.equal(rec.status, 'done')
    assert.equal(rec.outcome, 'no-signal')
    const line = formatExperienceStatus(rec, { pathExists: false })
    assert.match(line, /outcome=no-signal/)
    assert.match(line, /not a G2 success/)
  })
})

/* -------------------- R6/P2-3：commit / runnerVersion 溯源 -------------------- */

test('runner: result.json 记录 runnerVersion=2.2 + commit（无 .git → 显式 unknown，不编造）', async () => {
  await withTmpCwd('rsi-runner-commit', async () => {
    const substrate = makeStubSubstrate({
      trajectories: { base: BASE_TRAJECTORY, invariant: INVARIANT_TRAJECTORY, domain: DOMAIN_TRAJECTORY },
    })
    const rec = await improve({}, {
      task: 'ledger-1',
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
    })
    assert.equal(rec.runnerVersion, '2.2')
    assert.equal(typeof rec.commit, 'string')
    assert.match(rec.commit, /^([0-9a-f]{40}|unknown)$/)
    if (rec.commit === 'unknown') assert.equal(rec.commitSource, 'unavailable')
    const parsed = JSON.parse(await fs.readFile(path.join('runs', rec.runId, 'result.json'), 'utf8'))
    assert.equal(parsed.commit, rec.commit)
    assert.equal(parsed.runnerVersion, '2.2')
  })
})

/* ------------- R6/P0-1：任务路径在进入会话前正斜杠化 ------------- */

test('runner: 任务里的 Windows 反斜杠路径 → 会话拿到正斜杠（taskOriginal 可审计）', async () => {
  await withTmpCwd('rsi-runner-taskpath', async () => {
    const winTask = '对账：读取 D:\\Codes\\RSI\\dsh-harness-rsi\\tasks\\t01\\ledger.csv，输出一行 Total: <sum>'
    const substrate = makeStubSubstrate({
      trajectories: { base: BASE_TRAJECTORY, invariant: INVARIANT_TRAJECTORY, domain: DOMAIN_TRAJECTORY },
    })
    const rec = await improve({}, {
      task: winTask,
      k: 2,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
    })
    // 交给会话（base + 候选）的任务文本必须是正斜杠路径
    assert.ok(substrate.seenTasks.length >= 1)
    for (const t of substrate.seenTasks) {
      assert.ok(t.includes('tasks/t01/ledger.csv'), `session task must use forward slashes: ${t}`)
      assert.ok(!t.includes('\\'), `session task must not contain backslashes: ${t}`)
    }
    assert.ok(rec.task.includes('tasks/t01/ledger.csv'))
    assert.equal(rec.taskOriginal, winTask)
    assert.equal(rec.taskPathNormalization, 'windows-backslash-to-forward-slash')
    // TASK.md 记录的是实际使用的（正斜杠）任务文本
    const taskMd = await fs.readFile(path.join('runs', rec.runId, 'TASK.md'), 'utf8')
    assert.ok(taskMd.includes('tasks/t01/ledger.csv'))
    const parsed = JSON.parse(await fs.readFile(path.join('runs', rec.runId, 'result.json'), 'utf8'))
    assert.equal(parsed.taskOriginal, winTask)
  })
})

/* ------------- R6/P1-4：编辑器 300s 超时路径（桩会话，不烧真模） ------------- */

test('runner: cfg.probe.timeoutMs=300000 透传到编辑器，超时记为 editor-timeout + editor.timeoutMs', async () => {
  await withTmpCwd('rsi-runner-editor-300s', async () => {
    const substrate = makeStubSubstrate({ trajectories: { base: BASE_TRAJECTORY } })
    const proposeCalls = []
    const proposeStub = async (input) => {
      proposeCalls.push(input)
      return {
        candidates: [],
        dropped: [],
        mode: 'real',
        version: '1.2',
        usage: { modelCalls: 1, tokens: 100, elapsedMs: 300000 },
        editor: { ok: false, error: 'timeout after 300000ms', timedOut: true, timeoutMs: 300000, partialTextChars: 0, partialParse: 'no-text', partialText: '' },
        error: 'editor session failed: timeout after 300000ms',
      }
    }
    const rec = await improve({}, {
      task: 'ledger-1',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs', probe: { timeoutMs: 300000 }, budget: { modelCalls: 8, tokens: 300000 } },
      substrate,
      propose: proposeStub,
    })
    // runner 把 cfg.probe.timeoutMs 作为 editorTimeoutMs 传给 proposer（配置 → 会话）
    assert.equal(proposeCalls.length, 1)
    assert.equal(proposeCalls[0].editorTimeoutMs, 300000)
    assert.equal(proposeCalls[0].probe.timeoutMs, 300000)
    // 失败如实：超时 → failed + editor-timeout，但 editor.timeoutMs 证据保留
    assert.equal(rec.status, 'failed')
    assert.equal(rec.failure.kind, 'editor-timeout')
    assert.equal(rec.editor.timedOut, true)
    assert.equal(rec.editor.timeoutMs, 300000)
    assert.equal(rec.experience, null)
    assert.equal(rec.partial, false)
  })
})

/* -------- R7/P0：编辑器 toolErrors 降级 → partial（环继续） vs 无可恢复候选 → failed -------- */

const DENIAL = 'tool=? Error: harness-rsi sandbox: tool "list_agents" is not allowed in this session'

test('runner: 编辑器仅 sandbox 拒绝 + 候选已恢复 → status=done + partial=true（不 failed，候选进入 probe）', async () => {
  await withTmpCwd('rsi-runner-partial', async () => {
    const substrate = makeStubSubstrate({
      trajectories: { base: BASE_TRAJECTORY, invariant: INVARIANT_TRAJECTORY, domain: DOMAIN_TRAJECTORY },
    })
    const proposeStub = async () => ({
      candidates: [
        { label: 'invariant', tree: { 'systemprompt.md': 'inv', 'scripts/summarize.js': 'fixed' }, diff: { added: [], removed: [], modified: ['scripts/summarize.js'], alwaysOnCharDelta: 3 }, notes: 'from partial editor' },
        { label: 'domain', tree: { 'systemprompt.md': 'dom', 'scripts/summarize.js': 'buggy' }, diff: { added: [], removed: [], modified: ['systemprompt.md'], alwaysOnCharDelta: 3 }, notes: 'from partial editor' },
      ],
      dropped: [],
      mode: 'real',
      version: '1.3',
      usage: { modelCalls: 2, tokens: 100, elapsedMs: 10 },
      partial: true,
      partialReason: 'editor-sandbox-denial',
      editor: {
        ok: false,
        degraded: true,
        error: '',
        timedOut: false,
        timeoutMs: 300000,
        partialTextChars: 400,
        partialParse: 'parsed',
        recoveredCandidates: 2,
        toolErrors: [DENIAL],
        sandboxDenials: 1,
        fatalToolErrors: 0,
      },
    })
    const rec = await improve({}, {
      task: 'ledger-1',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs', budget: { modelCalls: 8, tokens: 300000 } },
      substrate,
      propose: proposeStub,
    })

    // 红线不变：降级不是失败，环跑完了 → done；但 partial 显式可见。
    assert.equal(rec.status, 'done')
    assert.equal(rec.failure, null)
    assert.equal(rec.partial, true)
    assert.equal(rec.partialReason, 'editor-sandbox-denial')
    assert.equal(rec.editor.degraded, true)
    assert.equal(rec.editor.ok, false)
    assert.deepEqual(rec.editor.toolErrors, [DENIAL])
    // 候选真的进入了 probe（不是只落盘就停）
    assert.equal(rec.candidatesSource, 'probe')
    assert.equal(rec.candidates.length, 1, 'k=1 probes one candidate')
    assert.equal(substrate.counts.invariant, 1)
    // 同源视图：candidates.json.candidates === result.proposalCandidates
    const runDir = path.join('runs', rec.runId)
    const candidatesDoc = JSON.parse(await fs.readFile(path.join(runDir, 'candidates.json'), 'utf8'))
    const resultDoc = JSON.parse(await fs.readFile(path.join(runDir, 'result.json'), 'utf8'))
    assert.equal(candidatesDoc.candidates.length, 2)
    assert.deepEqual(resultDoc.proposalCandidates, candidatesDoc.candidates)
    assert.equal(resultDoc.candidatesSource, 'probe')
    assert.equal(resultDoc.partial, true)
  })
})

test('runner: 编辑器 toolErrors 且无可恢复候选 → status=failed；两文件候选数一致（0）', async () => {
  await withTmpCwd('rsi-runner-partial-fail', async () => {
    const substrate = makeStubSubstrate({ trajectories: { base: BASE_TRAJECTORY } })
    const proposeStub = async () => ({
      candidates: [],
      dropped: [{ label: '<editor>', reason: 'no assistant text before session failure (nothing to recover)' }],
      mode: 'real',
      version: '1.3',
      usage: { modelCalls: 1, tokens: 10, elapsedMs: 5 },
      editor: { ok: false, degraded: true, error: `tool errors in trajectory (1): ${DENIAL}`, timedOut: false, timeoutMs: 300000, partialTextChars: 0, partialParse: 'no-text', toolErrors: [DENIAL], sandboxDenials: 1, fatalToolErrors: 0 },
      error: `editor session failed: tool errors in trajectory (1): ${DENIAL}`,
    })
    const rec = await improve({}, {
      task: 'editor-denied-no-candidates',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
      propose: proposeStub,
    })
    assert.equal(rec.status, 'failed')
    assert.equal(rec.failure.stage, 'propose')
    assert.equal(rec.failure.recoveredCandidates, 0)
    assert.equal(rec.failure.candidatesEnteredProbe, false)
    assert.equal(rec.candidatesSource, 'propose')
    assert.equal(substrate.counts.invariant, undefined, 'no candidate probe when nothing recoverable')
    const runDir = path.join('runs', rec.runId)
    const candidatesDoc = JSON.parse(await fs.readFile(path.join(runDir, 'candidates.json'), 'utf8'))
    const resultDoc = JSON.parse(await fs.readFile(path.join(runDir, 'result.json'), 'utf8'))
    assert.equal(candidatesDoc.candidates.length, 0)
    assert.equal(resultDoc.candidates.length, 0)
    assert.deepEqual(resultDoc.candidates, candidatesDoc.candidates)
  })
})

test('runner: 失败 run 的 result.candidates 与 candidates.json 同源（恢复 2 候选但未进 probe）', async () => {
  await withTmpCwd('rsi-runner-candidates-consistent', async () => {
    const substrate = makeStubSubstrate({ trajectories: { base: BASE_TRAJECTORY } })
    const proposeStub = async () => ({
      candidates: [
        { label: 'invariant', tree: { 'systemprompt.md': 'inv' }, diff: { added: [], removed: [], modified: ['systemprompt.md'], alwaysOnCharDelta: 2 }, notes: 'n1' },
        { label: 'domain', tree: { 'systemprompt.md': 'dom' }, diff: { added: [], removed: [], modified: ['systemprompt.md'], alwaysOnCharDelta: 2 }, notes: 'n2' },
      ],
      dropped: [],
      mode: 'real',
      version: '1.3',
      usage: { modelCalls: 1, tokens: 10, elapsedMs: 5 },
      editor: { ok: false, error: 'editor session failed: process crashed', timedOut: false, timeoutMs: 300000, partialTextChars: 500, partialParse: 'parsed', recoveredCandidates: 2, partialText: '{"candidates":[]}' },
      error: 'editor session failed: process crashed (recovered 2 candidate(s) from partial text)',
    })
    const rec = await improve({}, {
      task: 'propose-failed-with-candidates',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
      propose: proposeStub,
    })
    assert.equal(rec.status, 'failed')
    assert.equal(rec.failure.kind, 'editor-failed')
    assert.equal(rec.failure.recoveredCandidates, 2)
    const runDir = path.join('runs', rec.runId)
    const candidatesDoc = JSON.parse(await fs.readFile(path.join(runDir, 'candidates.json'), 'utf8'))
    const resultDoc = JSON.parse(await fs.readFile(path.join(runDir, 'result.json'), 'utf8'))
    assert.equal(candidatesDoc.candidates.length, 2)
    assert.equal(resultDoc.candidates.length, 2, 'result.candidates must not be [] when candidates.json has recovered ones')
    assert.deepEqual(resultDoc.candidates, candidatesDoc.candidates)
    assert.equal(resultDoc.candidatesSource, 'propose')
    assert.equal(substrate.counts.invariant, undefined, 'failed propose stops before candidate probe')
  })
})

test('runner: base 探测 ENOENT（真实工具错误）→ status=failed（base 语义保持 fatal）', async () => {
  await withTmpCwd('rsi-runner-base-enoent', async () => {
    const substrate = makeStubSubstrate({ baseFailure: true, trajectories: { invariant: INVARIANT_TRAJECTORY } })
    const rec = await improve({}, {
      task: 'ledger-1',
      k: 1,
      mode: 'real',
      baseTree: { 'systemprompt.md': 'base' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
    })
    assert.equal(rec.status, 'failed')
    assert.equal(rec.failure.stage, 'base-probe')
    assert.equal(rec.failure.kind, 'base-not-ok')
    assert.match(rec.failure.detail, /ENOENT/)
    assert.equal(rec.base.ok, false)
    assert.equal(substrate.counts.invariant, undefined, 'base failure must stop before propose/probe')
  })
})

test('runner: signed-zero 输出差异（base -0.00 → 候选 0.00）→ VALUE_FIX → outcome=experience + experience.md', async () => {
  await withTmpCwd('rsi-runner-signed-zero', async () => {
    const t05Base = [
      '[META] session=base',
      '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"D:/Codes/RSI/dsh-harness-rsi/tasks/t05/ledger.csv"}',
      '[OBSERVATION] Total: -0.00',
    ].join('\n')
    const t05Cand = [
      '[META] session=invariant',
      '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"D:/Codes/RSI/dsh-harness-rsi/tasks/t05/ledger.csv"}',
      '[OBSERVATION] Total: 0.00',
    ].join('\n')
    const substrate = makeStubSubstrate({ trajectories: { base: t05Base, invariant: t05Cand } })
    const proposeStub = async () => ({
      candidates: [{
        label: 'invariant',
        tree: { 'systemprompt.md': 'inv', 'scripts/summarize.js': 'console.log("Total: 0.00")' },
        diff: { added: [], removed: [], modified: ['scripts/summarize.js'], alwaysOnCharDelta: 8 },
      }],
      dropped: [],
      mode: 'deterministic',
      version: 'test',
    })
    const rec = await improve({}, {
      task: 't05 ledger signed zero',
      k: 1,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base', 'scripts/summarize.js': 'console.log("Total: -0.00")' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
      propose: proposeStub,
    })
    // T2：修复后的 contrast 让 reflect 有输入 → experience 落 run 目录（仍不写库）
    assert.equal(rec.status, 'done')
    assert.equal(rec.outcome, 'experience')
    assert.equal(rec.outcomeReason, null)
    assert.equal(rec.contrast.fixed.length, 1)
    assert.equal(rec.contrast.fixed[0].changeClass, 'SIGN_FIX')
    assert.equal(rec.contrast.regressions.length, 0)
    assert.ok(rec.experience && rec.experience.cue && rec.experience.lesson && rec.experience.evidence)
    // experience.md 必须真实落盘且没有 "undefined"（旧 reflect 证据模板对 value-fix 会渲染 undefined）
    const expText = await fs.readFile(path.join('runs', rec.runId, 'experience.md'), 'utf8')
    assert.ok(expText.includes('- cue:') && expText.includes('- lesson:') && expText.includes('- evidence:'))
    assert.ok(!expText.includes('undefined'), `experience.md must not contain undefined: ${expText}`)
    assert.ok(expText.includes('SIGN_FIX'))
    // 决策可解释：绑定观察（verify-g2 判据 6 的输入）
    assert.equal(rec.decision.label, 'invariant')
    assert.ok(rec.decision.why.includes('OBSERVATION'))
    assert.ok(rec.decision.why.includes('-0.00'))
    // 库仍未被写
    assertLibraryUntouched()
  })
})

/* ---------- R9/P0-1 + P0-2 + P1-1：k=1 未探测候选不得被选中；denial 不计回归；lesson 一致 ---------- */

test('runner: k=1 只 probe invariant（proposal 还有 domain）→ decision 不选未探测候选；denial 不计回归；lesson 与 fixed 一致', async () => {
  await withTmpCwd('rsi-runner-r9-compose', async () => {
    const baseTraj = [
      '[META] session=base',
      '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"D:/Codes/RSI/dsh-harness-rsi/tasks/t05/ledger.csv"}',
      '[OBSERVATION] Total: -0.00',
    ].join('\n')
    // 真实 R8 真模环形状：一次成功观察 + 两次 read 沙箱拒绝（旧 contrast 会把拒绝计成 2 个回归）
    const candTraj = [
      '[META] session=invariant',
      '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv":"D:/Codes/RSI/dsh-harness-rsi/tasks/t05/ledger.csv"}',
      '[OBSERVATION] Total: 0.00',
      '[ACTION] tool=read step=2 name=read input={"path":"D:/Codes/RSI/dsh-harness-rsi/tasks/t05/expected.txt"}',
      '[ERROR] tool=? Error: harness-rsi sandbox: tool "read" is not allowed in this session',
      '[ACTION] tool=read step=3 name=read input={"path":"D:/Codes/RSI/dsh-harness-rsi/tasks/t05/expected.txt"}',
      '[ERROR] tool=? Error: harness-rsi sandbox: tool "read" is not allowed in this session',
    ].join('\n')
    const substrate = makeStubSubstrate({ trajectories: { base: baseTraj, invariant: candTraj } })
    const proposeStub = async () => ({
      candidates: [
        {
          label: 'invariant',
          tree: { 'systemprompt.md': 'inv', 'scripts/summarize.js': 'console.log("Total: 0.00")' },
          diff: { added: [], removed: [], modified: ['scripts/summarize.js'], alwaysOnCharDelta: 8 },
        },
        {
          label: 'domain',
          tree: { 'systemprompt.md': 'domain', 'scripts/summarize.js': 'console.log("Total: 0.00")' },
          diff: { added: [], removed: [], modified: ['scripts/summarize.js'], alwaysOnCharDelta: 1014 },
        },
      ],
      dropped: [],
      mode: 'deterministic',
      version: 'test',
    })
    const rec = await improve({}, {
      task: 't05 ledger signed zero + read denials',
      k: 1,
      mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base', 'scripts/summarize.js': 'console.log("Total: -0.00")' },
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
      substrate,
      propose: proposeStub,
    })
    assert.equal(rec.status, 'done')
    assert.equal(rec.outcome, 'experience')
    // 只 probe 了 invariant（沙箱只 materialize 一次候选）
    assert.equal(substrate.counts.invariant, 1)
    assert.equal(substrate.counts.domain, undefined)
    // P1-1：denial 单列，不是行为回归
    assert.equal(rec.contrast.fixed.length, 1)
    assert.equal(rec.contrast.fixed[0].changeClass, 'SIGN_FIX')
    assert.equal(rec.contrast.regressions.length, 0)
    assert.equal(rec.contrast.denials.length, 2)
    // P0-1：decision 只可能在已 probe 候选上；未探测的 domain 记录为 excluded
    assert.equal(rec.decision.label, 'invariant')
    assert.equal(rec.decision.confidence, 'high')
    assert.ok(rec.decision.why.includes('OBSERVATION'))
    assert.ok(rec.decision.why.includes('-0.00'))
    assert.deepEqual(rec.decision.excluded, [{ label: 'domain', reason: 'not-probed' }])
    assert.deepEqual(rec.unprobedCandidates, [{ label: 'domain', reason: 'not-probed' }])
    // P0-2：lesson 与 fixed 一致
    assert.ok(rec.experience.lesson.includes('SIGN_FIX'))
    assert.ok(!rec.experience.lesson.includes('did not fix'))
    const expText = await fs.readFile(path.join('runs', rec.runId, 'experience.md'), 'utf8')
    assert.ok(expText.includes('SIGN_FIX'))
    assert.ok(!expText.includes('did not fix'))
    assert.ok(!expText.includes('undefined'))
    const decisionDoc = JSON.parse(await fs.readFile(path.join('runs', rec.runId, 'decision.json'), 'utf8'))
    assert.equal(decisionDoc.decision.label, 'invariant')
    assert.deepEqual(decisionDoc.decision.excluded, [{ label: 'domain', reason: 'not-probed' }])
    assertLibraryUntouched()
  })
})