// plugin/test/proposer.test.js — proposer real 路径（编辑器会话）单元测试。
//
// 0 真实模型：`propose({substrate})` 注入桩 substrate，捕获 execute 入参并返回受控输出。
// 覆盖 R5/P0-2：
//   - 编辑器超时可配置（editorTimeoutMs / cfg.probe.timeoutMs / 兜底 90s）
//   - 超时可以发生在推理中途：失败时**不丢**已产出的正文
//       * 可解析 → 保留候选（partialParse='parsed'）
//       * 不可解析 → 保留正文 + 显式记录原因（partialParse='unparsable'）
//       * 无正文 → 显式 no-text
//   - 正常成功路径仍产出候选

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { propose, resolveEditorTimeoutMs } from '../src/proposer.js'
import { DEFAULT_CONFIG } from '../src/config.js'

const EDITOR_JSON = JSON.stringify({
  candidates: [
    { label: 'invariant', edits: [{ path: 'systemprompt.md', content: 'fixed invariant harness' }], notes: 'n1' },
    { label: 'domain', edits: [{ path: 'guardrails.md', content: 'domain rule' }], notes: 'n2' },
  ],
})

const EDITOR_USAGE = { modelCalls: 1, tokens: 120, elapsedMs: 42 }

/** 桩 substrate：记录 execute 入参，返回受控输出。 */
function makeStubSubstrate(out) {
  const calls = { materialize: [], execute: [], release: 0 }
  return {
    calls,
    async materialize(_ctx, args) {
      calls.materialize.push(args)
      return { sessionId: 's-editor', agent: {}, harnessDir: path.join(os.tmpdir(), 'rsi-proposer-stub', 'harness') }
    },
    async execute(_ctx, _m, opts) {
      calls.execute.push(opts)
      return out
    },
    async release() {
      calls.release += 1
    },
  }
}

async function runPropose({ out, input = {} }) {
  const substrate = makeStubSubstrate(out)
  const res = await propose({
    mode: 'real',
    ctx: { agents: { create: async () => ({}) } },
    task: 'ledger task (sum signed amounts)',
    baseTree: { 'systemprompt.md': 'base harness' },
    baseTrajectory: '[ACTION] node scripts/summarize.js\n[OBSERVATION] Total: 105.25\n',
    substrate,
    ...input,
  })
  return { res, substrate }
}

/* ---------------------------- timeout resolution ---------------------------- */

test('resolveEditorTimeoutMs: 显式 > probe.timeoutMs > budget.timeoutMs > 90s 兜底', () => {
  assert.equal(resolveEditorTimeoutMs({ editorTimeoutMs: 1234, probe: { timeoutMs: 4321 } }), 1234)
  assert.equal(resolveEditorTimeoutMs({ probe: { timeoutMs: 4321 } }), 4321)
  assert.equal(resolveEditorTimeoutMs({ budget: { timeoutMs: 777 } }), 777)
  assert.equal(resolveEditorTimeoutMs({}), 90000)
  assert.equal(resolveEditorTimeoutMs({ editorTimeoutMs: 0 }), 90000, '0/非法值回落到兜底')
})

test('resolveEditorTimeoutMs: 生产配置 DEFAULT_CONFIG.probe.timeoutMs === 300000（R5/P0-2 的真实路径）', () => {
  assert.equal(DEFAULT_CONFIG.probe.timeoutMs, 300000)
  assert.equal(resolveEditorTimeoutMs({ probe: { ...DEFAULT_CONFIG.probe } }), 300000)
})

test('propose(real): 生产配置 probe.timeoutMs=300000 → 编辑器会话超时 300s（R6/P1-4 桩覆盖）', async () => {
  const { substrate } = await runPropose({
    out: { ok: true, assistantText: EDITOR_JSON, usage: EDITOR_USAGE, trajectory: '' },
    input: { probe: { ...DEFAULT_CONFIG.probe } },
  })
  assert.equal(substrate.calls.execute[0].timeoutMs, 300000)
})

