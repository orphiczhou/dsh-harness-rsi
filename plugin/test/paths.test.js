// plugin/test/paths.test.js — 任务路径规范化 / 探针入口路径校验（R6/P0-1 回归）。
//
// 背景（真实失败，不是假想）：3/3 次真模 run 的任务文本 `…\tasks\t01\ledger.csv` 进入模型后，
// 工具调用参数变成 `…\tasks\01\ledger.csv`（`t` 被 JSON 转义吃掉）→ base 探测 ENOENT。
// 本文件锁定两层修复：
//   1) 交给模型的任务文本一律正斜杠（normalizeTaskPaths）；
//   2) 探针工具入口：控制字符路径 → 显式拒绝；反斜杠 → 规范化；文件不存在 → spawn 前快速失败
//      （可复核诊断，绝不静默把 ENOENT 留给脚本子进程）。
//
// 覆盖 DoD（A/R2 T1）：「模拟 `tasks\t01`（含 TAB）→ 被规范化或明确拒绝（不静默 ENOENT）」。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  normalizePathText,
  normalizeTaskPaths,
  taskPathsChanged,
  inspectProbePath,
  diagnoseMissingPath,
  describeControlChar,
} from '../src/paths.js'
import { createProbeTool, configureSubstrate } from '../src/substrate.js'

/* ------------------------------ text normalization ------------------------------ */

test('normalizePathText: Windows 反斜杠绝对路径 → 正斜杠（中文标点处停）', () => {
  const input = '对账：读取 D:\\Codes\\RSI\\dsh-harness-rsi\\tasks\\t01\\ledger.csv，汇总金额。期望值见 D:\\Codes\\RSI\\dsh-harness-rsi\\tasks\\t01\\expected.txt'
  const out = normalizePathText(input)
  assert.equal(
    out,
    '对账：读取 D:/Codes/RSI/dsh-harness-rsi/tasks/t01/ledger.csv，汇总金额。期望值见 D:/Codes/RSI/dsh-harness-rsi/tasks/t01/expected.txt',
  )
  assert.ok(!out.includes('\\'), 'no backslash may survive in the task text handed to the model')
  // 幂等：已是正斜杠 / 普通文本不改变
  assert.equal(normalizePathText(out), out)
  assert.equal(normalizePathText('no paths here'), 'no paths here')
  assert.equal(normalizePathText(''), '')
})

test('normalizeTaskPaths: string / object / array 都递归规范化，且不修改入参', () => {
  const task = { prompt: 'read D:\\a\\b.csv', csvPath: 'C:\\x\\y.csv', n: 1, nested: { p: 'E:\\z\\w.txt' } }
  const out = normalizeTaskPaths(task)
  assert.equal(out.prompt, 'read D:/a/b.csv')
  assert.equal(out.csvPath, 'C:/x/y.csv')
  assert.equal(out.nested.p, 'E:/z/w.txt')
  assert.equal(out.n, 1)
  assert.equal(task.prompt, 'read D:\\a\\b.csv', 'input object must not be mutated')
  assert.deepEqual(normalizeTaskPaths(['D:\\a\\b.csv', 2]), ['D:/a/b.csv', 2])
  assert.equal(taskPathsChanged(task, out), true)
  assert.equal(taskPathsChanged('plain', 'plain'), false)
})

/* ------------------------------ probe path inspection ------------------------------ */

test('inspectProbePath: 含 TAB（JSON 转义典型形态）→ 显式拒绝，不 spawn', () => {
  const withTab = 'D:\\Codes\\RSI\\tasks\t01\\ledger.csv' // 注意：\t 是真正的 TAB
  assert.ok(withTab.includes('\t'))
  const r = inspectProbePath(withTab, { cwd: 'D:\\Codes\\RSI', exists: () => true })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'control-char')
  assert.match(r.error, /probe error/)
  assert.match(r.error, /U\+0009 \(TAB\)/)
  assert.match(r.error, /forward slashes/i)
  assert.ok(r.error.includes('index'), 'diagnosis must point at the offending character index')
})

test('inspectProbePath: 反斜杠路径 → 规范化后命中（normalized=true）', () => {
  const abs = path.resolve('C:\\work', 'tasks\\t01\\ledger.csv')
  const r = inspectProbePath('C:\\work\\tasks\\t01\\ledger.csv', {
    cwd: 'C:\\nonexistent',
    exists: (p) => p === abs,
  })
  assert.equal(r.ok, true)
  assert.equal(r.path, abs)
  assert.equal(r.normalized, true)
  assert.equal(r.original, 'C:\\work\\tasks\\t01\\ledger.csv')
})

test('inspectProbePath: 文件不存在 → existsSync 快失败 + didYouMean（丢首字母的路径段）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-paths-'))
  try {
    await fs.mkdir(path.join(root, 'tasks', 't01'), { recursive: true })
    await fs.writeFile(path.join(root, 'tasks', 't01', 'ledger.csv'), 'amount\n1\n', 'utf8')
    // 模型丢 `t` 后的形态：tasks\01\ledger.csv（无 TAB，纯粹少字符）
    const bent = path.join(root, 'tasks', '01', 'ledger.csv')
    const r = inspectProbePath(bent, { cwd: root })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'not-found')
    assert.match(r.error, /probe error: csv not found/)
    assert.ok(r.didYouMean && r.didYouMean.endsWith(path.join('tasks', 't01', 'ledger.csv')), `didYouMean=${r.didYouMean}`)
    // 空路径
    assert.equal(inspectProbePath('', { cwd: root }).code, 'empty')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('diagnoseMissingPath: 多个近似兄弟项时不猜（didYouMean=null）', () => {
  const exists = (p) => p === path.resolve('/w') || p === path.resolve('/w', 'tasks')
  const readdir = () => ['t01', 'x01']
  const diag = diagnoseMissingPath(path.resolve('/w', 'tasks', '01', 'ledger.csv'), { exists, readdir })
  assert.deepEqual(diag.missingSegments, ['01', 'ledger.csv'])
  assert.equal(diag.didYouMean, null)
})

