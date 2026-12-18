// plugin/test/base-selection.test.js — R13/P1-1 默认 base 选择语义（0 网络、0 模型）。
//
// 覆盖 loop A/B round-9 §5 P1-1 的四条验收（对应的 0 模型 spike 是
// `spike/verify-base-selection.mjs`，本文件是可进 `node --test` 的等价断言）：
//   ① 引用 runs/ 的真实任务缺显式 base → **fail-fast**（不建 run、不静默拿库末位树）；
//   ② 保留的默认（非 runs/ 任务）→ 选择依据是 **adopted_at**（不是字典序），写进
//      `result.baseSource.selection` 且 CLI 打印 `base-selection:` 告警；旧条目回退 mtime 并标注 basis；
//   ③ rt01 `taskRef` 路径 `baseSource.kind=task-spec` 不变；
//   ④ 显式 base 是 opt-in：`baseHarnessDir/baseHarnessRef` 的 `baseSource` 不带 selection（explicit）；
//      legacy t01–t20 路径（无 runs/ 引用）行为不变（仍 legacy probeSpec + 空库回退 demo-fixture）。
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

function improveTool(root, config = { workspaceRoot: root }) {
  const calls = []
  apply({ tools: { register: (t) => calls.push(t) } }, config)
  const t = calls.find((x) => x && x.name === 'rsi_improve')
  assert.ok(t, 'rsi_improve not registered')
  return t
}

async function readSingleRun(root) {
  const runsDir = path.join(root, 'runs')
  const dirs = (await fs.readdir(runsDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && d.name.startsWith('rsi-'))
  assert.equal(dirs.length, 1, `expected exactly one run dir, got ${dirs.map((d) => d.name).join(',')}`)
  return JSON.parse(await fs.readFile(path.join(runsDir, dirs[0].name, 'result.json'), 'utf8'))
}

async function writeLibraryEntry(root, id, { files, adoptedAt, experienceMtime } = {}) {
  const dir = path.join(root, '.dsh', 'harness-library', 'harnesses', id)
  const harnessDir = path.join(dir, 'harness')
  await fs.mkdir(harnessDir, { recursive: true })
  for (const [rel, content] of Object.entries(files || {})) {
    const dest = path.join(harnessDir, rel)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, content, 'utf8')
  }
  const lines = [`# ${id}`, '']
  if (adoptedAt) {
    lines.push('- adopted: true')
    lines.push('- adopted_by: rsi_accept')
    lines.push(`- adopted_at: ${adoptedAt}`)
    lines.push('- label: invariant')
    lines.push('- run: rsi-20260101000000-1')
  } else {
    // 旧格式：无 adopted_at（候选标签冒充采纳的历史条目）
    lines.push('- adopted: `invariant` (run `rsi-20260101000000-1`)')
  }
  lines.push('- cue: cue')
  lines.push('- lesson: lesson')
  lines.push('- evidence: evidence')
  lines.push('- confidence: high')
  lines.push('')
  const expPath = path.join(dir, 'EXPERIENCE.md')
  await fs.writeFile(expPath, lines.join('\n'), 'utf8')
  if (experienceMtime) await fs.utimes(expPath, experienceMtime, experienceMtime)
}

/* ---------------- ② 默认选择依据 = adopted_at（不是字典序） ---------------- */

test('rsi_improve: 默认 base = 最近采纳条目（adopted_at），不是字典序末位；依据写进 result + CLI', async () => {
  await withTmpWorkspace('rsi-basesel-adopted', async (root) => {
    const now = new Date()
    const hourAgo = new Date(now.getTime() - 3600 * 1000)
    // 'aaa' 最新采纳；'zzz' 更早（且字典序末位）——旧实现会选 zzz。
    await writeLibraryEntry(root, 'aaa', {
      adoptedAt: now.toISOString(),
      files: { 'systemprompt.md': 'aaa', 'scripts/count_budget_exceeded.js': '// aaa' },
    })
    await writeLibraryEntry(root, 'zzz', {
      adoptedAt: hourAgo.toISOString(),
      files: { 'systemprompt.md': 'zzz', 'scripts/summarize.js': '// zzz', 'LongTermMEMORY.md': 'zzz' },
    })
    const out = await improveTool(root).execute({ task: 'reconcile the monthly ledger', mode: 'real', k: 1 })
    assert.match(out, /^runId: /m, out)
    const rec = await readSingleRun(root)
    assert.equal(rec.baseSource.kind, 'library-latest')
    assert.equal(rec.baseSource.id, 'aaa', `adopted_at must win over lexicographic order (got ${rec.baseSource.id})`)
    assert.equal(rec.baseSource.selection.basis, 'adopted_at')
    assert.equal(rec.baseSource.selection.explicit, false)
    assert.ok(rec.baseSource.selection.adoptedBy === 'rsi_accept')
    assert.equal(rec.baseSource.selection.considered.length, 2)
    // 选择依据可审计：considered 里两条都带时间，zzz 更早
    const zzz = rec.baseSource.selection.considered.find((r) => r.id === 'zzz')
    assert.ok(zzz && zzz.adoptedAt < rec.baseSource.selection.adoptedAt)
    // CLI 不再"静默"：base 行带 basis，另有 base-selection 告警行
    assert.match(out, /^base: kind=library-latest id=aaa .*basis=adopted_at/m, out)
    assert.match(out, /^base-selection: basis=adopted_at .*WARNING: .*not task-matched/m, out)
    // 默认 base 不改变探针面（legacy，t01–t20 不变）
    assert.equal(rec.probeSpec.kind, 'legacy')
  })
})

