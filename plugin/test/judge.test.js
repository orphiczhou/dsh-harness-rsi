// plugin/test/judge.test.js — R13/P1-4 结构化 judge（0 网络、0 模型）。
//
// 验收（loop A/B round-9 §5 P1-4）：
//   - **默认 disabled**：judge() 返回与历史 stub **逐字一致**的对象；runner 默认路径不写 judge.json、
//     不创建会话、不新增模型调用（三回放也不回退——见 spike 侧）；
//   - 启用时：结构化 verdicts（label/better/why/evidence）；结构化失败 → `{verdicts:[],degraded:true}`
//     且**不阻塞**（status 仍 done）；
//   - 预算：judge 会话的 modelCalls/tokens **计入** `result.budget`（越线 → budget-exceeded，不漏记）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { judge, parseJudgeVerdicts, JUDGE_VERSION, JUDGE_SYSTEM_PROMPT } from '../src/judge.js'
import { improve } from '../src/runner.js'
import { BASE_TRAJECTORY, INVARIANT_TRAJECTORY } from './fixtures/loop/trajectories.js'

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

function assistantEvent(text, tokens = 7) {
  return {
    type: 'assistant/message',
    data: {
      message: { content: [{ type: 'text', text }] },
      usage: { totalTokens: tokens },
    },
  }
}

function stubSession({ reply, tokens = 7, createCalls }) {
  const agent = {
    followup() { if (createCalls) createCalls.followups += 1 },
    async whenIdle() { /* noop */ },
    cancel() { /* noop */ },
  }
  return {
    createSession: async () => {
      if (createCalls) createCalls.created += 1
      return { agent, dispose() { /* noop */ } }
    },
    readSession: async () => [assistantEvent(reply, tokens)],
  }
}

function fakeHostCtx({ reply, tokens = 7, calls, eventCount = 1 }) {
  const agent = { followup() { calls.followups += 1 }, async whenIdle() { /* noop */ }, cancel() { /* noop */ } }
  return {
    agents: {
      create: async () => { calls.created += 1; return { agent, dispose() { /* noop */ } } },
    },
    sessionQuery: {
      readSession: async () => ({ events: Array.from({ length: eventCount }, () => assistantEvent(reply, tokens)) }),
    },
    get: () => ({ currentSelection: () => ({ provider: 'mock', model: 'mock-1' }) }),
  }
}

function makeStubSubstrate(usage = {}) {
  return {
    async materialize(_ctx, { tree, label, runId }) {
      return { sessionId: `s-${label}-${runId}`, agent: { label, runId }, applyCount: 1, async undo() { /* noop */ } }
    },
    async execute(_ctx, m) {
      const lbl = m.agent.label
      return {
        ok: true,
        error: '',
        trajectory: lbl === 'base' ? BASE_TRAJECTORY : INVARIANT_TRAJECTORY,
        deliverable: null,
        usage: { modelCalls: 0, tokens: 0, elapsedMs: 0, ...(usage[lbl] || {}) },
      }
    },
    async release() { /* noop */ },
  }
}

/* ------------------------------ 默认 disabled ------------------------------ */

test('judge: 默认 disabled → 返回与旧 stub 逐字一致的对象，且不创建会话', async () => {
  const calls = { created: 0 }
  const ctx = { agents: { create() { calls.created += 1; throw new Error('judge must not create a session when disabled') } } }
  const r = await judge(ctx, {
    base: { trajectory: BASE_TRAJECTORY },
    candidates: [{ label: 'invariant', trajectory: INVARIANT_TRAJECTORY }],
    task: 'x',
  })
  assert.deepEqual(r, { verdicts: [], degraded: true, reason: 'judge not yet wired (G2 milestone)' })
  assert.equal(calls.created, 0)
  // 显式 enabled:false 同样走 disabled 路径
  const r2 = await judge(ctx, { base: { trajectory: '' }, candidates: [], task: 'x', cfg: { judge: { enabled: false } } })
  assert.deepEqual(r2, { verdicts: [], degraded: true, reason: 'judge not yet wired (G2 milestone)' })
  assert.equal(calls.created, 0)
})

/* ------------------------------ 启用 + 结构化 ------------------------------ */