test('describeControlChar: 可读名称', () => {
  assert.equal(describeControlChar(9), 'U+0009 (TAB)')
  assert.equal(describeControlChar(10), 'U+000A (LF)')
  assert.equal(describeControlChar(0), 'U+0000 (NUL)')
})

/* ----------------------- probe tool integration (real spawn) ----------------------- */

/** 在 tmp workspace 里造 harness dir + 脚本 + 任务 CSV。 */
async function makeProbeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-probe-'))
  const sessionDir = path.join(root, 'harness-session')
  const harnessDir = path.join(sessionDir, 'harness')
  await fs.mkdir(path.join(harnessDir, 'scripts'), { recursive: true })
  await fs.writeFile(
    path.join(harnessDir, 'scripts', 'summarize.js'),
    "const fs = require('node:fs')\nconst rows = fs.readFileSync(process.argv[2], 'utf8').trim().split(/\\r?\\n/).slice(1)\nlet total = 0\nfor (const r of rows) total += Number(r.trim())\nconsole.log(`Total: ${total.toFixed(2)}`)\n",
    'utf8',
  )
  await fs.mkdir(path.join(root, 'tasks', 't01'), { recursive: true })
  await fs.writeFile(path.join(root, 'tasks', 't01', 'ledger.csv'), 'amount\n100.25\n-20.10\n5.00\n', 'utf8')
  return { root, harnessDir, tree: { 'scripts/summarize.js': 'ok' } }
}

test('createProbeTool: 反斜杠 csv 路径被规范化后正常执行（真 spawn）', async () => {
  const { root, harnessDir, tree } = await makeProbeWorkspace()
  const oldEnv = process.env.RSI_PROBE_NO_PERMISSION
  process.env.RSI_PROBE_NO_PERMISSION = '1'
  try {
    configureSubstrate({ workspaceRoot: root })
    const tool = createProbeTool({ harnessDir, tree, label: 'base' })
    // 反斜杠路径（合法 Windows 写法）→ 规范化 → 命中 → 脚本输出
    const backslashCsv = path.join(root, 'tasks', 't01', 'ledger.csv')
    const out = await tool.execute({ csv: backslashCsv })
    assert.match(out, /^Total: 85\.15$/m, `out=${out}`)
    // 诊断落盘可复核
    const diag = JSON.parse(fsSync.readFileSync(path.join(path.dirname(harnessDir), 'probe-path.json'), 'utf8'))
    assert.equal(diag.ok, true)
  } finally {
    if (oldEnv === undefined) delete process.env.RSI_PROBE_NO_PERMISSION
    else process.env.RSI_PROBE_NO_PERMISSION = oldEnv
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('createProbeTool: TAB 路径 → probe error 文本（不静默 ENOENT）+ 诊断落盘', async () => {
  const { root, harnessDir, tree } = await makeProbeWorkspace()
  try {
    configureSubstrate({ workspaceRoot: root })
    const tool = createProbeTool({ harnessDir, tree, label: 'base' })
    const tabCsv = `${path.join(root, 'tasks', 't01', 'ledger.csv').replace(/t01/, '\t01')}`
    assert.ok(tabCsv.includes('\t'))
    const out = await tool.execute({ csv: tabCsv })
    assert.match(out, /^probe error: csv path contains control character U\+0009 \(TAB\)/)
    assert.ok(!/ENOENT/.test(out), 'must fail fast in the tool, not by spawning a script that ENOENTs')
    const diag = JSON.parse(fsSync.readFileSync(path.join(path.dirname(harnessDir), 'probe-path.json'), 'utf8'))
    assert.equal(diag.ok, false)
    assert.equal(diag.code, 'control-char')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('createProbeTool: 丢失字母的路径 → probe error + didYouMean（可复核，不静默）', async () => {
  const { root, harnessDir, tree } = await makeProbeWorkspace()
  try {
    configureSubstrate({ workspaceRoot: root })
    const tool = createProbeTool({ harnessDir, tree, label: 'base' })
    const bent = path.join(root, 'tasks', '01', 'ledger.csv') // 模型丢 `t` 的形态
    const out = await tool.execute({ csv: bent })
    assert.match(out, /^probe error: csv not found:/)
    assert.match(out, /did you mean .*t01/, `out=${out}`)
    const diag = JSON.parse(fsSync.readFileSync(path.join(path.dirname(harnessDir), 'probe-path.json'), 'utf8'))
    assert.equal(diag.ok, false)
    assert.equal(diag.code, 'not-found')
    assert.ok(diag.didYouMean && diag.didYouMean.endsWith('t01' + path.sep + 'ledger.csv'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
