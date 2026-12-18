// plugin/test/substrate.test.js — substrate.js 单元测试（注入 stub ctx/agent，0 真实模型调用）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { materialize, execute, release, resolveSessionCallCap, detectToolErrors, classifyToolErrors, classifyToolError, summarizeAssistantEvents, pickAssistantText } from '../src/substrate.js'

async function withTmpCwd(prefix, fn) {
  const old = process.cwd()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    process.chdir(root)
    return await fn(root)
  } finally {
    try { process.chdir(old) } catch { /* noop */ }
    try { await fs.rm(root, { recursive: true, force: true }) } catch { /* noop */ }
  }
}

/** 注入 stub：ctx.agents.create 捕获 setup 并对 agentCtx 注册面做记录。 */
function makeAgentsCtx({ sectionThrows = false } = {}) {
  const captured = {
    options: null,
    sections: [],
    skills: [],
    tools: [],
    disposed: false,
  }
  const handle = {
    agent: { id: 'agent-1' },
    dispose: async () => { captured.disposed = true },
  }
  const agentCtx = {
    systemPrompt: {
      section: (s) => {
        if (sectionThrows) throw new Error('prompt section invalid: order must be a finite number')
        captured.sections.push(s)
        return () => {}
      },
    },
    skills: { register: (s) => { captured.skills.push(s); return () => {} } },
    tools: { register: (t) => { captured.tools.push(t) } },
  }
  const ctx = {
    agents: {
      create: async (options) => {
        captured.options = options
        if (typeof options.setup === 'function') options.setup(agentCtx, handle.agent)
        return handle
      },
    },
  }
  return { ctx, captured, handle }
}

const TREE = {
  'systemprompt.md': 'C1 system prompt',
  'guardrails.md': 'C2 guardrails',
  'LongTermMEMORY.md': 'C3 memory',
  'tool_descriptions/tool_guidance.md': 'C4 tool guidance',
  'skills/ledger-reconcile/SKILL.md': '---\ndescription: reconcile the ledger\n---\n# body\n',
  'scripts/summarize.js': 'console.log("Total: 105.25")',
  'sub_agents/checker/AGENT.md': 'subagent',
  'plugin/foo.js': 'plugin',
}

test('materialize: C1–C4 prompt sections（order 100+）+ C6 skill 注册 + 返回 {sessionId,agent,undo}', async () => {
  await withTmpCwd('rsi-mat', async () => {
    const { ctx, captured } = makeAgentsCtx()
    const m = await materialize(ctx, { tree: TREE, sessionId: 's-1', agentOptions: { provider: 'mock', model: 'mock-1' } })

    assert.equal(m.sessionId, 's-1')
    assert.ok(m.agent)
    assert.equal(typeof m.undo, 'function')

    // agentOptions 透传给 create
    assert.deepEqual(captured.options.agentOptions, { provider: 'mock', model: 'mock-1' })
    // C1–C4 顺序注册，order 均 100+
    const sectionOrders = captured.sections.filter((s) => /^rsi:c[1-4]$/.test(s.name)).map((s) => s.order)
    assert.deepEqual(sectionOrders, [100, 110, 120, 130])
    assert.ok(captured.sections.every((s) => s.order >= 100))

    // C6 skill 注册
    assert.equal(captured.skills.length, 1)
    assert.equal(captured.skills[0].name, 'ledger-reconcile')
    assert.equal(captured.skills[0].description, 'reconcile the ledger')
    assert.ok(captured.skills[0].content.includes('# body'))
  })
})

test('materialize 负例: setup 注册非法 section 抛错 → 记入 errors 不静默', async () => {
  await withTmpCwd('rsi-mat-neg', async () => {
    const { ctx } = makeAgentsCtx({ sectionThrows: true })
    const m = await materialize(ctx, { tree: { 'systemprompt.md': 'x' }, sessionId: 's-2' })
    // 不抛：错误被记录，materialize 仍返回
    assert.ok(Array.isArray(m.errors))
    assert.ok(m.errors.some((e) => e.includes('section C1') || e.includes('section')))
  })
})

test('materialize 失败路径: ctx.agents.create 抛错 → materialize 显式抛错（不静默）', async () => {
  await withTmpCwd('rsi-mat-fail', async () => {
    const ctx = { agents: { create: async () => { throw new Error('create blew up') } } }
    await assert.rejects(
      () => materialize(ctx, { tree: TREE, sessionId: 's-3' }),
      /materialize: agents\.create failed: create blew up/,
    )
  })
})

test('materialize 失败路径: ctx.agents.create 不可用 → 显式抛错', async () => {
  await withTmpCwd('rsi-mat-unavail', async () => {
    await assert.rejects(
      () => materialize({ agents: {} }, { tree: TREE }),
      /ctx\.agents\.create unavailable/,
    )
  })
})