test('propose(real): 编辑器会话超时采用显式 editorTimeoutMs（不再硬编码 90s）', async () => {
  const { res, substrate } = await runPropose({
    out: { ok: true, assistantText: EDITOR_JSON, usage: EDITOR_USAGE, trajectory: '' },
    input: { editorTimeoutMs: 1234 },
  })
  assert.equal(substrate.calls.execute.length, 1)
  assert.equal(substrate.calls.execute[0].timeoutMs, 1234)
  assert.equal(substrate.calls.execute[0].label, 'editor')
  assert.equal(substrate.calls.execute[0].acceptTextOnly, true)
  assert.equal(res.candidates.length, 2)
})

test('propose(real): 未显式给 timeout 时采用 cfg.probe.timeoutMs（配置可调）', async () => {
  const { substrate } = await runPropose({
    out: { ok: true, assistantText: EDITOR_JSON, usage: EDITOR_USAGE, trajectory: '' },
    input: { probe: { timeoutMs: 4321 } },
  })
  assert.equal(substrate.calls.execute[0].timeoutMs, 4321)
})

/* ------------------------------ failure paths ------------------------------ */

test('propose(real): 超时 + 无正文 → 0 候选，显式 no-text（不静默）', async () => {
  const { res } = await runPropose({
    out: { ok: false, error: 'timeout after 1234ms', assistantText: '', usage: { modelCalls: 1, tokens: 0, elapsedMs: 1234 }, trajectory: '' },
    input: { editorTimeoutMs: 1234 },
  })
  assert.match(res.error, /editor session failed: timeout/i)
  assert.equal(res.candidates.length, 0)
  assert.equal(res.editor.timedOut, true)
  assert.equal(res.editor.timeoutMs, 1234)
  assert.equal(res.editor.partialParse, 'no-text')
  assert.ok(res.dropped.some((d) => d.label === '<editor>'), 'failure must be recorded in dropped[]')
})

test('propose(real): 超时 + 已产出可解析正文 → 保留候选（不丢已产出内容）', async () => {
  const { res } = await runPropose({
    out: { ok: false, error: 'timeout after 1234ms', assistantText: EDITOR_JSON, usage: { modelCalls: 1, tokens: 120, elapsedMs: 1234 }, trajectory: '' },
    input: { editorTimeoutMs: 1234 },
  })
  // 仍是失败（超时不等于成功），但候选被恢复并原样返回给 runner 落盘
  assert.match(res.error, /timeout/i)
  assert.match(res.error, /recovered 2 candidate/)
  assert.equal(res.candidates.length, 2)
  assert.deepEqual(res.candidates.map((c) => c.label), ['invariant', 'domain'])
  assert.equal(res.editor.timedOut, true)
  assert.equal(res.editor.partialParse, 'parsed')
  assert.equal(res.editor.recoveredCandidates, 2)
  assert.equal(res.editor.partialText, EDITOR_JSON, 'raw partial text must be preserved as evidence')
})

test('propose(real): 超时 + 正文不可解析 → 保留正文 + 显式记录原因', async () => {
  const partial = 'I am still reasoning about the ledger... {"candidates": [{"label":'
  const { res } = await runPropose({
    out: { ok: false, error: 'timeout after 50ms', assistantText: partial, usage: { modelCalls: 1, tokens: 90, elapsedMs: 50 }, trajectory: '' },
    input: { editorTimeoutMs: 50 },
  })
  assert.equal(res.candidates.length, 0)
  assert.match(res.error, /timeout/i)
  assert.equal(res.editor.partialParse, 'unparsable')
  assert.match(res.editor.partialReason, /JSON/i)
  assert.equal(res.editor.partialText, partial)
  assert.ok(res.dropped.some((d) => /partial text unparsable/.test(d.reason)))
})

