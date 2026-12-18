// plugin/test/config.test.js — 配置与工具面单测（0 网络、0 模型、只写 os.tmpdir()）。
//
// 覆盖（DoD 负例加 *）：
//   resolveConfig   ：默认值 / 合并 / runsRoot↔runsDir 别名 / *非法 k / *非法 budget/probe/judge/demo/路径
//   apply(fake ctx) ：注册 5 个工具且 name/parameters/output.render/execute 形状正确（B2 原生形态）
//   工具负例        ：*rsi_improve 非法 k / 空 task / 非法 mode；rsi_accept 非法 runId；query 缺 cue
//   rsi_accept 集成 ：guard→快照→library.add→diff 摘要；*grader 词候选拒收；*写库失败自动回滚

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_CONFIG, resolveConfig } from '../src/config.js'
import { apply, formatExperienceStatus } from '../index.js'

async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    await fn(root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

/** fake Cordis ctx：只记录 ctx.tools.register 的调用（DoD 3）。 */
function fakeCtx() {
  const calls = []
  return { calls, ctx: { tools: { register: (t) => calls.push(t) } } }
}

function toolByName(calls, name) {
  const t = calls.find((x) => x && x.name === name)
  assert.ok(t, `tool ${name} was not registered`)
  return t
}

/* ------------------------------ resolveConfig ------------------------------ */

test('resolveConfig: defaults match the brief', () => {
  const cfg = resolveConfig()
  assert.equal(cfg.k, 1)
  assert.equal(cfg.autoAdopt, false)
  assert.equal(cfg.libraryRoot, '.dsh/harness-library')
  assert.equal(cfg.runsRoot, 'runs')
  assert.deepEqual({ ...cfg.budget }, { modelCalls: 8, tokens: 300000, wallMs: 900000 })
  assert.equal(cfg.probe.timeoutMs, 300000)
  assert.equal(cfg.judge.enabled, false)
  assert.equal(typeof cfg.demo.enabled, 'boolean')
  assert.equal(DEFAULT_CONFIG.autoAdopt, false, 'DEFAULT_CONFIG.autoAdopt must default false (red line 4)')
})

test('resolveConfig: merges raw over defaults (nested included)', () => {
  const cfg = resolveConfig({
    k: 2,
    budget: { tokens: 1000 },
    judge: { enabled: true, model: 'mock-1' },
  })
  assert.equal(cfg.k, 2)
  assert.equal(cfg.budget.tokens, 1000)
  assert.equal(cfg.budget.modelCalls, 8)
  assert.equal(cfg.judge.enabled, true)
  assert.equal(cfg.judge.model, 'mock-1')
})

test('resolveConfig: runsRoot ↔ runsDir alias sync', () => {
  assert.equal(resolveConfig({ runsRoot: 'out' }).runsDir, 'out')
  assert.equal(resolveConfig({ runsDir: 'out' }).runsRoot, 'out')
  assert.throws(() => resolveConfig({ runsRoot: 'a', runsDir: 'b' }), /runsRoot\/runsDir/)
})

test('resolveConfig: invalid k rejected with field name (NEGATIVE)', () => {
  for (const bad of [0, 3, 2.5, '1', null, NaN]) {
    assert.throws(
      () => resolveConfig({ k: bad }),
      (e) => {
        assert.match(e.message, /config\.k/)
        return true
      },
      `must reject k=${JSON.stringify(bad)}`,
    )
  }
})

test('resolveConfig: invalid scalars/paths/nested values rejected with field names (NEGATIVE)', () => {
  const cases = [
    [{ autoAdopt: 'yes' }, /config\.autoAdopt/],
    [{ libraryRoot: '' }, /config\.libraryRoot/],
    [{ libraryRoot: 'C:\\temp\\lib' }, /config\.libraryRoot/],
    [{ libraryRoot: '../escape' }, /config\.libraryRoot/],
    [{ runsDir: '' }, /config\.runsDir/],
    [{ budget: { modelCalls: -1 } }, /config\.budget\.modelCalls/],
    [{ budget: { tokens: 'many' } }, /config\.budget\.tokens/],
    [{ probe: { timeoutMs: 0 } }, /config\.probe\.timeoutMs/],
    [{ judge: { enabled: 'x' } }, /config\.judge\.enabled/],
    [{ demo: { enabled: 'x' } }, /config\.demo\.enabled/],
    [{ demo: { probeToolName: '' } }, /config\.demo\.probeToolName/],
    [{ workspaceRoot: '' }, /config\.workspaceRoot/],
  ]
  for (const [raw, re] of cases) {
    assert.throws(() => resolveConfig(raw), re, `must reject ${JSON.stringify(raw)}`)
  }
  assert.throws(() => resolveConfig('nope'), /object required/)
})

/* ------------------------------ apply / 工具形状 ------------------------------ */

test('apply: registers exactly 6 tools with the native shape (DoD 3)', () => {
  const { calls, ctx } = fakeCtx()
  apply(ctx, { workspaceRoot: process.cwd() })
  assert.deepEqual(
    calls.map((t) => t.name),
    ['rsi_improve', 'rsi_status', 'rsi_library_list', 'rsi_library_query', 'rsi_ab', 'rsi_accept'],
  )
  for (const t of calls) {
    assert.equal(typeof t.name, 'string')
    assert.equal(typeof t.description, 'string')
    assert.equal(typeof t.parameters, 'object')
    assert.ok(t.parameters && !Array.isArray(t.parameters))
    assert.equal(typeof t.output, 'object')
    assert.equal(t.output.schema.type, 'string')
    assert.equal(typeof t.output.render, 'function')
    assert.equal(typeof t.execute, 'function')
    const rendered = t.output.render({}, 'hello')
    assert.deepEqual(rendered, [{ type: 'text', text: 'hello' }])
  }
  // 参数形态：必须是标准 JSON Schema（真实 provider 会校验：schema 必须 type:"object"；
  // 旧扁平形态 {key:{...}} 会被 DeepSeek 拒为 'type: null'，见 docs/00-runlog.md R2.1）
  for (const t of calls) {
    assert.equal(t.parameters.type, 'object', `${t.name}.parameters.type must be object`)
    assert.equal(typeof t.parameters.properties, 'object')
    assert.ok(t.parameters.required === undefined || Array.isArray(t.parameters.required), 'required must be absent or array')
  }
  assert.deepEqual(toolByName(calls, 'rsi_improve').parameters.required, ['task'])
  assert.ok(toolByName(calls, 'rsi_improve').parameters.properties.task)
  assert.deepEqual(toolByName(calls, 'rsi_accept').parameters.required, ['runId'])
  assert.ok(toolByName(calls, 'rsi_library_query').parameters.properties.cue)
})

test('apply: invalid config fails closed with field name (NEGATIVE)', () => {
  const { ctx } = fakeCtx()
  assert.throws(() => apply(ctx, { k: 5 }), /config\.k/)
})

test('tools: bad inputs return structured ERROR text, never throw (NEGATIVE)', async () => {
  const { calls, ctx } = fakeCtx()
  const workspace = os.tmpdir() // 不落盘的路径即可
  apply(ctx, { workspaceRoot: workspace })

  const improve = toolByName(calls, 'rsi_improve')
  assert.match(await improve.execute({}), /ERROR rsi_improve.*task/)
  assert.match(await improve.execute({ task: 't', k: 3 }), /ERROR rsi_improve.*"k"/)
  assert.match(await improve.execute({ task: 't', k: 0 }), /ERROR rsi_improve.*"k"/)
  assert.match(await improve.execute({ task: 't', mode: 'yolo' }), /ERROR rsi_improve.*mode/)

  const accept = toolByName(calls, 'rsi_accept')
  assert.match(await accept.execute({ runId: '../x', label: 'a' }), /ERROR rsi_accept.*runId/)
  assert.match(await accept.execute({ runId: 'r-1', label: '../y' }), /ERROR rsi_accept.*label/)

  const status = toolByName(calls, 'rsi_status')
  assert.match(await status.execute({ runId: '..\\evil' }), /ERROR rsi_status.*runId/)

  const query = toolByName(calls, 'rsi_library_query')
  assert.match(await query.execute({}), /ERROR rsi_library_query.*cue/)
})

test('tools: empty workspace gives explicit "no data yet" answers', async () => {
  await withTmpDir('rsi-cfg-empty', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    const list = await toolByName(calls, 'rsi_library_list').execute({})
    assert.match(list, /空库/)
    const status = await toolByName(calls, 'rsi_status').execute({})
    assert.match(status, /no runs yet/)
    const query = await toolByName(calls, 'rsi_library_query').execute({ cue: 'anything' })
    assert.match(query, /无命中/)
  })
})

