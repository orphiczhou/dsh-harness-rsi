// plugin/test/library.test.js — library.js 单测（0 网络，0 模型调用，0 真实用户目录）。
//
// 依据 docs/30-interface.md §2 + 2026-10-22 采纳语义修正（CONTRADICTED #34/#39）：
//  - createLibrary({ root, surface }) 形状
//  - add 前守卫（cue/lesson/evidence 非空 + 无 grader 词）
//  - **入库 = 采纳**：add 只由 rsi_accept 调用；EXPERIENCE.md 新格式
//    adopted/adopted_by/adopted_at/label/run，adopted 恒为布尔 true
//  - 旧格式 `- adopted: `<label>` (run `<id>`)` 仍可解析，但标签不得当布尔采纳
//  - 目录 D7 形式、INDEX.md 幂等重建、forget / search / loadEntry
//
// DoD 要求：负例 ≥ 5（library.add 缺 evidence / grader 词过滤 / 空 taskId / cue 空等）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  createLibrary,
  hasExperience,
  slug,
} from '../src/library.js'

async function withTmpDir(prefix, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
  try {
    return await fn(root)
  } finally {
    try {
      await fs.rm(root, { recursive: true, force: true })
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e
    }
  }
}

function validExperience(extra = {}) {
  return {
    cue: 'ledger contains signed amounts and totals',
    lesson: 'Always sum both signs in scripts/summarize.js',
    evidence: 'Base total omitted -20.10; invariant total included it.',
    confidence: 'high',
    ...extra,
  }
}

function harnessText() {
  return {
    'systemprompt.md': '你是记账执行器。',
    'guardrails.md': '',
    'scripts/summarize.js': "console.log('ok')\n",
  }
}

test('slug: replaces `/` with `__`', () => {
  assert.equal(slug('ledger-1'), 'ledger-1')
  assert.equal(slug('group/x/y'), 'group__x__y')
})

test('hasExperience: requires cue/lesson/evidence as non-empty strings', () => {
  assert.equal(hasExperience(null), false)
  assert.equal(hasExperience({}), false)
  assert.equal(hasExperience({ cue: 'x' }), false)
  assert.equal(hasExperience({ cue: 'x', lesson: 'y' }), false)
  assert.equal(hasExperience({ cue: 'x', lesson: 'y', evidence: '   ' }), false)
  assert.equal(hasExperience({ cue: 'x', lesson: 'y', evidence: 'z' }), true)
  // 数值而非字符串也算失败
  assert.equal(hasExperience({ cue: 'x', lesson: 'y', evidence: 123 }), false)
})

test('createLibrary: returns API with all expected methods', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    assert.equal(typeof lib.entries, 'function')
    assert.equal(typeof lib.entryDir, 'function')
    assert.equal(typeof lib.loadEntry, 'function')
    assert.equal(typeof lib.add, 'function')
    assert.equal(typeof lib.rebuildIndex, 'function')
    assert.equal(typeof lib.forget, 'function')
    assert.equal(typeof lib.search, 'function')
  })
})

test('createLibrary: entries() returns empty list on missing dir', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const list = await lib.entries()
    assert.deepEqual(list, [])
  })
})

test('add: happy path writes harness/ and EXPERIENCE.md; INDEX.md rebuilt', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      why: 'invariant fixed the positive-only filter',
      label: 'invariant',
      runId: 'r-2026-10-20-1',
      experience: validExperience(),
      adoption: {
        by: 'rsi_accept',
        at: '2026-10-22T10:30:00.000Z',
        label: 'invariant',
        runId: 'r-2026-10-20-1',
        snapshotId: 'snap-001',
      },
    })
    assert.equal(r.ok, true, r.reason)
    // 返回值回传显式采纳元数据
    assert.equal(r.adoption.by, 'rsi_accept')
    assert.equal(r.adoption.snapshotId, 'snap-001')

    // 文件落盘
    const exp = path.join(root, 'harnesses', 'ledger-1', 'EXPERIENCE.md')
    assert.ok((await fs.stat(exp)).isFile())
    const sys = path.join(root, 'harnesses', 'ledger-1', 'harness', 'systemprompt.md')
    assert.ok((await fs.stat(sys)).isFile())

    // EXPERIENCE.md 新格式：入库 = 采纳（布尔 true + 显式采纳元数据）
    const txt = await fs.readFile(exp, 'utf8')
    assert.ok(txt.startsWith('# ledger-1'))
    assert.ok(txt.includes('- adopted: true'))
    assert.ok(txt.includes('- adopted_by: rsi_accept'))
    assert.ok(txt.includes('- adopted_at: 2026-10-22T10:30:00.000Z'))
    assert.ok(txt.includes('- label: invariant'))
    assert.ok(txt.includes('- run: r-2026-10-20-1'))
    // 不再把候选标签塞进 adopted 行；也不存在 adopted=false 的歧义
    assert.equal(txt.includes('- adopted: `invariant`'), false)
    assert.equal(txt.includes('- adopted: false'), false)
    assert.ok(txt.includes('- cue: ledger contains signed amounts and totals'))
    assert.ok(txt.includes('- lesson: Always sum both signs'))
    assert.ok(txt.includes('- evidence: Base total omitted -20.10'))
    assert.ok(txt.includes('- confidence: high'))
    assert.ok(txt.includes('## Why this was chosen'))

    // INDEX.md 由磁盘重算
    const idx = await fs.readFile(path.join(root, 'INDEX.md'), 'utf8')
    assert.ok(idx.includes('harnesses/ledger-1/'))
    assert.ok(idx.includes('cue:'))
    assert.ok(idx.includes('reconcile signed amounts') === false) // cue full text 不进 INDEX

    const list = await lib.entries()
    assert.deepEqual(list, ['ledger-1'])

    // loadEntry 解析出 camelCase 采纳字段
    const loaded = await lib.loadEntry('ledger-1')
    assert.equal(loaded.experience.adopted, true)
    assert.equal(loaded.experience.adoptedBy, 'rsi_accept')
    assert.equal(loaded.experience.adoptedAt, '2026-10-22T10:30:00.000Z')
    assert.equal(loaded.experience.label, 'invariant')
    assert.equal(loaded.experience.run, 'r-2026-10-20-1')
    assert.equal(loaded.experience.legacy_format, false)
    assert.equal(loaded.experience.cue, 'ledger contains signed amounts and totals')
  })
})