test('execute: followup(UserMessage) → whenIdle → 读轨迹 → RunRef.ok', async () => {
  await withTmpCwd('rsi-exec', async () => {
    const calls = { followupArg: null, whenIdleCalled: false, cancelArg: null }
    const agent = {
      followup: (msg) => { calls.followupArg = msg },
      whenIdle: async () => { calls.whenIdleCalled = true },
      cancel: (cause) => { calls.cancelArg = cause },
    }
    const materialized = { sessionId: 's-1', agent }
    const ctx = {
      sessionQuery: {
        readSession: async () => ({
          events: [{
            type: 'tool/result', seq: 1, time: 1,
            data: { message: { content: [{ type: 'text', text: 'Total: 105.25' }], isError: false } },
          }],
        }),
      },
    }
    const out = await execute(ctx, materialized, { task: 'hello', timeoutMs: 1000 })

    assert.equal(out.ok, true)
    // followup 收到的是完整 UserMessage 对象（外置 bundle 不能 import createUserMessage）
    assert.equal(calls.followupArg.role, 'user')
    assert.equal(calls.followupArg.content[0].text, 'hello')
    assert.equal(calls.followupArg.source.kind, 'user')
    assert.equal(typeof calls.followupArg.id, 'string')
    assert.ok(calls.whenIdleCalled)
    assert.ok(out.trajectory.includes('[OBSERVATION] Total: 105.25'))
    assert.equal(out.usage.modelCalls, 0)
  })
})

test('execute: 超时 → cancel({kind:user}) + ok:false error=timeout', async () => {
  await withTmpCwd('rsi-exec-timeout', async () => {
    const calls = { cancelArg: null }
    const agent = {
      followup: () => {},
      whenIdle: () => new Promise(() => {}), // 永不 resolve
      cancel: (cause) => { calls.cancelArg = cause },
    }
    const materialized = { sessionId: 's-2', agent }
    const ctx = { sessionQuery: { readSession: async () => ({ events: [] }) } }
    const out = await execute(ctx, materialized, { task: 'hello', timeoutMs: 50 })

    assert.equal(out.ok, false)
    assert.ok(out.error.includes('timeout'), out.error)
    assert.deepEqual(calls.cancelArg, { kind: 'user' })
  })
})

test('execute: agent 缺 followup → 显式 ok:false', async () => {
  await withTmpCwd('rsi-exec-nofu', async () => {
    const out = await execute({}, { sessionId: 's-3', agent: {} }, { task: 'x' })
    assert.equal(out.ok, false)
    assert.ok(out.error.includes('followup unavailable'))
  })
})

test('release: 调用 undo（会话回收）', async () => {
  let undone = false
  await release({}, { undo: async () => { undone = true } })
  assert.equal(undone, true)
})

test('resolveSessionCallCap: 显式 maxModelCalls（剩余额度）优先，未传回落配置默认值', () => {
  // probe/proposer 现在把"本会话剩余额度"作为显式 cap 传进来：对所有会话类型生效。
  assert.equal(resolveSessionCallCap(5), 5)
  assert.equal(resolveSessionCallCap(1), 1)
  // 语义不变：显式值原样使用（含 0）
  assert.equal(resolveSessionCallCap(0), 0)
  // 未传（无 budget 路径）→ cfg.maxModelCallsPerSession 默认 2
  assert.equal(resolveSessionCallCap(undefined), 2)
  assert.equal(resolveSessionCallCap(NaN), 2)
})

/* ---------------- R5/P0-3：工具错误观测判定（base.ok 不再只看 hasObs） ---------------- */

test('detectToolErrors: 正常 [OBSERVATION] 不算错误；ENOENT/Error:/非零退出算错误（含跨行堆栈）', () => {
  // 正常观测
  assert.deepEqual(detectToolErrors('[ACTION] node x.js\n[OBSERVATION] Total: 105.25\n'), [])
  // 历史真模 run 的形态：观测第一行只是 node:fs 帧，ENOENT 在后续连续行
  const historical = [
    '[ACTION] tool=rsi_demo_run step=1 name=rsi_demo_run input={"csv": "D:\\\\x\\\\tasks\\\\01\\\\ledger.csv"}',
    '[OBSERVATION] node:fs:483',
    '    return binding.readFileUtf8(path, stringToFlags(options.flag));',
    '',
    "Error: ENOENT: no such file or directory, open 'D:\\x\\tasks\\01\\ledger.csv'",
    '    at Object.<anonymous> (scripts/summarize.js:2:17)',
    '',
    '[META] assistant=Total: 无法得出',
    '',
  ].join('\n')
  const hits = detectToolErrors(historical)
  assert.equal(hits.length, 1, `expected 1 tool error, got ${JSON.stringify(hits)}`)
  assert.match(hits[0], /ENOENT/)
  // generic Error:
  assert.equal(detectToolErrors('[OBSERVATION] Error: boom\n').length, 1)
  // 非零退出
  assert.equal(detectToolErrors('[OBSERVATION] (no output; exit=1)\n').length, 1)
  // [ERROR] 行（工具 isError）也算
  assert.equal(detectToolErrors('[ERROR] tool=rsi_demo_run failed hard\n').length, 1)
})