test('formatExperienceStatus: 只在 experience.md 确实存在时打印 candidate-only 路径（R5/P2-1）', () => {
  const policy = { library_write: false, candidate_experience_path: 'experience.md' }
  const withExp = { runId: 'r-exp-1', status: 'done', experience: { cue: 'c', lesson: 'l', evidence: 'e' }, experienceWritePolicy: policy }

  // 文件存在 → 打印候选经验路径
  const ok = formatExperienceStatus(withExp, { pathExists: true })
  assert.match(ok, /experience: candidate-only/)
  assert.match(ok, /path=runs\/r-exp-1\/experience\.md/)

  // 文件缺失 → 不得宣称该路径可用（只说明 expected ... missing）
  const missing = formatExperienceStatus(withExp, { pathExists: false })
  assert.doesNotMatch(missing, /experience: candidate-only/)
  assert.match(missing, /is missing/)

  // experience=null（0 候选/reflect 无信号）→ none，且不打印假路径
  const none = formatExperienceStatus(
    { runId: 'r-none', status: 'done', experience: null, experienceWritePolicy: { library_write: false, candidate_experience_path: null } },
    { pathExists: false },
  )
  assert.match(none, /^experience: none \(reflect returned no usable experience/)
  assert.doesNotMatch(none, /path=/)

  // 失败 run → 说明失败
  const failed = formatExperienceStatus(
    { runId: 'r-fail', status: 'failed', experience: null, experienceWritePolicy: { library_write: false, candidate_experience_path: null } },
    {},
  )
  assert.match(failed, /run status=failed/)

  // 旧 run（无 policy）→ 不输出该行
  assert.equal(formatExperienceStatus({ runId: 'r-old' }), null)
})

test('formatExperienceStatus: done+no-signal / no-signal-filtered 两因分开打印（R6/P1-1）', () => {
  const policy = { library_write: false, candidate_experience_path: null }
  const noSignal = formatExperienceStatus(
    { runId: 'r-ns', status: 'done', outcome: 'no-signal', outcomeReason: 'no-evidence', experience: null, experienceWritePolicy: policy },
    {},
  )
  assert.match(noSignal, /outcome=no-signal/)
  assert.match(noSignal, /not a G2 success/)

  const filtered = formatExperienceStatus(
    {
      runId: 'r-nf',
      status: 'done',
      outcome: 'no-signal-filtered',
      outcomeReason: 'grader-keyword',
      outcomeDetail: { keywords: ['rubric'], fields: ['cue'] },
      experience: null,
      experienceWritePolicy: policy,
    },
    {},
  )
  assert.match(filtered, /outcome=no-signal-filtered/)
  assert.match(filtered, /keywords=rubric/)
  assert.match(filtered, /not a learned result/)
})

test('rsi_improve: failed run 不写 accept-hint.json（R6/P2-2）', async () => {
  await withTmpDir('rsi-cfg-accept-hint', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    // fake ctx 没有 agents 服务 → 真实 substrate.materialize 抛错 → base 探测失败 → status=failed
    const out = await toolByName(calls, 'rsi_improve').execute({ task: 'no-agents-fail', mode: 'deterministic', k: 1 })
    assert.match(out, /status: failed/)
    assert.match(out, /failure: stage=base-probe/)
    const runId = /runId: (\S+)/.exec(out)[1]
    await assert.rejects(
      fs.access(path.join(workspace, 'runs', runId, 'accept-hint.json')),
      'failed run must not get an accept-hint (nothing adoptable)',
    )
    // 但 result.json 必须落盘（红线：失败也要留证据）
    assert.ok(await fs.readFile(path.join(workspace, 'runs', runId, 'result.json'), 'utf8'))
  })
})

