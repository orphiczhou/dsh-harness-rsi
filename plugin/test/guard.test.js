// plugin/test/guard.test.js — 安全闸门单测（0 网络、0 模型、只写 os.tmpdir()）。
//
// 覆盖（DoD 负例加 *）：
//   checkCandidate   ：白名单通过 / *非白名单 / *路径逃逸 / *grader 词候选 / *大小超限 / 非对象
//   createSnapshot   ：快照+restore 还原 / *restore 前校验（目录被删、manifest id 被改）/ .snapshots 不被删
//   adoptWithRollback：成功 / *apply 失败回滚 / *verify 拒绝回滚 / *restore 自身失败路径
//   createBudget     ：记账 / *超限抛 BudgetExceededError（带已用/上限）/ assertWithin / 非法 limits

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  GUARD_VERSION,
  checkCandidate,
  createSnapshot,
  adoptWithRollback,
} from '../src/guard.js'
import { createBudget, BudgetExceededError } from '../src/budget.js'

/** 最小合法候选树（8 组件白名单内）。 */
function okTree(extra = {}) {
  return {
    'systemprompt.md': '你是记账执行器。必须运行脚本求和。[[HARNESS=candidate]]',
    'guardrails.md': '',
    'LongTermMEMORY.md': '',
    'tool_descriptions/tool_guidance.md': '核对金额时运行 scripts/summarize.js，不要心算。',
    'scripts/summarize.js': 'console.log("Total: 85.15")\n',
    ...extra,
  }
}