test('execute: ENOENT 观测 → ok=false + 可复核 toolErrors（历史判据 1 的误判点）', async () => {
  await withTmpCwd('rsi-exec-enoent', async () => {
    const agent = { followup: () => {}, whenIdle: async () => {}, cancel: () => {} }
    const materialized = { sessionId: 's-enoent', agent, harnessDir: path.join(process.cwd(), 'runs', '_sessions', 's-enoent-editor', 'harness') }
    const ctx = {
      sessionQuery: {
        readSession: async () => ({
          events: [{
            type: 'tool/result',
            seq: 1,
            data: { message: { content: [{ type: 'text', text: "Error: ENOENT: no such file or directory, open 'D:\\x\\tasks\\01\\ledger.csv'" }], isError: false } },
          }],
        }),
      },
    }
    const out = await execute(ctx, materialized, { task: 'hello', timeoutMs: 1000 })
    assert.equal(out.ok, false, 'a tool-error observation must not count as a successful probe')
    assert.match(out.error, /tool errors in trajectory/)
    assert.equal(out.toolErrors.length, 1)
    assert.match(out.toolErrors[0], /ENOENT/)
    // 轨迹本身仍保留（证据不丢）
    assert.match(out.trajectory, /\[OBSERVATION\]/)
  })
})

test('execute: 超时且读不到 usage → 保守记账 modelCalls=1（不漏记编辑器调用）', async () => {
  await withTmpCwd('rsi-exec-timeout-usage', async () => {
    const agent = { followup: () => {}, whenIdle: () => new Promise(() => {}), cancel: () => {} }
    const materialized = { sessionId: 's-timeout-usage', agent }
    const ctx = { sessionQuery: { readSession: async () => ({ events: [] }) } }
    const out = await execute(ctx, materialized, { task: 'hello', timeoutMs: 50 })
    assert.equal(out.ok, false)
    assert.match(out.error, /timeout/)
    assert.equal(out.usage.modelCalls, 1, 'a timed-out session must be charged at least 1 model call')
    assert.equal(out.usage.conservativeCall, true)
  })
})

test('summarizeAssistantEvents: 统计调用数/tokens，选含 { 的最长正文', () => {
  const events = [
    { type: 'assistant/message', data: { usage: { totalTokens: 10 }, message: { content: [{ type: 'text', text: 'thinking' }] } } },
    { type: 'assistant/message', data: { usage: { outputTokens: 5, inputTokens: 7 }, message: { content: [{ type: 'text', text: '{"candidates":[]}' }, { type: 'reasoning', text: 'noise' }] } } },
    { type: 'tool/result', data: {} },
  ]
  const s = summarizeAssistantEvents(events)
  assert.equal(s.modelCalls, 2)
  assert.equal(s.tokens, 22)
  assert.equal(s.lastText, '{"candidates":[]}')
  assert.equal(s.bestHasBrace, true)
  assert.equal(pickAssistantText([s], true), '{"candidates":[]}')
  assert.equal(pickAssistantText([s], false), '{"candidates":[]}')
})

/* -------- R7/P0：编辑器工具面降级（sandbox 拒绝非致命，真实工具失败仍致命） -------- */

const DENIAL_TEXT = 'harness-rsi sandbox: tool "list_agents" is not allowed in this session'
const EDITOR_JSON = JSON.stringify({ candidates: [{ label: 'invariant', edits: [{ path: 'systemprompt.md', content: 'x' }] }] })

/** 造一个编辑器会话事件流：可选的 tool-error 块 + 可选的 assistant 正文。 */
function editorEvents({ errorText = '', assistantText = '' } = {}) {
  const events = []
  if (errorText) {
    events.push({
      type: 'tool/result',
      seq: 1,
      data: { name: 'list_agents', isError: true, message: { content: [{ type: 'text', text: errorText }] } },
    })
  }
  if (assistantText) {
    events.push({
      type: 'assistant/message',
      seq: 2,
      data: { usage: { totalTokens: 5 }, message: { content: [{ type: 'text', text: assistantText }] } },
    })
  }
  return events
}

function editorCtx(events) {
  return { sessionQuery: { readSession: async () => ({ events }) } }
}