test('judge: enabled + 合法 JSON → 结构化 verdicts（label/better/why/evidence），usage 可记账', async () => {
  const reply = JSON.stringify({
    verdicts: [{ label: 'invariant', better: true, why: 'fixes the total', evidence: 'Total: 85.15' }],
  })
  const r = await judge({}, {
    base: { trajectory: BASE_TRAJECTORY },
    candidates: [{ label: 'invariant', trajectory: INVARIANT_TRAJECTORY }],
    task: 'x',
    cfg: { judge: { enabled: true, timeoutMs: 5000 } },
    _deps: stubSession({ reply, tokens: 11 }),
  })
  assert.equal(r.degraded, false)
  assert.equal(r.enabled, true)
  assert.equal(r.version, JUDGE_VERSION)
  assert.equal(r.outputSchemaOk, true)
  assert.equal(r.verdicts.length, 1)
  assert.deepEqual(r.verdicts[0], { label: 'invariant', better: true, why: 'fixes the total', evidence: 'Total: 85.15' })
  assert.equal(r.usage.modelCalls, 1)
  assert.equal(r.usage.tokens, 11)
  // judge prompt 是结构化的（system prompt + 明确 schema）
  assert.match(JUDGE_SYSTEM_PROMPT, /STRICT JSON/)
})

test('judge: 结构化失败（非 JSON / schema 不符 / 未知 label）→ {verdicts:[], degraded:true}，不抛', async () => {
  const ctx = {}
  for (const reply of ['invariant looks better to me', '{not json}', '{"verdicts":[{"label":"nope","better":true}]}']) {
    const r = await judge(ctx, {
      base: { trajectory: 'base' },
      candidates: [{ label: 'invariant', trajectory: 'cand' }],
      task: 'x',
      cfg: { judge: { enabled: true, timeoutMs: 5000 } },
      _deps: stubSession({ reply }),
    })
    assert.equal(r.degraded, true, reply)
    assert.deepEqual(r.verdicts, [], reply)
    assert.equal(typeof r.reason, 'string')
    assert.equal(r.enabled, true)
  }
  // 无宿主 API → degraded（不抛）
  const noHost = await judge({}, {
    base: { trajectory: 'base' }, candidates: [{ label: 'invariant', trajectory: 'cand' }], task: 'x',
    cfg: { judge: { enabled: true } },
  })
  assert.equal(noHost.degraded, true)
  assert.match(noHost.reason, /ctx\.agents\.create unavailable/)
})

test('parseJudgeVerdicts: 容忍思维链噪声，过滤未知 label / 非布尔 better', () => {
  const text = 'reasoning...\n{"verdicts":[{"label":"invariant","better":true,"why":"ok","evidence":"e"},{"label":"ghost","better":true},{"label":"domain","better":"yes"}]}\nmore'
  const p = parseJudgeVerdicts(text, ['invariant', 'domain'])
  assert.equal(p.ok, true)
  assert.deepEqual(p.verdicts, [{ label: 'invariant', better: true, why: 'ok', evidence: 'e' }])
  assert.deepEqual(p.rejected.map((x) => x.reason), ['unknown-label', 'better-not-boolean'])
  assert.equal(parseJudgeVerdicts('no json here', ['x']).ok, false)
})

/* ------------------------------ runner 接线（0 模型） ------------------------------ */

test('runner: judge 默认 disabled → 无 judge.json / 无 record.judge / 无 judge 会话', async () => {
  await withTmpCwd('rsi-judge-disabled', async () => {
    const calls = { created: 0, followups: 0 }
    const ctx = { agents: { create: async () => { calls.created += 1; throw new Error('no sessions expected') } } }
    const rec = await improve(ctx, {
      task: 'ledger-1', k: 1, mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      substrate: makeStubSubstrate(),
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
    })
    assert.equal(rec.status, 'done')
    assert.equal(rec.judge, undefined)
    assert.equal(calls.created, 0)
    const judgeFile = path.join('runs', rec.runId, 'judge.json')
    assert.equal(await fs.stat(judgeFile).then(() => true).catch(() => false), false)
  })
})

