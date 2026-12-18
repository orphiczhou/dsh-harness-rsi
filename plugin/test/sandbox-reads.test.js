// plugin/test/sandbox-reads.test.js — R11/P0：`--allow-fs-read` 读集归一化（去重/去嵌套/父先子后）。
//
// 背景（A7 六组本机最小复现，见 docs/00-runlog.md §R11）：真实 run `rsi-20261022144129-1` 的 base 探测
// 在 `readdirSync(runs)` 处 `ERR_ACCESS_DENIED`，原因是 `sandboxReads = [harnessDir, ...reads]` 把
// `runs/_sessions/<sid>/harness`（声明读根 `runs/` 的子孙）排在父条目**前面**，Node 24 的权限模型
// 在「子先父后」时丢失父授权。本文件钉住三件事：
//   ① 嵌套（子先父后）→ 归一化为父条目（子被剔除），且**真实 spawn** 下 `runs/` 可读；
//      同一布局用「旧顺序」直跑仍是 DENIED（负控：证明该布局确实会踩上游缺陷）；
//   ② legacy 两条不相交路径（harnessDir + tasks/*.csv）授权语义/路径不变（不新增、不丢失）；
//   ③ 空/单路径/重复 边界。
// 只写 os.tmpdir()，0 网络、0 模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

import {
  configureSubstrate,
  createProbeTool,
  normalizeSandboxReads,
  permissionArgs,
} from '../src/substrate.js'
import { normalizeProbeDeclaration } from '../src/task-spec.js'

async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    await fn(root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

/** 读 runs/ 统计 budget-exceeded 的 base 脚本（与 rt01 base 树同形；不捕获异常 → 拒绝会到 stderr）。 */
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

async function writeRuns(root, records) {
  for (const [name, rec] of Object.entries(records)) {
    const dir = path.join(root, 'runs', name)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(rec), 'utf8')
  }
}

function spawnNode(args, cwd) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    const child = spawn(process.execPath, args, { cwd, windowsHide: true })
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.on('error', (e) => resolve({ code: -2, stdout, stderr: String(e) }))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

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

function declaredSpec() {
  const out = normalizeProbeDeclaration({
    args: {},
    sandboxReads: ['runs'],
    outputContract: {
      lineRegex: '^Count: \\d+ runIds=[A-Za-z0-9._-]*(?:,[A-Za-z0-9._-]+)*$',
      requireSingleLine: true,
    },
  })
  assert.equal(out.ok, true, out.error)
  return out.spec
}

/* ------------------------- ① 嵌套：子先父后 → 父优先 ------------------------- */

test('nested reads: 子先父后 → 归一化为父条目；真实 --allow-fs-read 下 runs/ 可读（旧顺序仍 DENIED）', async () => {
  await withTmpDir('rsi-r11-nested', async (root) => {
    await writeRuns(root, {
      'rsi-20261020000001-1': { startedAt: '2026-10-20T00:00:01.000Z', status: 'budget-exceeded' },
      'rsi-20261020000002-1': { startedAt: '2026-10-20T00:00:02.000Z', status: 'done' },
    })
    const runsRoot = path.join(root, 'runs')
    // 运行期布局（真实）：harness 是声明读根 runs/ 的**子孙**。
    const harnessDir = path.join(runsRoot, '_sessions', 'abcd1234-base', 'harness')
    await fs.mkdir(path.join(harnessDir, 'scripts'), { recursive: true })
    await fs.writeFile(path.join(harnessDir, 'scripts', 'count.js'), COUNT_SCRIPT, 'utf8')

    // 旧顺序（子先父后）在真实 spawn 下仍 DENIED：证明该布局确实触发上游缺陷（负控）。
    const old = await withPermissionModel(() => spawnNode(
      ['--permission', `--allow-fs-read=${harnessDir}`, `--allow-fs-read=${runsRoot}`,
        path.join(harnessDir, 'scripts', 'count.js')],
      root,
    ))
    assert.match(String(old.stderr + old.stdout), /ERR_ACCESS_DENIED/,
      `旧顺序（子先父后）必须 DENIED（Node ${process.version}）；实际 rc=${old.code} ...`)

    // 归一化：父条目在、子条目被父覆盖而剔除、父先子后。
    const normalized = normalizeSandboxReads([harnessDir, runsRoot], { cwd: root })
    assert.deepEqual(normalized, [path.resolve(runsRoot)], '子条目必须先被父条目覆盖并剔除')
    assert.deepEqual(permissionArgs([harnessDir, runsRoot], { cwd: root }),
      ['--permission', `--allow-fs-read=${path.resolve(runsRoot)}`])

    // 真实执行面：探针工具走 runNode（归一化后的 flags）→ readdirSync(runs) 成功。
    configureSubstrate({ workspaceRoot: root, probeToolName: 'rsi_demo_run', demo: { enabled: true, timeoutMs: 15000 } })
    const tool = createProbeTool({
      harnessDir,
      tree: { 'scripts/count.js': COUNT_SCRIPT },
      label: 'nested-base',
      probeSpec: declaredSpec(),
    })
    const out = String(await withPermissionModel(() => tool.execute({})))
    assert.match(out, /^Count: 1 runIds=rsi-20261020000001-1$/m,
      `父优先后 runs/ 必须可读；实际观测 ${JSON.stringify(out.slice(0, 200))}`)
  })
})

