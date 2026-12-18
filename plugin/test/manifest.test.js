// plugin/test/manifest.test.js — R13/P1-3 证据可复现（0 网络、0 模型）。
//
// 覆盖 loop A/B round-9 §5 P1-3 的验收：
//   - provider 请求记录之和 == `result.budget`（账本与预算不得互相矛盾）；
//   - manifest 缺文件/被篡改/缺 manifest → **显式失败**（不静默）；
//   - 清单外文件（index.js 在 runner 收口后写的 accept-hint.json）报告但不判失败；
//   - `runs/` 仍 gitignore（本测试证明证据是纯增量文件，不改运行语义）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { improve } from '../src/runner.js'
import {
  MANIFEST_FILENAME,
  computeManifest,
  digestOfArtifacts,
  sha256Hex,
  verifyManifest,
  writeManifest,
} from '../src/manifest.js'
import { buildProviderLedger, PROVIDER_LEDGER_FILENAME } from '../src/provider-ledger.js'
import {
  BASE_TRAJECTORY,
  INVARIANT_TRAJECTORY,
} from './fixtures/loop/trajectories.js'

async function withTmpCwd(prefix, fn) {
  const oldCwd = process.cwd()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    process.chdir(root)
    return await fn(root)
  } finally {
    try { process.chdir(oldCwd) } catch { /* noop */ }
    try { await fs.rm(root, { recursive: true, force: true }) } catch { /* noop */ }
  }
}

function makeStubSubstrate({ trajectories = {}, usageByLabel = {} } = {}) {
  return {
    async materialize(_ctx, { tree, label, runId }) {
      return { sessionId: `s-${label}-${runId}`, agent: { label, runId }, applyCount: 1, async undo() { /* noop */ } }
    },
    async execute(_ctx, materialized) {
      const lbl = materialized.agent.label
      return {
        ok: true,
        error: '',
        trajectory: trajectories[lbl] != null ? trajectories[lbl] : '',
        deliverable: null,
        usage: { modelCalls: 0, tokens: 0, elapsedMs: 0, ...(usageByLabel[lbl] || {}) },
      }
    },
    async release() { /* noop */ },
  }
}

/* -------------------- 账本纯函数：totals == budget -------------------- */

test('provider ledger: sessions 之和 == record.budget（不一致时如实 consistent=false）', () => {
  const record = {
    runId: 'rsi-x',
    base: { sessionId: 's-base', usage: { modelCalls: 1, tokens: 10, elapsedMs: 5 } },
    candidatesSource: 'probe',
    candidates: [{ label: 'invariant', sessionId: 's-inv', usage: { modelCalls: 2, tokens: 20, elapsedMs: 7, calls: [7, 13] } }],
    editor: { sessionId: 's-editor', usage: { modelCalls: 1, tokens: 5, elapsedMs: 3 } },
    budget: { modelCalls: 4, tokens: 35, elapsedMs: 15 },
  }
  const ledger = buildProviderLedger(record)
  assert.equal(ledger.totals.modelCalls, 4)
  assert.equal(ledger.totals.tokens, 35)
  assert.equal(ledger.requestCount, 4)
  assert.equal(ledger.consistent, true)
  assert.deepEqual(ledger.sessions.map((s) => s.stage), ['base-probe', 'candidate-probe', 'propose-editor'])
  // 宿主暴露 per-call tokens 时逐调用记录；候选会话的 2 次调用 = [7,13]
  const cand = ledger.sessions.find((s) => s.stage === 'candidate-probe')
  assert.deepEqual(cand.perCall, [{ index: 1, tokens: 7 }, { index: 2, tokens: 13 }])

  // 预算被改大/改小 → 账本不撒谎，显式 consistent=false（不静默对齐）
  const bad = buildProviderLedger({ ...record, budget: { modelCalls: 5, tokens: 35, elapsedMs: 15 } })
  assert.equal(bad.consistent, false)
  assert.match(bad.note, /MISMATCH/)
})

/* ---------- runner 端到端：manifest + 账本落盘，且可重算/可发现篡改 ---------- */

async function makeRun() {
  const substrate = makeStubSubstrate({
    trajectories: { base: BASE_TRAJECTORY, invariant: INVARIANT_TRAJECTORY },
    usageByLabel: {
      base: { modelCalls: 1, tokens: 10, elapsedMs: 1 },
      invariant: { modelCalls: 2, tokens: 20, elapsedMs: 2 },
    },
  })
  const rec = await improve({}, {
    task: 'ledger-1',
    k: 1,
    mode: 'deterministic',
    baseTree: { 'systemprompt.md': 'base' },
    cfg: { libraryRoot: '.dsh/harness-library', runsDir: 'runs' },
    substrate,
  })
  const runDir = path.join('runs', rec.runId)
  return { rec, runDir }
}