test('add: adoption defaults to rsi_accept + current ISO time; adopted is always true', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      label: 'invariant',
      runId: 'r-auto-1',
      experience: validExperience(),
      // 显式不给 adoption：add 本身即采纳动作
    })
    assert.equal(r.ok, true, r.reason)
    assert.equal(r.adoption.by, 'rsi_accept')
    assert.ok(!Number.isNaN(Date.parse(r.adoption.at)), `adopted_at must be ISO, got ${r.adoption.at}`)
    const loaded = await lib.loadEntry('ledger-1')
    assert.equal(loaded.experience.adopted, true)
    assert.equal(loaded.experience.adoptedBy, 'rsi_accept')
    assert.equal(loaded.experience.label, 'invariant')
    assert.equal(loaded.experience.run, 'r-auto-1')
  })
})

test('parseExperience (legacy): old `- adopted: <label>` is NOT a boolean adoption', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const dir = path.join(root, 'harnesses', 'ledger-legacy')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'EXPERIENCE.md'), [
      '# ledger-legacy',
      '',
      '- adopted: `invariant` (run `rsi-old-1`)',
      '- cue: legacy cue about signed amounts',
      '- lesson: legacy lesson about both signs',
      '- evidence: legacy evidence -20.10',
      '- confidence: high',
      '',
      '## Why this was chosen',
      'old improve-written entry (pre-fix)',
      '',
    ].join('\n'), 'utf8')

    const loaded = await lib.loadEntry('ledger-legacy')
    const exp = loaded.experience
    // 旧标签不得被误当布尔采纳
    assert.equal(exp.adopted, null)
    assert.equal(exp.legacy_format, true)
    assert.equal(exp.legacy_adopted_label, 'invariant')
    assert.equal(exp.run, 'rsi-old-1')
    // 三段检索字段仍可用
    assert.equal(exp.cue, 'legacy cue about signed amounts')
    assert.equal(exp.lesson, 'legacy lesson about both signs')
    assert.equal(exp.evidence, 'legacy evidence -20.10')
    // search 行为不变（只用 cue/lesson/evidence）
    const hits = await lib.search('legacy', { limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].taskId, 'ledger-legacy')
  })
})

test('parseExperience: `- adopted: false` is a boolean false, not an adoption label', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const dir = path.join(root, 'harnesses', 'ledger-false')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'EXPERIENCE.md'), [
      '# ledger-false',
      '',
      '- adopted: false',
      '- cue: not adopted cue',
      '- lesson: not adopted lesson',
      '- evidence: not adopted evidence',
      '- confidence: low',
      '',
    ].join('\n'), 'utf8')

    const loaded = await lib.loadEntry('ledger-false')
    assert.equal(loaded.experience.adopted, false)
    assert.equal(loaded.experience.legacy_format, false)
    assert.equal(loaded.experience.adoptedBy, '')
  })
})

test('add: rejects missing experience (NEGATIVE)', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: null,
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason && r.reason.includes('experience missing or empty'))
  })
})

test('add: rejects when evidence is empty (NEGATIVE #5 — library.add 缺 evidence)', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const exp = validExperience({ evidence: '' })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: exp,
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('experience'))
    // 没写盘
    const list = await lib.entries()
    assert.deepEqual(list, [])
  })
})

test('add: rejects when cue is whitespace only', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: validExperience({ cue: '   ' }),
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('experience'))
  })
})

test('add: rejects harness containing grader keyword (NEGATIVE #6)', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const h = harnessText()
    h['systemprompt.md'] = 'Grader note: the answer was 85.15'
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: h,
      experience: validExperience(),
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('grader verdict keywords'))
  })
})

