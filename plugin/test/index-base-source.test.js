// plugin/test/index-base-source.test.js — R10 `rsi_improve` 的 base 树来源选择（0 网络、0 模型）。
//
// 覆盖（DoD「显式传入 / 不传」两条路径 + 非法参数）：
//   - 不传任何新参数 → 行为不变：real 的 base 来源记录为 library-latest / demo-fixture（空库回退），
//     probeSpec 仍是 legacy（t01–t20 口径）；
//   - taskRef:"rt01" → 任务声明 + 声明的 baseTree（source.json#baseTree.dir）；
//   - baseHarnessDir 显式目录 → 直接用该树，来源进 result.json；
//   - tasks-real 真实任务缺 base 选择 → fail-fast（不建 run、不烧真模）；
//   - 非法/不存在路径、互斥参数 → 明确 ERROR 文本。
//
// 宿主会话不可用（fake ctx 无 agents）时 runner 会以 base-probe 失败收口——本文件只断言
// **来源选择/参数校验**与已落盘的 result.json 字段，不声称环跑通（那需要真宿主，属 A 的验收）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../index.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const RT01 = path.join(REPO_ROOT, 'tasks-real', 'rt01')

async function withTmpWorkspace(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    await fn(root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

function fakeCtx() {
  const calls = []
  return { calls, ctx: { tools: { register: (t) => calls.push(t) } } }
}

function improveTool(calls) {
  const t = calls.find((x) => x && x.name === 'rsi_improve')
  assert.ok(t, 'rsi_improve not registered')
  return t
}

async function readSingleRun(root) {
  const runsDir = path.join(root, 'runs')
  const dirs = (await fs.readdir(runsDir, { withFileTypes: true })).filter((d) => d.isDirectory() && d.name.startsWith('rsi-'))
  assert.equal(dirs.length, 1, `expected exactly one run dir, got ${dirs.map((d) => d.name).join(',')}`)
  return JSON.parse(await fs.readFile(path.join(runsDir, dirs[0].name, 'result.json'), 'utf8'))
}

test('rsi_improve: 不传新参数 → base 来源/library 回退与 legacy probeSpec 不变（默认行为）', async () => {
  await withTmpWorkspace('rsi-idx-default', async (root) => {
    const { calls } = fakeCtx()
    apply({ tools: { register: (t) => calls.push(t) } }, { workspaceRoot: root })
    const out = await improveTool(calls).execute({ task: 'legacy reconcile task', mode: 'real', k: 1 })
    assert.match(out, /^runId: /m, out)
    assert.match(out, /^base: kind=demo-fixture/m, out)
    const rec = await readSingleRun(root)
    assert.equal(rec.mode, 'real')
    assert.equal(rec.baseSource.kind, 'demo-fixture', 'empty library → demo fixture fallback (pre-R10 behaviour)')
    assert.equal(rec.probeSpec.kind, 'legacy', 'no taskRef/taskSpec → legacy probe protocol (t01–t20 unchanged)')
    assert.deepEqual(rec.probeSpec.args, ['csv'])
    assert.equal(rec.taskSpecSource, null)
  })
})

test('rsi_improve: taskRef:"rt01" → 任务声明 + 声明的 baseTree 被选中', async () => {
  await withTmpWorkspace('rsi-idx-taskref', async (root) => {
    await fs.mkdir(path.join(root, 'tasks-real'), { recursive: true })
    await fs.cp(RT01, path.join(root, 'tasks-real', 'rt01'), { recursive: true })
    const { calls } = fakeCtx()
    apply({ tools: { register: (t) => calls.push(t) } }, { workspaceRoot: root })
    const out = await improveTool(calls).execute({ task: 'rt01: audit runs/ for budget-exceeded', mode: 'real', k: 1, taskRef: 'rt01' })
    assert.match(out, /^base: kind=task-spec/m, out)
    assert.match(out, /^taskSpec: taskId=rt01/m, out)
    const rec = await readSingleRun(root)
    assert.equal(rec.baseSource.kind, 'task-spec')
    assert.ok(rec.baseSource.files.includes('scripts/count_budget_exceeded.js'), JSON.stringify(rec.baseSource.files))
    assert.equal(rec.baseSource.ref, 'rt01/base-tree')
    assert.equal(rec.taskSpecSource.taskId, 'rt01')
    assert.match(rec.taskSpecSource.path, /tasks-real[\\/]rt01[\\/]source\.json$/)
    assert.equal(rec.probeSpec.kind, 'declared')
    assert.deepEqual(rec.probeSpec.sandboxReads, ['runs'])
    assert.match(rec.probeSpec.outputContract.lineRegex, /Count/)
  })
})

test('rsi_improve: baseHarnessDir 显式目录 → 直接用该树（来源进 result.json）', async () => {
  await withTmpWorkspace('rsi-idx-dir', async (root) => {
    const { calls } = fakeCtx()
    apply({ tools: { register: (t) => calls.push(t) } }, { workspaceRoot: root })
    const out = await improveTool(calls).execute({
      task: 'a maintenance audit task',
      mode: 'real',
      k: 1,
      baseHarnessDir: path.join(RT01, 'base-tree'),
    })
    assert.match(out, /^base: kind=explicit-dir/m, out)
    const rec = await readSingleRun(root)
    assert.equal(rec.baseSource.kind, 'explicit-dir')
    assert.ok(rec.baseSource.files.includes('scripts/count_budget_exceeded.js'))
    assert.equal(rec.probeSpec.kind, 'legacy', 'base selection alone must not change the probe declaration')
  })
})

test('rsi_improve: tasks-real 真实任务缺 base 选择 → fail-fast，不建 run（NEGATIVE）', async () => {
  await withTmpWorkspace('rsi-idx-guard', async (root) => {
    const { calls } = fakeCtx()
    apply({ tools: { register: (t) => calls.push(t) } }, { workspaceRoot: root })
    const out = await improveTool(calls).execute({ task: '真实任务 rt01：统计 runs/ 里 budget-exceeded 的 run', mode: 'real', k: 1 })
    assert.match(out, /ERROR rsi_improve:.*tasks-real/)
    assert.match(out, /taskRef:"rt01"/)
    const runsExists = await fs.stat(path.join(root, 'runs')).then(() => true).catch(() => false)
    assert.equal(runsExists, false, 'guard must not create a run (no wasted real-model cycle)')
  })
})

test('rsi_improve: 非法/不存在 base 来源与互斥参数 → 明确 ERROR (NEGATIVE)', async () => {
  await withTmpWorkspace('rsi-idx-errors', async (root) => {
    const { calls } = fakeCtx()
    apply({ tools: { register: (t) => calls.push(t) } }, { workspaceRoot: root })
    const tool = improveTool(calls)
    assert.match(await tool.execute({ task: 't', mode: 'real', baseHarnessDir: 'no-such-dir' }), /ERROR rsi_improve: base harness dir not found/)
    assert.match(await tool.execute({ task: 't', mode: 'real', baseHarnessRef: 'missing-task' }), /ERROR rsi_improve: base harness dir not found/)
    assert.match(await tool.execute({ task: 't', mode: 'real', taskRef: 'nope' }), /ERROR rsi_improve: unknown taskRef/)
    assert.match(
      await tool.execute({ task: 't', mode: 'real', baseHarnessDir: 'a', baseHarnessRef: 'b' }),
      /ERROR rsi_improve: pass at most one of "baseHarnessDir" \/ "baseHarnessRef"/,
    )
    assert.match(
      await tool.execute({ task: 't', mode: 'real', taskSpec: 'a.json', taskRef: 'rt01' }),
      /ERROR rsi_improve: pass at most one of "taskSpec" \/ "taskRef"/,
    )
    assert.match(await tool.execute({ task: 't', mode: 'real', taskRef: '' }), /ERROR rsi_improve: parameter "taskRef" must be a non-empty string/)
  })
})