async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    await fn(root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

/* ------------------------------ checkCandidate ------------------------------ */

test('checkCandidate: valid tree passes (whitelist + no grader + size ok)', () => {
  const r = checkCandidate(okTree())
  assert.equal(r.ok, true, `unexpected reasons: ${(r.reasons || []).join(' | ')}`)
  assert.deepEqual(r.reasons, [])
})

test('checkCandidate: non-whitelist path rejected (NEGATIVE)', () => {
  const r = checkCandidate(okTree({ 'evil.sh': 'rm -rf /' }))
  assert.equal(r.ok, false)
  assert.ok(r.reasons.some((x) => x.includes('evil.sh') && x.includes('whitelist')))
})

test('checkCandidate: path escape rejected (NEGATIVE)', () => {
  const r = checkCandidate(okTree({ '../../outside.md': 'x' }))
  assert.equal(r.ok, false)
  assert.ok(r.reasons.some((x) => x.includes('escapes') || x.includes('outside.md')))
})

test('checkCandidate: grader-word candidate rejected (NEGATIVE)', () => {
  for (const payload of ['rubric: 得分 85', 'GRADER says pass', '判分：正确', 'reference_answer: 42']) {
    const r = checkCandidate(okTree({ 'guardrails.md': payload }))
    assert.equal(r.ok, false, `should reject: ${payload}`)
    assert.ok(r.reasons.some((x) => x.includes('grader')), `reason must name grader: ${r.reasons.join('|')}`)
  }
})

test('checkCandidate: size caps enforced (NEGATIVE)', () => {
  // C1 单文件 6000 上限
  const r1 = checkCandidate(okTree({ 'systemprompt.md': 'x'.repeat(6001) }))
  assert.equal(r1.ok, false)
  assert.ok(r1.reasons.some((x) => x.includes('systemprompt.md') && x.includes('cap')))
  // C2–C4 单文件 3000 上限
  const r2 = checkCandidate(okTree({ 'guardrails.md': 'x'.repeat(3001) }))
  assert.equal(r2.ok, false)
  assert.ok(r2.reasons.some((x) => x.includes('guardrails.md')))
  // pattern 组件 20000 上限
  const r3 = checkCandidate(okTree({ 'scripts/big.js': 'x'.repeat(20001) }))
  assert.equal(r3.ok, false)
  assert.ok(r3.reasons.some((x) => x.includes('scripts/big.js')))
})

test('checkCandidate: non-object tree rejected (NEGATIVE)', () => {
  for (const bad of [null, undefined, 'tree', 42, ['a']]) {
    const r = checkCandidate(bad)
    assert.equal(r.ok, false)
    assert.ok(r.reasons.length > 0)
  }
})

/* ------------------------------ createSnapshot ------------------------------ */

test('createSnapshot + restore: rolls a library root back to its snapshot', async () => {
  await withTmpDir('rsi-guard-snap', async (root) => {
    await fs.mkdir(path.join(root, 'harnesses', 'a'), { recursive: true })
    await fs.writeFile(path.join(root, 'harnesses', 'a', 'EXPERIENCE.md'), 'v1', 'utf8')
    await fs.writeFile(path.join(root, 'INDEX.md'), 'index-v1', 'utf8')

    const snap = await createSnapshot({ root, label: 'accept-test' })
    assert.match(snap.id, /-accept-test$/)
    assert.equal(path.basename(snap.dir), snap.id)

    // 破坏现状
    await fs.writeFile(path.join(root, 'INDEX.md'), 'index-v2', 'utf8')
    await fs.rm(path.join(root, 'harnesses'), { recursive: true, force: true })

    await snap.restore()
    assert.equal(await fs.readFile(path.join(root, 'INDEX.md'), 'utf8'), 'index-v1')
    assert.equal(
      await fs.readFile(path.join(root, 'harnesses', 'a', 'EXPERIENCE.md'), 'utf8'),
      'v1',
    )
    // 快照自身（.snapshots）必须幸存
    const snaps = await fs.readdir(path.join(root, '.snapshots'))
    assert.ok(snaps.includes(snap.id), '.snapshots must survive restore')
  })
})

test('createSnapshot: restore validates dir existence (NEGATIVE)', async () => {
  await withTmpDir('rsi-guard-snap-miss', async (root) => {
    await fs.writeFile(path.join(root, 'INDEX.md'), 'x', 'utf8')
    const snap = await createSnapshot({ root, label: 'gone' })
    await fs.rm(snap.dir, { recursive: true, force: true })
    await assert.rejects(() => snap.restore(), /snapshot dir missing/)
  })
})

test('createSnapshot: restore validates manifest id (NEGATIVE)', async () => {
  await withTmpDir('rsi-guard-snap-id', async (root) => {
    await fs.writeFile(path.join(root, 'INDEX.md'), 'x', 'utf8')
    const snap = await createSnapshot({ root, label: 'tamper' })
    const m = JSON.parse(await fs.readFile(path.join(snap.dir, 'manifest.json'), 'utf8'))
    m.id = 'some-other-snapshot'
    await fs.writeFile(path.join(snap.dir, 'manifest.json'), JSON.stringify(m), 'utf8')
    await assert.rejects(() => snap.restore(), /manifest id mismatch/)
  })
})

test('createSnapshot: restore of a never-existing library does not eat .snapshots', async () => {
  await withTmpDir('rsi-guard-snap-fresh', async (base) => {
    const root = path.join(base, 'library') // 不存在
    const snap = await createSnapshot({ root, label: 'fresh' })
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(path.join(root, 'INDEX.md'), 'half-written', 'utf8')
    await snap.restore()
    // 回到"不存在/空"，且快照仍在
    assert.equal(await fs.readFile(path.join(root, 'INDEX.md'), 'utf8').catch(() => null), null)
    assert.ok((await fs.readdir(path.join(root, '.snapshots'))).includes(snap.id))
  })
})

/* ------------------------------ adoptWithRollback ------------------------------ */

test('adoptWithRollback: success keeps the applied state', async () => {
  await withTmpDir('rsi-guard-adopt-ok', async (root) => {
    await fs.writeFile(path.join(root, 'a.txt'), 'old', 'utf8')
    const snap = await createSnapshot({ root, label: 'ok' })
    const out = await adoptWithRollback({
      snapshot: snap,
      apply: async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'new', 'utf8')
        return { ok: true, dir: root }
      },
      verify: (r) => r && r.ok === true,
    })
    assert.equal(out.ok, true)
    assert.equal(out.rolledBack, false)
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'new')
  })
})

test('adoptWithRollback: apply failure auto-restores (NEGATIVE)', async () => {
  await withTmpDir('rsi-guard-adopt-throw', async (root) => {
    await fs.writeFile(path.join(root, 'a.txt'), 'old', 'utf8')
    const snap = await createSnapshot({ root, label: 'throw' })
    const out = await adoptWithRollback({
      snapshot: snap,
      apply: async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'half-written', 'utf8')
        throw new Error('disk full')
      },
    })
    assert.equal(out.ok, false)
    assert.equal(out.rolledBack, true)
    assert.match(out.error, /apply failed: disk full/)
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'old')
  })
})

