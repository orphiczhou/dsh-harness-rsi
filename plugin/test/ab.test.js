// plugin/test/ab.test.js — G4 A/B 执行器的树来源标注（R5/P1-4）。
//
// 0 真实模型：桩 substrate 直接按臂树返回受控观察。
// 目的：results.json / report.md 必须写清两臂树来源（fixture vs library@id），
// 并显式提示"固定夹具基线 ≠ 改进前实测"——不得把 demoBaseTree 的 0→1 当改进效果。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { runAB, renderReport } from '../src/ab.js'

/** 桩 substrate：base 树永远输出缺陷值，adopted 树按任务 expected 输出正确值。 */
function makeStubSubstrate() {
  return {
    async materialize(_ctx, { tree, label }) {
      return { sessionId: `ab-${label}`, tree }
    },
    async execute(_ctx, materialized, { task }) {
      const script = String(materialized.tree?.['scripts/summarize.js'] || '')
      const buggy = /n\s*>\s*0/.test(script) || script.includes('BUGGY')
      const expectedMatch = /expected:(Total:\s*-?\d+\.\d+)/.exec(String(task || ''))
      const expected = expectedMatch ? expectedMatch[1] : 'Total: 0.00'
      const observed = buggy ? 'Total: 105.25' : expected
      return {
        ok: true,
        trajectory: `[ACTION] node scripts/summarize.js\n[OBSERVATION] ${observed}\n`,
        deliverable: null,
        usage: { modelCalls: 1, tokens: 10, elapsedMs: 1 },
      }
    },
    async release() { /* noop */ },
  }
}

const BASE_TREE = { 'systemprompt.md': 'base', 'scripts/summarize.js': 'if (n > 0) total += n' }
const ADOPTED_TREE = { 'systemprompt.md': 'fixed', 'scripts/summarize.js': 'total += n' }

