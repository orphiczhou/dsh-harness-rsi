// plugin/test/preflight.test.js — preflight.js 单元测试（注入 stub ctx，0 真实模型调用）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { preflight, renderPreflight } from '../src/preflight.js'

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

function makeCtx({ agents = { create() {} }, sessionQuery = null, llm = null } = {}) {
  const ctx = { agents }
  if (sessionQuery) ctx.sessionQuery = sessionQuery
  if (llm) ctx.llm = llm
  return ctx
}

test('preflight: k∈[1,2] fail-closed；budget 非法 fail-closed', async () => {
  await withTmpCwd('rsi-pf', async () => {
    const ctx = makeCtx()
    const ok = await preflight(ctx, { k: 1, budget: { modelCalls: 8, tokens: 300000 } })
    assert.equal(ok.ok, true)
    assert.ok(ok.checks.find((c) => c.name === 'k').ok)

    const k0 = await preflight(ctx, { k: 0 })
    assert.equal(k0.ok, false)
    assert.equal(k0.checks.find((c) => c.name === 'k').ok, false)

    const k3 = await preflight(ctx, { k: 3 })
    assert.equal(k3.ok, false)

    const kFloat = await preflight(ctx, { k: 1.5 })
    assert.equal(kFloat.ok, false)

    const badBudget = await preflight(ctx, { budget: { modelCalls: -1 } })
    assert.equal(badBudget.ok, false)
    assert.equal(badBudget.checks.find((c) => c.name === 'budget.modelCalls').ok, false)
  })
})

test('preflight: agents.create 缺失 fail-closed', async () => {
  await withTmpCwd('rsi-pf-agent', async () => {
    const ctx = makeCtx({ agents: {} }) // 无 create
    const out = await preflight(ctx, {})
    assert.equal(out.ok, false)
    assert.equal(out.checks.find((c) => c.name === 'agents.create').ok, false)
  })
})

test('preflight: ctx.llm 不可得 → warning 不误报失败', async () => {
  await withTmpCwd('rsi-pf-llm', async () => {
    const out = await preflight(makeCtx(), {}) // 无 llm
    const llmCheck = out.checks.find((c) => c.name === 'llm')
    assert.ok(llmCheck.ok, 'llm unavailable must warn, not fail')
    assert.equal(llmCheck.warning, true)
    assert.equal(out.ok, true)
  })
})

test('preflight: llm.listProviders/listModels 可列 → ok', async () => {
  await withTmpCwd('rsi-pf-llm2', async () => {
    const llm = {
      listProviders: async () => [{ id: 'mock', name: 'Mock' }],
      listModels: async () => [{ id: 'mock-1', name: 'Mock 1' }],
    }
    const out = await preflight(makeCtx({ llm }), {})
    assert.equal(out.ok, true)
    assert.ok(out.checks.find((c) => c.name === 'llm.listProviders').ok)
    assert.ok(out.checks.find((c) => c.name === 'llm.listModels').ok)
  })
})

test('preflight: 目标 session 冲突 → fail；不存在 → ok', async () => {
  await withTmpCwd('rsi-pf-conflict', async () => {
    const sessionQuery = {
      listSessions: async () => [{ header: { id: 'existing-1' } }, { header: { id: 'existing-2' } }],
    }
    const conflict = await preflight(makeCtx({ sessionQuery }), { sessionId: 'existing-1' })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.checks.find((c) => c.name === 'session.conflict').ok, false)

    const free = await preflight(makeCtx({ sessionQuery }), { sessionId: 'fresh-1' })
    assert.equal(free.checks.find((c) => c.name === 'session.conflict').ok, true)

    const noSid = await preflight(makeCtx({ sessionQuery }), {})
    assert.equal(noSid.checks.find((c) => c.name === 'session.conflict').ok, true)
  })
})

test('preflight: 工作区 runs 可写 → ok', async () => {
  await withTmpCwd('rsi-pf-ws', async (root) => {
    const out = await preflight(makeCtx(), {})
    assert.equal(out.ok, true)
    const ws = out.checks.find((c) => c.name === 'workspace.runs')
    assert.equal(ws.ok, true)
    assert.ok(fs.readdir(path.join(root, 'runs', '_preflight')))
  })
})

test('renderPreflight: 输出含 PASS/FAIL', async () => {
  const out = await preflight(makeCtx(), { k: 1 })
  const text = renderPreflight(out)
  assert.ok(text.includes('preflight: PASS'), text)
})