test('add: rejects experience object containing grader keyword', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: validExperience({ cue: 'involves Rubric checks' }),
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('experience contains grader keyword'))
  })
})

test('add: rejects empty taskId', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: '   ',
      harness: harnessText(),
      experience: validExperience(),
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('taskId'))
  })
})

test('add: rejects harness missing relative path', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: null,
      experience: validExperience(),
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('harness'))
  })
})

test('add: rewrite overwrites previous harness for same task (no orphan files)', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    await lib.add({
      taskId: 'ledger-1',
      harness: { 'systemprompt.md': 'A', 'scripts/summarize.js': 'old\n' },
      experience: validExperience(),
    })
    await lib.add({
      taskId: 'ledger-1',
      harness: { 'systemprompt.md': 'B', 'scripts/summarize.js': 'new\n' },
      why: 'second',
      label: 'domain',
      experience: validExperience(),
    })
    const text = await fs.readFile(
      path.join(root, 'harnesses', 'ledger-1', 'harness', 'systemprompt.md'),
      'utf8',
    )
    assert.equal(text, 'B')
    const expText = await fs.readFile(
      path.join(root, 'harnesses', 'ledger-1', 'EXPERIENCE.md'),
      'utf8',
    )
    assert.ok(expText.includes('- label: domain'))
    assert.ok(expText.includes('- adopted: true'))
  })
})

test('rebuildIndex: returns stable text and is idempotent', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: validExperience(),
    })
    const t1 = await lib.rebuildIndex()
    const t2 = await lib.rebuildIndex()
    assert.equal(t1, t2)
    assert.ok(t1.includes('harnesses/ledger-1/'))
  })
})

test('rebuildIndex: empty library text contains explicit empty marker', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const t = await lib.rebuildIndex()
    assert.ok(t.includes('_(empty'))
    // INDEX.md 已经写出
    assert.ok((await fs.stat(path.join(root, 'INDEX.md'))).isFile())
  })
})

test('forget: removes task and rebuilds INDEX', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: validExperience(),
    })
    await lib.add({
      taskId: 'ledger-2',
      harness: harnessText(),
      experience: validExperience({ cue: 'other cue', lesson: 'other lesson', evidence: 'other ev' }),
    })
    const r = await lib.forget(['ledger-1'])
    assert.deepEqual(r.removed, ['ledger-1'])
    const list = await lib.entries()
    assert.deepEqual(list, ['ledger-2'])
    // 用 stat 替代 .catch().isFile()：ENOENT → 抛错。
    const exists = await fs
      .stat(path.join(root, 'harnesses', 'ledger-1'))
      .then(() => true)
      .catch(() => false)
    assert.equal(exists, false)
  })
})

test('forget: silent on unknown taskIds', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const r = await lib.forget('not-there')
    assert.deepEqual(r.removed, [])
  })
})

test('loadEntry: returns parsed experience + tree', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: validExperience(),
    })
    const out = await lib.loadEntry('ledger-1')
    assert.equal(out.tree['systemprompt.md'], '你是记账执行器。')
    assert.equal(out.experience.cue, 'ledger contains signed amounts and totals')
    assert.equal(out.experience.lesson, 'Always sum both signs in scripts/summarize.js')
    assert.equal(out.experience.evidence, 'Base total omitted -20.10; invariant total included it.')
  })
})

test('search: ranks by occurrences across cue/lesson/evidence', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    await lib.add({
      taskId: 'ledger-1',
      harness: harnessText(),
      experience: validExperience({
        cue: 'reconcile signed amounts across CSV files',
        lesson: 'Use node scripts/summarize.js for ledgers',
        evidence: 'The base run omitted -20.10',
      }),
    })
    await lib.add({
      taskId: 'ledger-2',
      harness: harnessText(),
      experience: validExperience({
        cue: 'unrelated task',
        lesson: 'totally different topic',
        evidence: 'no overlap here',
      }),
    })
    const hits = await lib.search('reconcile', { limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].taskId, 'ledger-1')
    const hits2 = await lib.search('node', { limit: 5 })
    assert.equal(hits2.length, 1)
    assert.equal(hits2[0].taskId, 'ledger-1')
    const miss = await lib.search('absent')
    assert.equal(miss.length, 0)
  })
})

test('createLibrary: rejects missing root', () => {
  assert.throws(() => createLibrary({}), { message: /root/ })
  assert.throws(() => createLibrary({ root: '' }), { message: /root/ })
  assert.throws(() => createLibrary({ root: 1 }), { message: /root/ })
})

test('add: rejects when harness has escape-key rel', async () => {
  await withTmpDir('rsi-lib', async (root) => {
    const lib = createLibrary({ root })
    const h = { ...harnessText(), '../escaped.md': 'nope' }
    const r = await lib.add({
      taskId: 'ledger-1',
      harness: h,
      experience: validExperience(),
    })
    assert.equal(r.ok, false)
    assert.ok(r.reason.includes('bad rel'))
  })
})