test('runAB: results.json / report.md 记录两臂树来源 + 夹具基线警示', async () => {
  const runsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-ab-'))
  try {
    const tasks = [
      { id: 't01', csv: '/tmp/a.csv', expected: 'Total: 85.15', prompt: 'expected:Total: 85.15' },
      { id: 't02', csv: '/tmp/b.csv', expected: 'Total: 10.00', prompt: 'expected:Total: 10.00' },
    ]
    const out = await runAB({
      ctx: {},
      substrate: makeStubSubstrate(),
      arms: [
        { name: 'base', tree: BASE_TREE, source: 'fixture:demoBaseTree (G4 injected-defect baseline)' },
        { name: 'adopted', tree: ADOPTED_TREE, source: 'library:.dsh/harness-library#ledger-1' },
      ],
      tasks,
      runsRoot,
      abId: 'ab-test-1',
    })

    // 指标本身
    assert.equal(out.metrics.base.passed, 0)
    assert.equal(out.metrics.adopted.passed, 2)
    assert.equal(out.delta.completionRate, 1)

    // 单一真源：results.json 与返回值一致，且带 armsMeta
    const results = JSON.parse(await fs.readFile(path.join(runsRoot, 'ab-test-1', 'results.json'), 'utf8'))
    assert.deepEqual(results.armsMeta, out.armsMeta)
    assert.equal(results.armsMeta.length, 2)
    assert.match(results.armsMeta[0].source, /^fixture:demoBaseTree/)
    assert.match(results.armsMeta[1].source, /^library:/)
    assert.equal(results.fixtureBaseline, true)

    // 报告首部：两臂来源 + 不得把夹具差当改进效果
    const report = await fs.readFile(path.join(runsRoot, 'ab-test-1', 'report.md'), 'utf8')
    assert.match(report, /## Arm provenance/)
    assert.match(report, /base ← fixture:demoBaseTree/)
    assert.match(report, /adopted ← library:/)
    assert.match(report, /不是.*改进效果|夹具基线/)
  } finally {
    await fs.rm(runsRoot, { recursive: true, force: true })
  }
})

test('renderReport: 缺 armsMeta 的旧工件显式标注 pre-fix（不假装有来源）', () => {
  const text = renderReport({
    abId: 'ab-old',
    taskCount: 1,
    arms: ['base', 'adopted'],
    startedAt: '2026-10-20T00:00:00.000Z',
    metrics: {
      base: { passed: 0, tasks: 1, completionRate: 0, redoTasks: 0, modelCalls: 0, tokens: 0, avgElapsedMs: 0 },
      adopted: { passed: 1, tasks: 1, completionRate: 1, redoTasks: 0, modelCalls: 0, tokens: 0, avgElapsedMs: 0 },
    },
    delta: { completionRate: 1, modelCalls: 0, avgElapsedMs: 0 },
    regressions: [],
    rows: [],
  })
  assert.match(text, /pre-fix artifact: armsMeta absent/)
})

test('runAB: 未给 source 时显式记 unspecified（不编造来源）', async () => {
  const runsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-ab2-'))
  try {
    const tasks = [{ id: 't01', csv: '/tmp/a.csv', expected: 'Total: 85.15', prompt: 'expected:Total: 85.15' }]
    const out = await runAB({
      ctx: {},
      substrate: makeStubSubstrate(),
      arms: [{ name: 'base', tree: BASE_TREE }, { name: 'adopted', tree: ADOPTED_TREE }],
      tasks,
      runsRoot,
      abId: 'ab-test-2',
    })
    assert.deepEqual(out.armsMeta.map((m) => m.source), ['unspecified', 'unspecified'])
    assert.equal(out.fixtureBaseline, false)
  } finally {
    await fs.rm(runsRoot, { recursive: true, force: true })
  }
})

/* -------- R7/P1：limit=2 子集也能写出 armsMeta（G4 判据 8 的真跑路径 / A4 用 rsi_ab {limit:2}） -------- */

test('runAB: limit=2 子集（2 任务 × 2 臂）写出 armsMeta（fixture vs library）供 G4 判据 8 消费', async () => {
  const runsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-ab-limit2-'))
  try {
    // 与 rsi_ab {limit:2} 相同的形状：tasks 先 loadTasks 再 slice(0, 2)，arms 的 source 由 index.js 注入。
    const tasks = [
      { id: 't01', csv: '/tmp/a.csv', expected: 'Total: 85.15', prompt: 'expected:Total: 85.15' },
      { id: 't02', csv: '/tmp/b.csv', expected: 'Total: 10.00', prompt: 'expected:Total: 10.00' },
    ]
    const out = await runAB({
      ctx: {},
      substrate: makeStubSubstrate(),
      arms: [
        { name: 'base', tree: BASE_TREE, source: 'fixture:demoBaseTree (G4 injected-defect baseline — NOT a measured pre-improvement tree)' },
        { name: 'adopted', tree: ADOPTED_TREE, source: 'library:.dsh/harness-library#ledger-1 (adopted entry via rsi_accept)' },
      ],
      tasks,
      runsRoot,
      abId: 'ab-limit2-fixture',
    })
    assert.equal(out.taskCount, 2)
    assert.equal(out.rows.length, 4, '2 tasks × 2 arms')
    assert.equal(out.armsMeta.length, 2)
    assert.match(out.armsMeta[0].source, /^fixture:demoBaseTree/)
    assert.match(out.armsMeta[1].source, /^library:\.dsh\/harness-library#ledger-1/)
    assert.equal(out.fixtureBaseline, true)
    const results = JSON.parse(await fs.readFile(path.join(runsRoot, 'ab-limit2-fixture', 'results.json'), 'utf8'))
    assert.equal(results.taskCount, 2)
    assert.deepEqual(results.armsMeta, out.armsMeta)
    const report = await fs.readFile(path.join(runsRoot, 'ab-limit2-fixture', 'report.md'), 'utf8')
    assert.match(report, /base ← fixture:demoBaseTree/)
    assert.match(report, /adopted ← library:/)
  } finally {
    await fs.rm(runsRoot, { recursive: true, force: true })
  }
})