/* ------------------------- ② legacy：两条不相交路径不变 ------------------------- */

test('legacy reads: harnessDir + tasks/*.csv 两条路径不新增/不丢失（语义不变）', async () => {
  await withTmpDir('rsi-r11-legacy', async (root) => {
    const harnessDir = path.join(root, '_sessions', 's1', 'harness')
    const csv = path.join(root, 'tasks', 't01', 'ledger.csv')
    await fs.mkdir(path.dirname(csv), { recursive: true })
    await fs.writeFile(csv, 'a,b\n', 'utf8')

    const normalized = normalizeSandboxReads([harnessDir, csv], { cwd: root })
    assert.deepEqual([...normalized].sort(), [path.resolve(csv), path.resolve(harnessDir)].sort(),
      'legacy 两条不相交路径必须都保留（不新增、不丢弃）')
    const flags = permissionArgs([harnessDir, csv], { cwd: root })
    assert.equal(flags.length, 3, `--permission + 2 × --allow-fs-read；实际 ${JSON.stringify(flags)}`)
    assert.ok(flags.includes(`--allow-fs-read=${path.resolve(harnessDir)}`))
    assert.ok(flags.includes(`--allow-fs-read=${path.resolve(csv)}`))

    // 若 csv 落在 harnessDir 内（legacy 也允许）：父条目覆盖 → 只保留 harnessDir，行为不变。
    const innerCsv = path.join(harnessDir, 'tasks', 'ledger.csv')
    assert.deepEqual(normalizeSandboxReads([harnessDir, innerCsv], { cwd: root }), [path.resolve(harnessDir)])
  })
})

/* ------------------------- ③ 空 / 单路径 / 重复 ------------------------- */

test('empty/single/duplicate reads: 不抛错、不新增条目、父先子后稳定', async () => {
  await withTmpDir('rsi-r11-edges', async (root) => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'a', 'b')
    assert.deepEqual(normalizeSandboxReads([], { cwd: root }), [])
    assert.deepEqual(normalizeSandboxReads(undefined, { cwd: root }), [])
    assert.deepEqual(normalizeSandboxReads(['', '   ', null], { cwd: root }), [])
    assert.deepEqual(normalizeSandboxReads([a], { cwd: root }), [path.resolve(a)])
    assert.deepEqual(normalizeSandboxReads([a, a, `${a}${path.sep}`], { cwd: root }), [path.resolve(a)],
      '同一路径（含尾分隔符）必须去重')
    assert.deepEqual(normalizeSandboxReads([b, a], { cwd: root }), [path.resolve(a)],
      '父在前、子被剔除；顺序与输入顺序无关')
    assert.deepEqual(permissionArgs([], { cwd: root }), ['--permission'],
      '空读集 = 只有 --permission（任何读都被拒），与旧行为一致')
  })
})