test('propose(real): 正常返回但正文不可解析 → 0 候选 + error（不假装成功）', async () => {
  const { res } = await runPropose({
    out: { ok: true, error: '', assistantText: 'no json here', usage: EDITOR_USAGE, trajectory: '' },
  })
  assert.equal(res.candidates.length, 0)
  assert.match(res.error, /editor reply unparsable/)
  assert.equal(res.editor.ok, true)
  assert.equal(res.editor.partialParse, 'unparsable')
})

/* -------- R7/P0：编辑器工具面降级（sandbox 拒绝非致命，只有无可恢复候选才 error） -------- */

const DENIAL = 'tool=? Error: harness-rsi sandbox: tool "list_agents" is not allowed in this session'
const DENIAL_CLASSES = { total: 1, fatal: [], sandboxDenials: [DENIAL] }

test('propose(real): 编辑器仅 sandbox 拒绝（substrate 已降级）+ 可解析正文 → partial success（无 error）', async () => {
  const { res } = await runPropose({
    out: {
      ok: true,
      degraded: true,
      degradedReason: 'sandbox-denial-only',
      assistantText: EDITOR_JSON,
      usage: EDITOR_USAGE,
      trajectory: '[ERROR] tool=list_agents ' + DENIAL,
      toolErrors: [DENIAL],
      toolErrorClasses: DENIAL_CLASSES,
    },
  })
  assert.equal(res.error, undefined, 'recovered candidates must not surface a fatal error')
  assert.equal(res.partial, true)
  assert.equal(res.partialReason, 'editor-sandbox-denial')
  assert.equal(res.candidates.length, 2)
  // 证据不丢：工具错误与分类都留在 editor 里
  assert.equal(res.editor.degraded, true)
  assert.equal(res.editor.ok, false)
  assert.deepEqual(res.editor.toolErrors, [DENIAL])
  assert.equal(res.editor.sandboxDenials, 1)
  assert.equal(res.editor.fatalToolErrors, 0)
  assert.equal(res.editor.partialParse, 'parsed')
})

test('propose(real): 防御层——out.ok=false 但仅 sandbox 拒绝 + 可恢复候选 → partial success', async () => {
  const { res } = await runPropose({
    out: {
      ok: false,
      error: `tool errors in trajectory (1): ${DENIAL}`,
      assistantText: EDITOR_JSON,
      usage: EDITOR_USAGE,
      trajectory: '',
      toolErrors: [DENIAL],
      toolErrorClasses: DENIAL_CLASSES,
    },
  })
  assert.equal(res.error, undefined)
  assert.equal(res.partial, true)
  assert.equal(res.candidates.length, 2)
  assert.equal(res.editor.ok, false)
  assert.equal(res.editor.degraded, true)
  assert.equal(res.editor.recoveredCandidates, 2)
})

test('propose(real): 仅 sandbox 拒绝 + 无可恢复正文 → error（0 候选，仍失败）', async () => {
  const { res } = await runPropose({
    out: {
      ok: false,
      error: `tool errors in trajectory (1): ${DENIAL}`,
      assistantText: '',
      usage: EDITOR_USAGE,
      trajectory: '',
      toolErrors: [DENIAL],
      toolErrorClasses: DENIAL_CLASSES,
    },
  })
  assert.equal(res.candidates.length, 0)
  assert.match(res.error, /editor session failed/)
  assert.equal(res.partial, undefined)
  assert.equal(res.editor.partialParse, 'no-text')
})

test('propose(real): 仅 sandbox 拒绝 + 正文不可解析 → error（无可恢复候选才 error）', async () => {
  const { res } = await runPropose({
    out: {
      ok: false,
      error: `tool errors in trajectory (1): ${DENIAL}`,
      assistantText: 'still reasoning, no json',
      usage: EDITOR_USAGE,
      trajectory: '',
      toolErrors: [DENIAL],
      toolErrorClasses: DENIAL_CLASSES,
    },
  })
  assert.equal(res.candidates.length, 0)
  assert.match(res.error, /editor session failed/)
  assert.equal(res.editor.partialParse, 'unparsable')
})