/* ------------------------------ rsi_accept 集成 ------------------------------ */

function demoTree(extra = {}) {
  return {
    'systemprompt.md': '你是记账执行器。必须运行脚本求和。[[HARNESS=invariant]]',
    'guardrails.md': '先清点输入行数再求和。',
    'LongTermMEMORY.md': '',
    'tool_descriptions/tool_guidance.md': '核对金额时运行 scripts/summarize.js，不要心算。',
    'scripts/summarize.js': 'console.log("Total: 85.15")\n',
    ...extra,
  }
}

const GOOD_EXPERIENCE = {
  cue: 'ledger 求和任务（含负数行）',
  lesson: '先清点输入行数再求和，且对负数行逐行取值',
  evidence: 'step 4: base ERROR ... → candidate OBSERVATION Total: 85.15',
  confidence: 'high',
}

async function seedRun(workspace, { runId, label, tree, experience, taskId = 'ledger-1' }) {
  const runDir = path.join(workspace, 'runs', runId)
  await fs.mkdir(runDir, { recursive: true })
  await fs.writeFile(path.join(runDir, `harness-${label}.json`), JSON.stringify(tree, null, 2), 'utf8')
  await fs.writeFile(
    path.join(runDir, 'result.json'),
    JSON.stringify({
      runId,
      task: 'ledger-1',
      status: 'done',
      adopted: false,
      decision: { label, why: 'step 4 fixed: base ERROR → candidate OBSERVATION Total: 85.15', confidence: 'high' },
      experience,
      contrast: { summary: 'step 4: base ERROR → candidate OBSERVATION Total: 85.15' },
      budget: { modelCalls: 0, tokens: 0, elapsedMs: 12 },
    }, null, 2),
    'utf8',
  )
  await fs.writeFile(
    path.join(runDir, 'accept-hint.json'),
    JSON.stringify({ runId, taskId, label, adopted: false }, null, 2),
    'utf8',
  )
  return runDir
}