test('classifyToolErrors: guard 拒绝 → sandbox-denial；ENOENT/真实失败 → fatal', () => {
  const enoent = "Error: ENOENT: no such file or directory, open 'D:/x/ledger.csv'"
  assert.equal(classifyToolError(`tool=? Error: ${DENIAL_TEXT}`), 'sandbox-denial')
  assert.equal(classifyToolError(enoent), 'fatal')
  const c = classifyToolErrors([`tool=? Error: ${DENIAL_TEXT}`, enoent])
  assert.equal(c.total, 2)
  assert.equal(c.sandboxDenials.length, 1)
  assert.match(c.sandboxDenials[0], /list_agents/)
  assert.equal(c.fatal.length, 1)
  assert.match(c.fatal[0], /ENOENT/)
})

test('execute(acceptTextOnly): 仅 sandbox 拒绝 + 可解析正文 → ok=true + degraded（不判失败）', async () => {
  await withTmpCwd('rsi-exec-denial', async () => {
    const agent = { followup: () => {}, whenIdle: async () => {}, cancel: () => {} }
    const materialized = {
      sessionId: 's-denial',
      agent,
      harnessDir: path.join(process.cwd(), 'runs', '_sessions', 's-denial-editor', 'harness'),
    }
    const ctx = editorCtx(editorEvents({ errorText: DENIAL_TEXT, assistantText: EDITOR_JSON }))
    const out = await execute(ctx, materialized, { task: 'editor payload', timeoutMs: 1000, acceptTextOnly: true })

    assert.equal(out.ok, true, 'guard-denied scoped tool must not fail the editor session when text is usable')
    assert.equal(out.error, undefined)
    assert.equal(out.degraded, true)
    assert.equal(out.degradedReason, 'sandbox-denial-only')
    assert.equal(out.toolErrors.length, 1, 'the denial is still recorded as evidence')
    assert.equal(out.toolErrorClasses.sandboxDenials.length, 1)
    assert.equal(out.toolErrorClasses.fatal.length, 0)
    assert.equal(out.assistantText, EDITOR_JSON)
  })
})

test('execute(acceptTextOnly): 仅 sandbox 拒绝但无正文 → ok=false（无可恢复内容仍失败）', async () => {
  await withTmpCwd('rsi-exec-denial-notext', async () => {
    const agent = { followup: () => {}, whenIdle: async () => {}, cancel: () => {} }
    const materialized = { sessionId: 's-denial-notext', agent, harnessDir: path.join(process.cwd(), 'runs', '_sessions', 'x', 'harness') }
    const ctx = editorCtx(editorEvents({ errorText: DENIAL_TEXT }))
    const out = await execute(ctx, materialized, { task: 'editor payload', timeoutMs: 1000, acceptTextOnly: true })
    assert.equal(out.ok, false)
    assert.match(out.error, /tool errors in trajectory/)
    assert.equal(out.toolErrors.length, 1)
  })
})

test('execute(acceptTextOnly): 真实工具失败（ENOENT）+ 正文 → 仍 fatal（不放宽所有 tool error）', async () => {
  await withTmpCwd('rsi-exec-fatal-editor', async () => {
    const agent = { followup: () => {}, whenIdle: async () => {}, cancel: () => {} }
    const materialized = { sessionId: 's-fatal-editor', agent, harnessDir: path.join(process.cwd(), 'runs', '_sessions', 'x', 'harness') }
    const enoent = "Error: ENOENT: no such file or directory, open 'D:/x/ledger.csv'"
    const ctx = editorCtx(editorEvents({ errorText: enoent, assistantText: EDITOR_JSON }))
    const out = await execute(ctx, materialized, { task: 'editor payload', timeoutMs: 1000, acceptTextOnly: true })
    assert.equal(out.ok, false)
    assert.match(out.error, /tool errors in trajectory/)
    assert.equal(out.degraded, undefined)
    assert.equal(out.toolErrorClasses.fatal.length, 1)
  })
})

test('execute(base probe): sandbox 拒绝在非 acceptTextOnly 会话仍是 fatal（base 语义不变）', async () => {
  await withTmpCwd('rsi-exec-denial-base', async () => {
    const agent = { followup: () => {}, whenIdle: async () => {}, cancel: () => {} }
    const materialized = { sessionId: 's-denial-base', agent, harnessDir: path.join(process.cwd(), 'runs', '_sessions', 'x', 'harness') }
    const ctx = editorCtx(editorEvents({ errorText: DENIAL_TEXT }))
    const out = await execute(ctx, materialized, { task: 'probe task', timeoutMs: 1000 })
    assert.equal(out.ok, false)
    assert.match(out.error, /tool errors in trajectory/)
    assert.equal(out.degraded, undefined)
  })
})
