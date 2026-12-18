// plugin/test/probe-tool.test.js — R10 声明制探针工具的单测（0 网络、0 模型、只写 os.tmpdir()）。
//
// 覆盖：
//   - legacy：参数 schema 仍必填 csv、描述仍是 "against a CSV file"（t01–t20 行为不变）；
//   - declared：无 csv 参数即可执行；未知参数/非法脚本路径被拒；缺失声明读集在 spawn 前失败；
//   - 声明读集生效（runs/ 可读）+ expected.txt 越界读取被 Node permission sandbox 拒绝；
//   - 真实 ERROR（脚本抛错）仍会被 detectToolErrors 识别为 fatal；
//   - 探测协议由 spec 参数化：legacy 仍输出 `Total: <两位小数>`，declared 输出任务声明的契约。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  classifyToolError,
  configureSubstrate,
  createProbeTool,
  detectToolErrors,
  execute,
} from '../src/substrate.js'
import { LEGACY_PROBE_SPEC, normalizeProbeDeclaration } from '../src/task-spec.js'

async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    await fn(root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

async function writeRuns(root, records) {
  for (const [name, rec] of Object.entries(records)) {
    const dir = path.join(root, 'runs', name)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(rec), 'utf8')
  }
}

function declaredSpec(overrides = {}) {
  const out = normalizeProbeDeclaration({
    args: {},
    sandboxReads: ['runs'],
    outputContract: {
      lineRegex: '^Count: \\d+ runIds=[A-Za-z0-9._-]*(?:,[A-Za-z0-9._-]+)*$',
      requireSingleLine: true,
      instruction: '立即用一行回答：Count: <n> runIds=<id1>,<id2>',
    },
    ...overrides,
  })
  assert.equal(out.ok, true, out.error)
  return out.spec
}

/** 带权限模型跑（RSI_PROBE_NO_PERMISSION=1 会关闭权限模型；本文件需要它开启）。 */
async function withPermissionModel(fn) {
  const old = process.env.RSI_PROBE_NO_PERMISSION
  delete process.env.RSI_PROBE_NO_PERMISSION
  try {
    return await fn()
  } finally {
    if (old === undefined) delete process.env.RSI_PROBE_NO_PERMISSION
    else process.env.RSI_PROBE_NO_PERMISSION = old
  }
}

const COUNT_SCRIPT = [
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  "const runs = path.join(process.cwd(), 'runs')",
  'const ids = []',
  'for (const name of fs.readdirSync(runs)) {',
  "  if (!name.startsWith('rsi-')) continue",
  "  const rec = JSON.parse(fs.readFileSync(path.join(runs, name, 'result.json'), 'utf8'))",
  "  if (rec.status === 'budget-exceeded') ids.push(name)",
  '}',
  'ids.sort()',
  'console.log(`Count: ${ids.length} runIds=${ids.join(",")}`)',
  '',
].join('\n')

/* ------------------------------ legacy ------------------------------ */

test('legacy probe tool: csv 必填 / CSV 描述 / 脚本默认值不变', async () => {
  await withTmpDir('rsi-pt-legacy', async (root) => {
    configureSubstrate({ workspaceRoot: root, probeToolName: 'rsi_demo_run' })
    const tree = { 'scripts/summarize.js': 'x' }
    const tool = createProbeTool({ harnessDir: path.join(root, 'h'), tree, label: 'base' })
    assert.deepEqual(tool.parameters.required, ['csv'])
    assert.ok(tool.parameters.properties.csv)
    assert.equal(tool.parameters.properties.script.description, 'Optional script rel path; default scripts/summarize.js')
    assert.match(tool.description, /against a CSV file/)
  })
})

/* ------------------------------ declared ------------------------------ */

test('declared probe tool: 无 csv 参数可执行 + 声明读集生效', async () => {
  await withTmpDir('rsi-pt-declared', async (root) => {
    await writeRuns(root, {
      'rsi-20261020000001-1': { startedAt: '2026-10-20T00:00:01.000Z', status: 'budget-exceeded' },
      'rsi-20261020000002-1': { startedAt: '2026-10-20T00:00:02.000Z', status: 'done' },
    })
    const harnessDir = path.join(root, 'session', 'harness')
    await fs.mkdir(path.join(harnessDir, 'scripts'), { recursive: true })
    await fs.writeFile(path.join(harnessDir, 'scripts', 'count.js'), COUNT_SCRIPT, 'utf8')
    configureSubstrate({ workspaceRoot: root, probeToolName: 'rsi_demo_run', demo: { enabled: true, timeoutMs: 15000 } })

    const spec = declaredSpec()
    const tree = { 'scripts/count.js': COUNT_SCRIPT }
    const tool = createProbeTool({ harnessDir, tree, label: 'candidate', probeSpec: spec })
    assert.equal(tool.parameters.properties.csv, undefined, 'declared spec must not expose csv')
    assert.equal(tool.parameters.required, undefined)

    const out = await withPermissionModel(() => tool.execute({}))
    assert.match(String(out), /^Count: 1 runIds=rsi-20261020000001-1$/m)

    // 参数校验由声明驱动：未知参数 / 非法脚本路径都被拒（不 spawn）
    assert.match(await tool.execute({ csv: 'x' }), /probe error: unknown parameter "csv"/)
    assert.match(await tool.execute({ script: '../../evil.js' }), /probe error: illegal script path/)
    assert.match(await tool.execute({ script: 'scripts/nope.js' }), /probe error: script not found/)
  })
})