test('rsi_improve: 旧格式条目（无 adopted_at）→ mtime 回退并显式标注 basis=mtime-fallback', async () => {
  await withTmpWorkspace('rsi-basesel-legacy', async (root) => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000)
    await writeLibraryEntry(root, 'ledger-1', {
      files: { 'systemprompt.md': 'legacy', 'scripts/summarize.js': '// legacy' },
      experienceMtime: twoHoursAgo,
    })
    const rec = await (async () => {
      await improveTool(root).execute({ task: 'reconcile the monthly ledger', mode: 'real', k: 1 })
      return readSingleRun(root)
    })()
    assert.equal(rec.baseSource.kind, 'library-latest')
    assert.equal(rec.baseSource.id, 'ledger-1')
    assert.equal(rec.baseSource.selection.basis, 'mtime-fallback')
    assert.notEqual(rec.baseSource.selection.basis, 'adopted_at')
  })
})

/* ---------------- ① runs/ 任务缺 base → fail-fast（不静默拿错树） ---------------- */

test('rsi_improve: 引用 runs/ 的真实任务缺 base → fail-fast，不建 run（NEGATIVE）', async () => {
  await withTmpWorkspace('rsi-basesel-runs', async (root) => {
    await writeLibraryEntry(root, 'aaa', {
      adoptedAt: new Date().toISOString(),
      files: { 'systemprompt.md': 'aaa', 'scripts/summarize.js': '// aaa' },
    })
    // 非 rt01 形状、但引用 runs/ 的真实维护任务（T2 A1/A2 的"未来的新真实任务"）
    const out = await improveTool(root).execute({
      task: '统计工作区 runs/ 下 status 恰为 failed 的 run 数量，并列出这些 runId（只读）',
      mode: 'real',
      k: 1,
    })
    assert.match(out, /^ERROR rsi_improve:.*runs\/.*no matching base harness/m, out)
    assert.match(out, /baseHarnessRef/)
    const runsExists = await fs.stat(path.join(root, 'runs')).then(() => true).catch(() => false)
    assert.equal(runsExists, false, 'fail-fast must not create a run (no silent wrong-tree real-model cycle)')
  })
})

/* ---------------- ④ legacy 路径不回退 + ③/④ 显式选择 ---------------- */

test('rsi_improve: 空库 legacy 任务 → demo-fixture（默认行为不回退，仍是 legacy probeSpec）', async () => {
  await withTmpWorkspace('rsi-basesel-empty', async (root) => {
    const rec = await (async () => {
      await improveTool(root).execute({ task: 'legacy reconcile task', mode: 'real', k: 1 })
      return readSingleRun(root)
    })()
    assert.equal(rec.baseSource.kind, 'demo-fixture')
    assert.equal(rec.baseSource.selection, undefined, 'demo fixture fallback is not a library selection')
    assert.equal(rec.probeSpec.kind, 'legacy')
    assert.deepEqual(rec.probeSpec.args, ['csv'])
  })
})

test('rsi_improve: 显式 base 是 opt-in（explicit-dir 无 selection；rt01 taskRef 仍是 task-spec）', async () => {
  await withTmpWorkspace('rsi-basesel-explicit', async (root) => {
    await writeLibraryEntry(root, 'aaa', {
      adoptedAt: new Date().toISOString(),
      files: { 'systemprompt.md': 'aaa', 'scripts/summarize.js': '// aaa' },
    })
    const tool = improveTool(root)
    const out = await tool.execute({
      task: 'a maintenance audit task',
      mode: 'real',
      k: 1,
      baseHarnessDir: path.join(RT01, 'base-tree'),
    })
    assert.match(out, /^base: kind=explicit-dir/m, out)
    let rec = await readSingleRun(root)
    assert.equal(rec.baseSource.kind, 'explicit-dir')
    assert.equal(rec.baseSource.selection, undefined, 'explicit selection must not be marked as a default')
    assert.ok(rec.baseSource.files.includes('scripts/count_budget_exceeded.js'))
  })

  await withTmpWorkspace('rsi-basesel-taskref', async (root) => {
    await fs.mkdir(path.join(root, 'tasks-real'), { recursive: true })
    await fs.cp(RT01, path.join(root, 'tasks-real', 'rt01'), { recursive: true })
    const out = await improveTool(root).execute({
      task: 'rt01: audit runs/ for budget-exceeded',
      mode: 'real',
      k: 1,
      taskRef: 'rt01',
    })
    assert.match(out, /^base: kind=task-spec/m, out)
    const rec = await readSingleRun(root)
    assert.equal(rec.baseSource.kind, 'task-spec')
    assert.equal(rec.baseSource.selection, undefined)
    assert.equal(rec.taskSpecSource.taskId, 'rt01')
    assert.equal(rec.probeSpec.kind, 'declared')
  })
})