test('rsi_accept: guard → snapshot → library.add → diff summary', async () => {
  await withTmpDir('rsi-cfg-accept', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    await seedRun(workspace, { runId: 'r-accept-1', label: 'invariant', tree: demoTree(), experience: GOOD_EXPERIENCE })

    const out = await toolByName(calls, 'rsi_accept').execute({ runId: 'r-accept-1', label: 'invariant' })
    assert.match(out, /ok: true/)
    assert.match(out, /taskId: ledger-1/)
    assert.match(out, /snapshot: /)
    assert.match(out, /diff: \+5 added/)

    const libRoot = path.join(workspace, '.dsh', 'harness-library')
    assert.ok((await fs.readFile(path.join(libRoot, 'harnesses', 'ledger-1', 'EXPERIENCE.md'), 'utf8')).includes('cue:'))
    assert.ok((await fs.readFile(path.join(libRoot, 'INDEX.md'), 'utf8')).includes('ledger-1'))
    // 快照目录留档
    const snaps = await fs.readdir(path.join(libRoot, '.snapshots'))
    assert.equal(snaps.length, 1)
  })
})

test('rsi_accept: grader-word candidate rejected, nothing written (NEGATIVE)', async () => {
  await withTmpDir('rsi-cfg-accept-grader', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    await seedRun(workspace, {
      runId: 'r-accept-2',
      label: 'domain',
      tree: demoTree({ 'guardrails.md': 'rubric: 按评分表打分' }),
      experience: GOOD_EXPERIENCE,
    })

    const out = await toolByName(calls, 'rsi_accept').execute({ runId: 'r-accept-2', label: 'domain' })
    assert.match(out, /ERROR rsi_accept: candidate rejected by guard/)
    assert.match(out, /grader/)
    assert.equal(
      await fs.readFile(path.join(workspace, '.dsh', 'harness-library', 'INDEX.md'), 'utf8').catch(() => null),
      null,
      'library must stay untouched',
    )
  })
})

test('rsi_accept: library.add failure auto-rolls back (NEGATIVE)', async () => {
  await withTmpDir('rsi-cfg-accept-rollback', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    await seedRun(workspace, {
      runId: 'r-accept-3',
      label: 'invariant',
      tree: demoTree(),
      // 经验里混入 grader 词 → library.add 的写入前过滤拒绝 → verify 失败 → 自动 restore
      experience: { ...GOOD_EXPERIENCE, evidence: 'see rubric 表：得分 85' },
    })

    const out = await toolByName(calls, 'rsi_accept').execute({ runId: 'r-accept-3', label: 'invariant' })
    assert.match(out, /ERROR rsi_accept/)
    assert.match(out, /rolledBack: true/)
    assert.match(out, /nothing was adopted/)
    assert.equal(
      await fs.readFile(path.join(workspace, '.dsh', 'harness-library', 'harnesses', 'ledger-1', 'EXPERIENCE.md'), 'utf8').catch(() => null),
      null,
      'no entry may survive a rolled-back adoption',
    )
  })
})

test('rsi_accept: missing run and missing candidate are explicit errors (NEGATIVE)', async () => {
  await withTmpDir('rsi-cfg-accept-miss', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    const accept = toolByName(calls, 'rsi_accept')
    assert.match(await accept.execute({ runId: 'r-nope', label: 'invariant' }), /ERROR rsi_accept: no run record/)

    await seedRun(workspace, { runId: 'r-accept-4', label: 'invariant', tree: demoTree(), experience: GOOD_EXPERIENCE })
    assert.match(await accept.execute({ runId: 'r-accept-4', label: 'domain' }), /no candidate tree for label=domain/)
  })
})

test('rsi_status: lists seeded runs and shows detail', async () => {
  await withTmpDir('rsi-cfg-status', async (workspace) => {
    const { calls, ctx } = fakeCtx()
    apply(ctx, { workspaceRoot: workspace })
    await seedRun(workspace, { runId: 'r-status-1', label: 'invariant', tree: demoTree(), experience: GOOD_EXPERIENCE })

    const list = await toolByName(calls, 'rsi_status').execute({})
    assert.match(list, /r-status-1/)
    assert.match(list, /adopted=false/)

    const detail = await toolByName(calls, 'rsi_status').execute({ runId: 'r-status-1' })
    assert.match(detail, /runId: r-status-1/)
    assert.match(detail, /contrast\.summary/)
    assert.match(detail, /budget: modelCalls=/)
  })
})