test('runner: manifest.json/provider-requests.json 落盘；账本 == budget；重算 PASS', async () => {
  await withTmpCwd('rsi-manifest-run', async () => {
    const { rec, runDir } = await makeRun()
    assert.equal(rec.status, 'done')
    assert.equal(rec.evidenceManifest.path, MANIFEST_FILENAME)
    assert.equal(rec.providerRequests.path, PROVIDER_LEDGER_FILENAME)
    assert.equal(rec.providerRequests.consistent, true)

    const ledger = JSON.parse(await fs.readFile(path.join(runDir, PROVIDER_LEDGER_FILENAME), 'utf8'))
    assert.equal(ledger.totals.modelCalls, rec.budget.modelCalls)
    assert.equal(ledger.totals.tokens, rec.budget.tokens)
    assert.equal(ledger.consistent, true)
    assert.equal(ledger.requestCount, rec.budget.modelCalls)

    const manifest = JSON.parse(await fs.readFile(path.join(runDir, MANIFEST_FILENAME), 'utf8'))
    assert.equal(manifest.algorithm, 'sha256')
    assert.match(manifest.digest, /^[0-9a-f]{64}$/)
    const paths = manifest.artifacts.map((a) => a.path)
    for (const expected of ['result.json', 'TASK.md', 'base-trajectory.md', 'candidates.json', 'contrast.json', 'decision.json', PROVIDER_LEDGER_FILENAME]) {
      assert.ok(paths.includes(expected), `manifest missing ${expected}: ${paths.join(',')}`)
    }
    assert.ok(!paths.includes(MANIFEST_FILENAME), 'manifest must not list itself')

    const v = await verifyManifest(runDir)
    assert.equal(v.ok, true, v.reason || '')
    assert.equal(v.recomputedDigest, manifest.digest)
    // 摘要算法可独立复算（不依赖 manifest 自身）
    assert.equal(digestOfArtifacts(manifest.artifacts), manifest.digest)
    assert.equal(sha256Hex(Buffer.from('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')

    // 清单外文件（runner 收口后 index.js 会写的 accept-hint.json）→ 报告但不算失败
    await fs.writeFile(path.join(runDir, 'accept-hint.json'), '{}', 'utf8')
    const v2 = await verifyManifest(runDir)
    assert.equal(v2.ok, true)
    assert.ok(v2.unlisted.includes('accept-hint.json'))
  })
})

test('verifyManifest: 篡改一个字节 → 显式 mismatch；缺文件 → missing；缺 manifest → 显式失败', async () => {
  await withTmpCwd('rsi-manifest-tamper', async () => {
    const { runDir } = await makeRun()
    const okRun = await verifyManifest(runDir)
    assert.equal(okRun.ok, true)

    // 1) 篡改：在 result.json 末尾追加一个字节（JSON 仍可解析，哈希必变）
    const resultPath = path.join(runDir, 'result.json')
    const original = await fs.readFile(resultPath)
    await fs.writeFile(resultPath, Buffer.concat([original, Buffer.from('\n')]))
    const tampered = await verifyManifest(runDir)
    assert.equal(tampered.ok, false)
    assert.ok(tampered.mismatched.some((m) => m.path === 'result.json'), JSON.stringify(tampered.mismatched))
    assert.match(tampered.reason, /hash mismatch/)
    await fs.writeFile(resultPath, original)

    // 2) 缺文件：删掉一个 manifest 列出的工件
    const baseTraj = path.join(runDir, 'base-trajectory.md')
    const baseBuf = await fs.readFile(baseTraj)
    await fs.rm(baseTraj)
    const missing = await verifyManifest(runDir)
    assert.equal(missing.ok, false)
    assert.ok(missing.missing.includes('base-trajectory.md'))
    assert.match(missing.reason, /missing/)
    await fs.writeFile(baseTraj, baseBuf)

    // 3) 缺 manifest：显式失败（不得静默当 PASS）
    const noManifest = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-manifest-none-'))
    try {
      await fs.cp(runDir, noManifest, { recursive: true })
      await fs.rm(path.join(noManifest, MANIFEST_FILENAME))
      const r = await verifyManifest(noManifest)
      assert.equal(r.ok, false)
      assert.match(r.reason, /manifest missing/)
    } finally {
      await fs.rm(noManifest, { recursive: true, force: true })
    }
  })
})

test('computeManifest/writeManifest: digest 与文件内容绑定（同内容同摘要，变内容变摘要）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-manifest-digest-'))
  try {
    await fs.writeFile(path.join(dir, 'a.txt'), 'one', 'utf8')
    await fs.writeFile(path.join(dir, 'b.txt'), 'two', 'utf8')
    const m1 = await computeManifest(dir, { runId: 'x' })
    assert.equal(m1.artifacts.length, 2)
    await fs.writeFile(path.join(dir, 'a.txt'), 'one!', 'utf8')
    const m2 = await computeManifest(dir, { runId: 'x' })
    assert.notEqual(m1.digest, m2.digest)
    const written = await writeManifest(dir, { runId: 'x' })
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, MANIFEST_FILENAME), 'utf8'))
    assert.equal(onDisk.digest, written.digest)
    assert.equal((await verifyManifest(dir)).ok, true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
