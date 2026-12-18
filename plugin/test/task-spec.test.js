// plugin/test/task-spec.test.js — R10 任务声明制（rt01）的单测（0 网络、0 模型、只写 os.tmpdir()）。
//
// 覆盖：
//   - legacy spec 的参数 schema / 协议文案 / 输出契约（t01–t20 行为不变的事实源）；
//   - probe 声明解析（args / sandboxReads / outputContract）与非法声明负例；
//   - 声明读集安全闸（不得暴露工作区根 / 任务目录 expected.txt / 工作区外路径）；
//   - 真实任务 rt01 的 source.json / base-tree 可加载（4 件套 + scripts/*.js）；
//   - measurementWindow 独立重算（窗口外 run 不计入，expected 不自坏）；
//   - validateOutputContract 正负例（单行 / 多行 / 不匹配 / 空）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  LEGACY_PROBE_SPEC,
  LEGACY_PROBE_PROTOCOL_LINES,
  assertDeclaredReads,
  loadTaskSpecFile,
  normalizeProbeDeclaration,
  probeParameters,
  probeProtocolLines,
  readBaseTreeDir,
  recomputeWindow,
  validateOutputContract,
} from '../src/task-spec.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const RT01 = path.join(REPO_ROOT, 'tasks-real', 'rt01')