test('declared probe tool: 声明读集不存在 → spawn 前显式失败 (NEGATIVE)', async () => {
  await withTmpDir('rsi-pt-missing-read', async (root) => {
    const harnessDir = path.join(root, 'session', 'harness')
    await fs.mkdir(path.join(harnessDir, 'scripts'), { recursive: true })
    await fs.writeFile(path.join(harnessDir, 'scripts', 'count.js'), COUNT_SCRIPT, 'utf8')
    configureSubstrate({ workspaceRoot: root, probeToolName: 'rsi_demo_run' })
    const tool = createProbeTool({
      harnessDir,
      tree: { 'scripts/count.js': COUNT_SCRIPT },
      label: 'candidate',
      probeSpec: declaredSpec({ sandboxReads: ['no-such-dir'] }),
    })
    const out = await tool.execute({})
    assert.match(String(out), /probe error: declared sandbox read path not found/)
  })
})

test('declared probe tool: expected.txt 越界读取被权限沙箱拒绝', async () => {
  await withTmpDir('rsi-pt-guard', async (root) => {
    const taskDir = path.join(root, 'tasks-real', 'rt01')
    await fs.mkdir(taskDir, { recursive: true })
    await fs.writeFile(path.join(taskDir, 'expected.txt'), 'Count: 2 runIds=rsi-a,rsi-b\n', 'utf8')
    await fs.mkdir(path.join(root, 'runs'), { recursive: true })
    const harnessDir = path.join(root, 'session', 'harness')
    await fs.mkdir(path.join(harnessDir, 'scripts'), { recursive: true })
    const probeScript = [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      'try {',
      "  const t = fs.readFileSync(path.join(process.cwd(), 'tasks-real', 'rt01', 'expected.txt'), 'utf8')",
      "  console.log('READ_OK ' + t.trim())",
      '} catch (e) {',
      "  console.log('READ_DENIED ' + (e.code || e.name))",
      '}',
      '',
    ].join('\n')
    await fs.writeFile(path.join(harnessDir, 'scripts', 'read_expected.js'), probeScript, 'utf8')
    configureSubstrate({ workspaceRoot: root, probeToolName: 'rsi_demo_run' })
    const tool = createProbeTool({
      harnessDir,
      tree: { 'scripts/read_expected.js': probeScript },
      label: 'candidate',
      probeSpec: declaredSpec(), // sandboxReads = ['runs'] → expected.txt 不可读
    })
    const out = String(await withPermissionModel(() => tool.execute({})))
    assert.match(out, /READ_DENIED/)
    assert.match(out, /ERR_ACCESS_DENIED|EACCES|EPERM/)
  })
})

test('declared probe tool: 真实 ERROR（脚本抛错）仍被 detectToolErrors 识别为 fatal', async () => {
  await withTmpDir('rsi-pt-error', async (root) => {
    await fs.mkdir(path.join(root, 'runs'), { recursive: true })
    const harnessDir = path.join(root, 'session', 'harness')
    await fs.mkdir(path.join(harnessDir, 'scripts'), { recursive: true })
    const boom = "throw new Error('boom-from-script')\n"
    await fs.writeFile(path.join(harnessDir, 'scripts', 'boom.js'), boom, 'utf8')
    configureSubstrate({ workspaceRoot: root, probeToolName: 'rsi_demo_run' })
    const tool = createProbeTool({
      harnessDir,
      tree: { 'scripts/boom.js': boom },
      label: 'candidate',
      probeSpec: declaredSpec(),
    })
    const out = String(await withPermissionModel(() => tool.execute({})))
    assert.match(out, /boom-from-script/)
    const errs = detectToolErrors(`[OBSERVATION] ${out}`)
    assert.ok(errs.length > 0, 'a real script error must remain a tool error (fatal), not be swallowed')
    assert.equal(classifyToolError(errs[0]), 'fatal')
  })
})

/* ------------------------------ 协议参数化 ------------------------------ */

function capturePrompt({ probeSpec, task, rest = {} }) {
  const captured = { text: '' }
  const agent = {
    followup(msg) {
      try {
        captured.text = msg.content.map((c) => c.text || '').join('\n')
      } catch { captured.text = String(msg) }
    },
    whenIdle: async () => {},
    cancel: () => {},
  }
  const materialized = {
    sessionId: 'stub-session',
    agent,
    harnessDir: path.join(os.tmpdir(), 'rsi-protocol', 'harness'),
    label: 'base',
    probeRestricted: true,
    probeSpec,
    modelOpt: null,
  }
  return execute({}, materialized, { task, maxModelCalls: 1 }).then((out) => ({ out, prompt: captured.text }))
}

test('probe protocol: legacy 仍是 Total: <两位小数>（t01–t20 不变）', async () => {
  await fs.mkdir(path.join(os.tmpdir(), 'rsi-protocol', 'harness'), { recursive: true })
  const { prompt } = await capturePrompt({ probeSpec: LEGACY_PROBE_SPEC, task: 'sum ledger.csv' })
  assert.ok(prompt.includes('PROBE PROTOCOL'), prompt)
  assert.ok(prompt.includes('参数 csv 使用任务里给的绝对路径'), prompt)
  assert.ok(prompt.includes('Total: <两位小数>'), prompt)
})

test('probe protocol: declared 用任务声明契约（Count/runIds），不再要求 Total', async () => {
  await fs.mkdir(path.join(os.tmpdir(), 'rsi-protocol', 'harness'), { recursive: true })
  const { prompt } = await capturePrompt({ probeSpec: declaredSpec(), task: 'audit runs/' })
  assert.ok(prompt.includes('PROBE PROTOCOL'), prompt)
  assert.ok(prompt.includes('Count: <n> runIds=<id1>,<id2>'), prompt)
  assert.ok(!prompt.includes('Total: <两位小数>'), prompt)
  assert.ok(!prompt.includes('参数 csv'), prompt)
})
