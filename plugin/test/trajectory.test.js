// plugin/test/trajectory.test.js — trajectory.js 单元测试（纯函数 + 注入 stub 的 readTrajectory）。
// 0 真实模型调用；不依赖 DSH ctx（readTrajectory 用注入的 sessionQuery stub）。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  GRAMMAR_VERSION,
  renderTrajectory,
  normalizeEvent,
  extractEvents,
  readTrajectory,
} from '../src/trajectory.js'

/* ---------------------------- 原始事件样本（实测 DSH SessionEvent 形状） ---------------------------- */

const userMsg = {
  type: 'user/message', seq: 0, time: 0,
  data: { role: 'user', content: [{ type: 'text', text: 'hello world' }], source: { kind: 'user' } },
}

const toolCall = {
  type: 'tool/call', seq: 1, time: 1,
  data: { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{"command":"node scripts/summarize.js ledger.csv"}' },
}

const toolResultOk = {
  type: 'tool/result', seq: 2, time: 2,
  data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'Total: 105.25' }], isError: false } },
}

const toolResultErr = {
  type: 'tool/result', seq: 3, time: 3,
  data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'ENOENT: ledger.csv not found' }], isError: true } },
}

const assistantMsg = {
  type: 'assistant/message', seq: 4, time: 4,
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
}

test('GRAMMAR_VERSION 固定', () => {
  assert.equal(GRAMMAR_VERSION, '1.0')
})

test('renderTrajectory: 原始事件 → 统一文法 [ACTION]/[OBSERVATION]/[ERROR]/[META]', () => {
  const { text, stats } = renderTrajectory([userMsg, toolCall, toolResultOk, toolResultErr, assistantMsg])
  assert.ok(text.includes('[META] user=hello world'), text)
  assert.ok(text.includes('[ACTION]'), text)
  assert.ok(text.includes('tool=pwsh'), text)
  assert.ok(text.includes('step=1'), text)
  assert.ok(text.includes('input={"command":"node scripts/summarize.js ledger.csv"}'), text)
  assert.ok(text.includes('[OBSERVATION] Total: 105.25'), text)
  assert.ok(text.includes('[ERROR]'), text)
  assert.ok(text.includes('ENOENT: ledger.csv not found'), text)
  assert.ok(text.includes('[META] assistant=done'), text)
  assert.equal(stats.actions, 1)
  assert.equal(stats.observations, 1)
  assert.equal(stats.errors, 1)
})

test('renderTrajectory: 截断带 …[truncated N chars] 标记', () => {
  const longObs = { type: 'tool/result', seq: 1, time: 1, data: { message: { content: [{ type: 'text', text: 'x'.repeat(100) }], isError: false } } }
  const { text } = renderTrajectory([longObs], { obsTrunc: 10 })
  assert.ok(text.includes('…[truncated 90 chars]'), text)
})

test('renderTrajectory: 未识别事件类型 → dropped 计数，不产出行', () => {
  const unknown = { type: 'request/header', seq: 1, time: 1, data: { header: {} } }
  const { text, stats } = renderTrajectory([unknown, toolResultOk])
  assert.equal(stats.dropped, 1)
  assert.ok(!text.includes('[META]'), text)
  assert.ok(text.includes('[OBSERVATION] Total: 105.25'), text)
})

test('renderTrajectory: maxBlocks 截断', () => {
  const events = [toolCall, toolResultOk, toolResultOk, toolResultOk]
  const { stats } = renderTrajectory(events, { maxBlocks: 2 })
  assert.equal(stats.blocks, 2)
})

test('normalizeEvent: 兼容裸 DSH 形状', () => {
  assert.equal(normalizeEvent(toolCall).kind, 'tool-call')
  assert.equal(normalizeEvent(toolCall).toolName, 'pwsh')
  assert.equal(normalizeEvent(toolCall).args, '{"command":"node scripts/summarize.js ledger.csv"}')
  assert.equal(normalizeEvent(toolResultOk).kind, 'tool-result')
  assert.equal(normalizeEvent(toolResultErr).isError, true)
  assert.equal(normalizeEvent(assistantMsg).kind, 'assistant-text')
  assert.equal(normalizeEvent(userMsg).kind, 'user-text')
  // 未知/无意义类型 → null
  assert.equal(normalizeEvent({ type: 'turn/start', data: { turn: 1 } }), null)
  assert.equal(normalizeEvent(null), null)
})

test('extractEvents: 多形状兼容', () => {
  assert.deepEqual(extractEvents([1, 2]), [1, 2])
  assert.deepEqual(extractEvents({ events: [3] }), [3])
  assert.deepEqual(extractEvents({ entries: [4] }), [4])
  assert.deepEqual(extractEvents({ snapshot: { events: [5] } }), [5])
  assert.equal(extractEvents({ foo: 1 }), null)
})

test('readTrajectory: readSession 成功路径（返回 text/stats/source/raw）', async () => {
  const ctx = {
    sessionQuery: {
      readSession: async () => ({ session: { id: 's1' }, inheritedEventCount: 0, events: [toolCall, toolResultOk, assistantMsg] }),
    },
  }
  const out = await readTrajectory(ctx, { sessionId: 's1' })
  assert.ok(out.text.includes('[ACTION] tool=pwsh'), out.text)
  assert.ok(out.text.includes('[OBSERVATION] Total: 105.25'), out.text)
  assert.equal(out.source, 'sessionQuery')
  assert.ok(Array.isArray(out.raw))
  assert.equal(out.stats.observations, 1)
})

test('readTrajectory: readSession 失败时退 readSurface', async () => {
  const ctx = {
    sessionQuery: {
      readSession: async () => { throw new Error('SESSION_QUERY_SESSION_NOT_FOUND') },
      readSurface: async () => ({ session: { id: 's2' }, events: [toolResultOk] }),
    },
  }
  const out = await readTrajectory(ctx, { sessionId: 's2' })
  assert.ok(out.text.includes('[OBSERVATION] Total: 105.25'), out.text)
  assert.equal(out.source, 'sessionQuery')
})

test('readTrajectory: sessionId 缺失 → 显式错误（不静默空轨迹）', async () => {
  const ctx = { sessionQuery: { readSession: async () => ({ events: [] }) } }
  const out = await readTrajectory(ctx, {})
  assert.equal(out.text, '')
  assert.ok(out.error && out.error.includes('sessionId required'))
})

test('readTrajectory: sessionQuery 不可用且无落盘 → 显式错误（不静默）', async () => {
  const ctx = {} // 无 sessionQuery
  const out = await readTrajectory(ctx, { sessionId: 'missing-session-xyz' })
  assert.equal(out.text, '')
  assert.equal(out.source, 'failed')
  assert.ok(out.error && out.error.includes('sessionQuery unavailable'))
})