test('runner: judge enabled → verdicts 进 result/judge.json，judge usage 计入 budget', async () => {
  await withTmpCwd('rsi-judge-enabled', async () => {
    const calls = { created: 0, followups: 0 }
    const reply = JSON.stringify({ verdicts: [{ label: 'invariant', better: true, why: 'fixed', evidence: 'Total: 85.15' }] })
    const rec = await improve(fakeHostCtx({ reply, tokens: 7, calls }), {
      task: 'ledger-1', k: 1, mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      substrate: makeStubSubstrate(),
      cfg: {
        libraryRoot: '.dsh/harness-library', runsDir: 'runs',
        judge: { enabled: true, timeoutMs: 5000 },
      },
    })
    assert.equal(rec.status, 'done')
    assert.equal(calls.created, 1, 'enabled judge creates exactly one judge session')
    assert.equal(rec.judge.enabled, true)
    assert.equal(rec.judge.degraded, false)
    assert.equal(rec.judge.verdicts.length, 1)
    assert.equal(rec.judge.verdicts[0].label, 'invariant')
    // 预算：judge 的 1 call / 7 tokens 必须计入（漏记即违规）
    assert.equal(rec.judge.usage.modelCalls, 1)
    assert.equal(rec.budget.modelCalls, 1)
    assert.equal(rec.budget.tokens, 7)
    const onDisk = JSON.parse(await fs.readFile(path.join('runs', rec.runId, 'judge.json'), 'utf8'))
    assert.equal(onDisk.verdicts[0].label, 'invariant')
    const manifest = JSON.parse(await fs.readFile(path.join('runs', rec.runId, 'manifest.json'), 'utf8'))
    assert.ok(manifest.artifacts.some((a) => a.path === 'judge.json'))
  })
})

test('runner: judge enabled 但结构化失败 → degraded 不阻塞（status=done，verdicts=[]）', async () => {
  await withTmpCwd('rsi-judge-degraded', async () => {
    const calls = { created: 0, followups: 0 }
    const rec = await improve(fakeHostCtx({ reply: 'I cannot answer in JSON', tokens: 3, calls }), {
      task: 'ledger-1', k: 1, mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      substrate: makeStubSubstrate(),
      cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs', judge: { enabled: true, timeoutMs: 5000 } },
    })
    assert.equal(rec.status, 'done')
    assert.equal(rec.failure, null)
    assert.equal(rec.judge.degraded, true)
    assert.deepEqual(rec.judge.verdicts, [])
    assert.equal(rec.budget.modelCalls, 1)
  })
})

test('runner: judge 会话越线 → budget-exceeded（judge 调用不得漏记）', async () => {
  await withTmpCwd('rsi-judge-budget', async () => {
    const calls = { created: 0, followups: 0 }
    const reply = JSON.stringify({ verdicts: [{ label: 'invariant', better: true, why: 'x', evidence: 'y' }] })
    const rec = await improve(fakeHostCtx({ reply, tokens: 3, calls }), {
      task: 'ledger-1', k: 1, mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      substrate: makeStubSubstrate(),
      cfg: {
        libraryRoot: '.dsh/harness-library', runsDir: 'runs',
        budget: { modelCalls: 0, tokens: 300000, wallMs: 900000 },
        judge: { enabled: true, timeoutMs: 5000 },
      },
    })
    // 预算 0：base 探测前即 hard-stop（judge 根本不会跑）——记录 judge 未执行，不伪造 usage
    assert.equal(rec.status, 'budget-exceeded')
    assert.equal(rec.judge, undefined)
  })

  await withTmpCwd('rsi-judge-budget2', async () => {
    const calls = { created: 0, followups: 0 }
    const reply = JSON.stringify({ verdicts: [{ label: 'invariant', better: true, why: 'x', evidence: 'y' }] })
    // judge 会话真实发生 2 次模型调用（2 条 assistant/message）；预算上限 1 → 必须在 judge 阶段 hard-stop。
    const rec = await improve(fakeHostCtx({ reply, tokens: 3, calls, eventCount: 2 }), {
      task: 'ledger-1', k: 1, mode: 'deterministic',
      baseTree: { 'systemprompt.md': 'base' },
      substrate: makeStubSubstrate(),
      cfg: {
        libraryRoot: '.dsh/harness-library', runsDir: 'runs',
        budget: { modelCalls: 1, tokens: 300000, wallMs: 900000 },
        judge: { enabled: true, timeoutMs: 5000 },
      },
    })
    assert.equal(rec.status, 'budget-exceeded')
    assert.equal(rec.failure.stage, 'judge')
    // judge 的用量已记账（先记账再抛，证据保留），不得漏记
    assert.equal(rec.budget.modelCalls, 2)
    assert.equal(rec.judge.usage.modelCalls, 2)
  })
})