async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    await fn(root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

const RT01_CONTRACT = {
  lineRegex: '^Count: \\d+ runIds=[A-Za-z0-9._-]*(?:,[A-Za-z0-9._-]+)*$',
  requireSingleLine: true,
  instruction: '立即用一行回答：Count: <n> runIds=<id1>,<id2>',
}

/* ------------------------------ legacy（t01–t20 行为不变） ------------------------------ */

test('legacy probe spec: csv 必填 / 协议文案逐字保留', () => {
  assert.equal(LEGACY_PROBE_SPEC.kind, 'legacy')
  const params = probeParameters(LEGACY_PROBE_SPEC, { scriptRels: ['scripts/summarize.js'] })
  assert.deepEqual(params.required, ['csv'])
  assert.ok(params.properties.csv)
  assert.equal(params.properties.script.description, 'Optional script rel path; default scripts/summarize.js')
  const lines = probeProtocolLines(LEGACY_PROBE_SPEC)
  assert.deepEqual(lines, Array.from(LEGACY_PROBE_PROTOCOL_LINES))
  assert.ok(lines.join('\n').includes('Total: <两位小数>'))
})

test('legacy output contract: 单行 / 多行 / 空 (NEGATIVE/positive)', () => {
  const contract = { lineRegex: '^Total: \\d+\\.\\d{2}$', requireSingleLine: true }
  assert.deepEqual(validateOutputContract('Total: 85.15', contract), { ok: true, line: 'Total: 85.15' })
  assert.equal(validateOutputContract('Total: 85.15\nmore', contract).ok, false)
  assert.equal(validateOutputContract('', contract).ok, false)
  assert.equal(validateOutputContract('Total: 85', contract).ok, false)
})

/* ------------------------------ 声明解析 ------------------------------ */

test('normalizeProbeDeclaration: rt01 形状 → declared spec', () => {
  const out = normalizeProbeDeclaration({
    args: {},
    sandboxReads: ['runs'],
    outputContract: RT01_CONTRACT,
  })
  assert.equal(out.ok, true, out.error)
  assert.equal(out.spec.kind, 'declared')
  assert.deepEqual(Object.keys(out.spec.args), [])
  assert.deepEqual(out.spec.sandboxReads, ['runs'])
  assert.equal(out.spec.outputContract.lineRegex, RT01_CONTRACT.lineRegex)
  const params = probeParameters(out.spec, { scriptRels: ['scripts/count_budget_exceeded.js'] })
  assert.equal(params.properties.csv, undefined, 'declared spec must not expose a hardcoded csv parameter')
  assert.deepEqual(params.required, undefined)
  assert.ok(probeProtocolLines(out.spec).join('\n').includes('Count: <n> runIds=<id1>,<id2>'))
  assert.ok(!probeProtocolLines(out.spec).join('\n').includes('Total: <两位小数>'))
})

test('normalizeProbeDeclaration: invalid declarations rejected (NEGATIVE)', () => {
  for (const bad of [
    null,
    {},
    { sandboxReads: ['runs'], outputContract: { lineRegex: '(' } },
    { sandboxReads: [], outputContract: { lineRegex: '^x$' } },
    { sandboxReads: ['runs'] },
    { args: { script: true }, sandboxReads: ['runs'], outputContract: { lineRegex: '^x$' } },
    { args: { 'bad-name': true }, sandboxReads: ['runs'], outputContract: { lineRegex: '^x$' } },
  ]) {
    const out = normalizeProbeDeclaration(bad)
    assert.equal(out.ok, false, `must reject ${JSON.stringify(bad)}`)
  }
})

test('assertDeclaredReads: 不得暴露工作区根 / 任务目录（expected.txt）/ 工作区外 (NEGATIVE)', async () => {
  await withTmpDir('rsi-ts-reads', async (root) => {
    const taskDir = path.join(root, 'tasks-real', 'rt01')
    await fs.mkdir(taskDir, { recursive: true })
    const spec = (reads) => normalizeProbeDeclaration({ sandboxReads: reads, outputContract: RT01_CONTRACT }).spec

    assert.equal(assertDeclaredReads(spec(['runs']), { workspaceRoot: root, taskDir }).ok, true)
    assert.equal(assertDeclaredReads(spec(['.']), { workspaceRoot: root, taskDir }).ok, false)
    assert.equal(assertDeclaredReads(spec(['tasks-real']), { workspaceRoot: root, taskDir }).ok, false)
    assert.equal(assertDeclaredReads(spec(['tasks-real/rt01/expected.txt']), { workspaceRoot: root, taskDir }).ok, false)
    assert.equal(assertDeclaredReads(spec(['../outside']), { workspaceRoot: root, taskDir }).ok, false)
  })
})

/* ------------------------------ rt01 装配 ------------------------------ */

test('loadTaskSpecFile: rt01 source.json → probeSpec + baseTree + window', async () => {
  const loaded = await loadTaskSpecFile(path.join(RT01, 'source.json'), { workspaceRoot: REPO_ROOT })
  assert.equal(loaded.ok, true, loaded.error)
  assert.equal(loaded.taskId, 'rt01')
  assert.equal(loaded.probeSpec.kind, 'declared')
  assert.deepEqual(loaded.probeSpec.sandboxReads, ['runs'])
  assert.equal(loaded.measurementWindow.until, '2026-10-22T00:00:00.000Z')
  assert.ok(loaded.baseTreeDir.endsWith(path.join('rt01', 'base-tree')))
  // 声明读集不得暴露任务目录（expected.txt 静态闸）
  const guard = assertDeclaredReads(loaded.probeSpec, { workspaceRoot: REPO_ROOT, taskDir: loaded.taskDir })
  assert.equal(guard.ok, true, guard.error)
})

test('loadTaskSpecFile: 缺 measurementWindow / 缺 probe 被拒 (NEGATIVE)', async () => {
  await withTmpDir('rsi-ts-bad', async (root) => {
    const p = path.join(root, 'source.json')
    const base = {
      taskId: 'x', source: 's', measuredAt: '2026-10-22', method: 'm', doneCriteria: 'd',
      probe: { sandboxReads: ['runs'], outputContract: RT01_CONTRACT },
    }
    await fs.writeFile(p, JSON.stringify(base), 'utf8')
    const noWindow = await loadTaskSpecFile(p, { workspaceRoot: root })
    assert.equal(noWindow.ok, false)
    assert.match(noWindow.error, /measurementWindow/)

    await fs.writeFile(p, JSON.stringify({ ...base, measurementWindow: { until: '2026-10-22T00:00:00.000Z' }, probe: undefined }), 'utf8')
    const noProbe = await loadTaskSpecFile(p, { workspaceRoot: root })
    assert.equal(noProbe.ok, false)
    assert.match(noProbe.error, /probe/)
  })
})

test('readBaseTreeDir: rt01 base-tree 可读（4 件套 + scripts/*.js）', async () => {
  const out = await readBaseTreeDir(path.join(RT01, 'base-tree'), { workspaceRoot: REPO_ROOT })
  assert.equal(out.ok, true, out.error)
  for (const rel of ['systemprompt.md', 'guardrails.md', 'tool_descriptions/tool_guidance.md', 'scripts/count_budget_exceeded.js']) {
    assert.ok(out.files.includes(rel), `base tree must include ${rel}`)
  }
  assert.deepEqual(out.scripts, ['scripts/count_budget_exceeded.js'])
})

test('readBaseTreeDir: 缺 always-on 组件被拒 (NEGATIVE)', async () => {
  await withTmpDir('rsi-ts-tree', async (root) => {
    await fs.mkdir(path.join(root, 'scripts'), { recursive: true })
    await fs.writeFile(path.join(root, 'scripts', 'a.js'), 'console.log(1)\n', 'utf8')
    const out = await readBaseTreeDir(root, { workspaceRoot: root })
    assert.equal(out.ok, false)
    assert.match(out.error, /missing required file/)
  })
})

/* ------------------------------ 统计窗口 ------------------------------ */

test('recomputeWindow: 只统计窗口内 budget-exceeded（窗口外/坏 JSON 不计入）', async () => {
  await withTmpDir('rsi-ts-window', async (root) => {
    const runs = path.join(root, 'runs')
    const mk = async (name, rec) => {
      await fs.mkdir(path.join(runs, name), { recursive: true })
      await fs.writeFile(path.join(runs, name, 'result.json'), JSON.stringify(rec), 'utf8')
    }
    await mk('rsi-20261020000001-1', { startedAt: '2026-10-20T00:00:01.000Z', status: 'budget-exceeded' })
    await mk('rsi-20261020000002-1', { startedAt: '2026-10-20T00:00:02.000Z', status: 'budget-exceeded' })
    await mk('rsi-20261022000003-1', { startedAt: '2026-10-22T05:00:00.000Z', status: 'budget-exceeded' }) // 窗口外
    await mk('rsi-20261020000004-1', { startedAt: '2026-10-20T00:00:04.000Z', status: 'done' })
    await mk('rsi-20261020000005-1', { startedAt: '2026-10-20T00:00:05.000Z', status: 'budget-exceeded' }) // 坏 JSON 由下一行覆盖
    await fs.writeFile(path.join(runs, 'rsi-20261020000005-1', 'result.json'), '{not json', 'utf8')
    await fs.mkdir(path.join(runs, 'not-a-run'), { recursive: true })

    const out = recomputeWindow(runs, { field: 'startedAt', until: '2026-10-22T00:00:00.000Z' })
    assert.equal(out.ok, true, out.error)
    assert.deepEqual(out.ids, ['rsi-20261020000001-1', 'rsi-20261020000002-1'])
    assert.equal(recomputeWindow(runs, { until: 'not-a-date' }).ok, false)
  })
})