test('adoptWithRollback: verify rejection auto-restores (NEGATIVE)', async () => {
  await withTmpDir('rsi-guard-adopt-verify', async (root) => {
    await fs.writeFile(path.join(root, 'a.txt'), 'old', 'utf8')
    const snap = await createSnapshot({ root, label: 'verify' })
    const out = await adoptWithRollback({
      snapshot: snap,
      apply: async () => {
        await fs.writeFile(path.join(root, 'a.txt'), 'new', 'utf8')
        return { ok: false, reason: 'library.add rejected' }
      },
      verify: (r) => (r && r.ok === true) || { ok: false, reason: (r && r.reason) || 'not ok' },
    })
    assert.equal(out.ok, false)
    assert.equal(out.rolledBack, true)
    assert.match(out.error, /verify rejected.*library\.add rejected/)
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'old')
  })
})

test('adoptWithRollback: broken restore reports rollbackError (NEGATIVE)', async () => {
  await withTmpDir('rsi-guard-adopt-rb', async (root) => {
    const snap = await createSnapshot({ root, label: 'broken' })
    await fs.rm(snap.dir, { recursive: true, force: true }) // 快照被删 → restore 必失败
    const out = await adoptWithRollback({
      snapshot: snap,
      apply: async () => {
        throw new Error('apply blew up')
      },
    })
    assert.equal(out.ok, false)
    assert.equal(out.rolledBack, false)
    assert.ok(out.rollbackError, 'rollbackError must be reported')
    assert.match(out.error, /apply failed/)
  })
})

/* ------------------------------ createBudget ------------------------------ */

test('createBudget: spend records and snapshot reports usage', () => {
  const b = createBudget({ budget: { modelCalls: 8, tokens: 300000, wallMs: 900000 } })
  b.spend({ calls: 2, tokens: 100 })
  b.spend({ calls: 1, elapsedMs: 5000 })
  const s = b.snapshot()
  assert.equal(s.used.modelCalls, 3)
  assert.equal(s.used.tokens, 100)
  assert.equal(s.used.elapsedMs, 5000)
  assert.equal(s.exceeded, false)
  assert.equal(b.exceeded, false)
  b.assertWithin() // 不抛
})

test('createBudget: over-limit spend throws BudgetExceededError with used/limits (NEGATIVE)', () => {
  const b = createBudget({ budget: { modelCalls: 2, tokens: 100, wallMs: 1000 } })
  b.spend({ calls: 2, tokens: 10 })
  assert.throws(
    () => b.spend({ calls: 1 }),
    (e) => {
      assert.ok(e instanceof BudgetExceededError)
      assert.match(e.message, /budget exceeded.*modelCalls 3 > 2/)
      assert.equal(e.used.modelCalls, 3)
      assert.equal(e.limits.modelCalls, 2)
      return true
    },
  )
  assert.equal(b.exceeded, true)
  assert.throws(() => b.assertWithin(), BudgetExceededError)
})

test('createBudget: token and wall limits enforced (NEGATIVE)', () => {
  const b1 = createBudget({ modelCalls: 8, tokens: 50, wallMs: 900000 })
  assert.throws(() => b1.spend({ tokens: 51 }), /tokens 51 > 50/)

  const b2 = createBudget({ budget: { modelCalls: 8, tokens: 300000, wallMs: 1000 } })
  assert.throws(() => b2.spend({ elapsedMs: 2000 }), /wallMs 2000 > 1000/)
})

test('createBudget: invalid limits throw with field name (NEGATIVE)', () => {
  for (const bad of [-1, '8', NaN, Infinity]) {
    assert.throws(
      () => createBudget({ budget: { modelCalls: bad } }),
      (e) => {
        assert.match(e.message, /budget\.modelCalls/)
        return true
      },
      `must reject modelCalls=${bad}`,
    )
  }
})

test('guard module version is exported', () => {
  assert.equal(typeof GUARD_VERSION, 'string')
})
