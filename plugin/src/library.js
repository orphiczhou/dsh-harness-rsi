// plugin/src/library.js — DSH 版经验库（写入/检索/INDEX 重算）。
//
// 依据 docs/30-interface.md §2：目录 D7 形式 + EXPERIENCE.md 结构 + add 守卫。
//
// 采纳语义（2026-10-22 修正；审计 CONTRADICTED #34/#39）：**入库 = 采纳**。
// `library.add` 是唯一写库路径，只允许由 `rsi_accept`（人工闸门）调用；
// `rsi_improve` 只把候选经验写到 `runs/<runId>/experience.md`，不写本库。
// 因此 EXPERIENCE.md 显式记录采纳元数据（adopted/adopted_by/adopted_at/label/run），
// 而不是把候选标签（label）误当采纳状态。旧格式仍可读（legacy_adopted_label）。
//
// 移植自 Harness² 论文 `core/library.py` (Apache-2.0, Google 2026)。
// 接口对齐 docs/30-interface.md §2。所有 IO 走 node:fs/promises；不发起模型调用。

import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { filterGraderVerdicts } from './surface.js'

/**
 * 经验库对外 API。
 * @typedef {{
 *   root: string,
 *   surface: object,
 *   entries(): Promise<string[]>,
 *   entryDir(taskId: string): string,
 *   loadEntry(taskId: string): Promise<{ tree: Record<string,string>, experience: object|null }>,
 *   add(input: { taskId: string, harness: Record<string,string>, why?: string,
 *                label?: string, runId?: string, experience?: object,
 *                adoption?: { by?: string, at?: string, label?: string, runId?: string, snapshotId?: string|null } }): Promise<{ ok: boolean, reason?: string, dir?: string, path?: string, adoption?: object }>,
 *   rebuildIndex(): Promise<string>,
 *   forget(taskIds: string | string[]): Promise<{ removed: string[] }>,
 *   search(cue: string, opts?: { limit?: number }): Promise<Array<{ taskId: string, cue: string, lesson: string, evidence: string, score: number }>>,
 * }} Library
 */

/**
 * Slugify taskId：`/` → `__`，确保单一目录名。
 * @param {string} taskId
 */
export function slug(taskId) {
  return String(taskId == null ? '' : taskId).replace(/\//g, '__')
}

/**
 * `add()` 前经验是否健全：cue/lesson/evidence 三段都为非空字符串。
 * @param {object|null|undefined} experience
 */
export function hasExperience(experience) {
  if (!experience || typeof experience !== 'object') return false
  for (const k of ['cue', 'lesson', 'evidence']) {
    const v = experience[k]
    if (typeof v !== 'string' || v.trim() === '') return false
  }
  return true
}

/**
 * 构造 Library（不读盘、不创建目录）。
 * @param {{ root: string, surface?: object }} opts
 * @returns {Library}
 */
export function createLibrary(opts) {
  if (!opts || typeof opts.root !== 'string' || opts.root === '') {
    throw new Error('createLibrary: opts.root (string) is required')
  }
  const root = path.resolve(opts.root)
  const surface = opts.surface || null

  /** Library.handleDir - 任务条目目录：`root/harnesses/<slug>/` */
  function entryDir(taskId) {
    return path.join(root, 'harnesses', slug(taskId))
  }

  async function ensureDir(p) {
    await fsp.mkdir(p, { recursive: true })
  }

  async function entries() {
    const base = path.join(root, 'harnesses')
    try {
      const list = await fsp.readdir(base, { withFileTypes: true })
      return list.filter((d) => d.isDirectory()).map((d) => d.name).sort()
    } catch (e) {
      if (e && e.code === 'ENOENT') return []
      throw e
    }
  }

  /**
   * 读条目的 harness 树 + parsed experience。
   * @param {string} taskId
   */
  async function loadEntry(taskId) {
    const d = entryDir(taskId)
    const harnessDir = path.join(d, 'harness')
    const tree = {}
    try {
      const files = await walk(harnessDir)
      for (const f of files) {
        if (!f.isFile) continue
        if (f.path.includes('__pycache__')) continue
        const rel = path.relative(harnessDir, f.path).replace(/\\/g, '/')
        tree[rel] = await fsp.readFile(f.path, 'utf8')
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') throw e
    }
    const expPath = path.join(d, 'EXPERIENCE.md')
    let experience = null
    try {
      const text = await fsp.readFile(expPath, 'utf8')
      experience = parseExperience(text)
    } catch (e) {
      if (e && e.code !== 'ENOENT') throw e
    }
    return { tree, experience }
  }

  /**
   * 写入一条 harness 树 + EXPERIENCE.md。
   * 只允许由 `rsi_accept`（人工采纳唯一入口）调用；`input.adoption` 记录采纳来源，
   * 缺省时按 `by: 'rsi_accept'` + 当前时间为准（add 本身即采纳动作，adopted 恒为 true）。
   * @param {{ taskId: string, harness: Record<string,string>, why?: string, label?: string, runId?: string,
   *           experience?: object, adoption?: { by?: string, at?: string, label?: string, runId?: string, snapshotId?: string|null } }} input
   */
  async function add(input) {
    const out = { ok: false }
    if (!input || typeof input !== 'object') {
      out.reason = 'add: input is required'
      return out
    }
    const taskId = String(input.taskId == null ? '' : input.taskId).trim()
    if (!taskId) {
      out.reason = 'add: taskId is required'
      return out
    }
    if (!input.harness || typeof input.harness !== 'object') {
      out.reason = 'add: harness (object) is required'
      return out
    }

    // 守卫 1：experience 健全
    if (!hasExperience(input.experience)) {
      out.reason = 'add: experience missing or empty cue/lesson/evidence'
      return out
    }

    // 守卫 2：grader 过滤
    const { tree: cleaned, removed } = filterGraderVerdicts(input.harness)
    if (removed && removed.length > 0) {
      out.reason = `add: rejected — grader verdict keywords in: ${removed.join(', ')}`
      return out
    }
    // 体验字段本身也过滤一次（拿掉误粘进 cue/lesson 的评分词）
    const expStr = JSON.stringify(input.experience || {})
    for (const kw of ['grader', 'rubric', 'reference_answer', '评分', '判分', '打分', '得分', '正确率']) {
      if (expStr.toLowerCase().includes(String(kw).toLowerCase())) {
        out.reason = `add: rejected — experience contains grader keyword '${kw}'`
        return out
      }
    }

    const dir = entryDir(taskId)
    const harnessDir = path.join(dir, 'harness')

    // 写 harness：清掉旧的再写
    await fsp.rm(harnessDir, { recursive: true, force: true })
    await ensureDir(harnessDir)

    const sortedKeys = Object.keys(cleaned).sort()
    for (const rel of sortedKeys) {
      let n
      try {
        n = normalizeRelPath(rel)
      } catch (e) {
        out.reason = `add: bad rel ${rel}: ${e.message}`
        return out
      }
      const dest = path.join(harnessDir, n.replace(/\//g, path.sep))
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      await fsp.writeFile(dest, cleaned[rel], 'utf8')
    }

    // 写 EXPERIENCE.md（显式采纳元数据：入库 = 采纳）
    const adoption = normalizeAdoption(input.adoption, { label: input.label, runId: input.runId })
    const expText = renderExperience({
      taskId,
      adoption,
      why: input.why || '',
      experience: input.experience,
    })
    await fsp.writeFile(path.join(dir, 'EXPERIENCE.md'), expText, 'utf8')

    // 重建 INDEX.md（幂等，由磁盘重算）
    const indexText = await rebuildIndex()
    out.ok = true
    out.dir = dir
    out.path = path.join(dir, 'EXPERIENCE.md')
    out.index = indexText
    out.adoption = adoption
    return out
  }

  /**
   * 重新生成 INDEX.md（由磁盘重算，幂等）。
   * @returns {Promise<string>}
   */
  async function rebuildIndex() {
    await ensureDir(root)
    const names = await entries()
    const rows = [
      '# Harness² Experience Library',
      '',
      '_Auto-generated by `library.rebuildIndex()`. Do not edit by hand._',
      '',
    ]
    if (names.length === 0) {
      rows.push('_(empty — this is the first task in this domain)_')
      rows.push('')
    } else {
      for (const name of names) {
        const exp = await readCueField(entryDir(name), 'EXPERIENCE.md', 'cue')
        rows.push(`## \`harnesses/${name}/\``)
        rows.push(`- harness: \`harnesses/${name}/harness/\``)
        rows.push(`- why:     \`harnesses/${name}/EXPERIENCE.md\``)
        if (exp) rows.push(`- cue:     ${exp}`)
        rows.push('')
      }
    }
    const text = rows.join('\n')
    await fsp.writeFile(path.join(root, 'INDEX.md'), text, 'utf8')
    return text
  }

  /**
   * 删除条目并重建 INDEX。
   * @param {string|string[]} taskIds
   */
  async function forget(taskIds) {
    const ids = Array.isArray(taskIds) ? taskIds : [taskIds]
    const removed = []
    for (const tid of ids) {
      const d = entryDir(tid)
      // 用 stat 判存在；不存在直接跳过，不入 `removed` 列表。
      const exists = await fsp
        .stat(d)
        .then(() => true)
        .catch(() => false)
      if (!exists) continue
      await fsp.rm(d, { recursive: true, force: true })
      removed.push(slug(tid))
    }
    if (removed.length > 0) {
      await rebuildIndex()
    }
    return { removed }
  }

  /**
   * 关键词搜索（cue/lesson/evidence 三段小写子串计数）。
   * @param {string} cue
   * @param {{ limit?: number }} [opts]
   */
  async function search(cue, opts = {}) {
    const limit = (opts && Number.isFinite(opts.limit)) ? opts.limit : 5
    const needle = String(cue == null ? '' : cue).toLowerCase()
    const names = await entries()
    const hits = []
    for (const name of names) {
      const expPath = path.join(entryDir(name), 'EXPERIENCE.md')
      const exp = await readExperienceIfExists(expPath)
      if (!exp) continue
      let score = 0
      for (const f of ['cue', 'lesson', 'evidence']) {
        const v = (exp[f] || '').toLowerCase()
        if (needle && v.includes(needle)) score += 1
      }
      if (score > 0) {
        hits.push({
          taskId: name,
          cue: exp.cue || '',
          lesson: exp.lesson || '',
          evidence: exp.evidence || '',
          score,
        })
      }
    }
    hits.sort((a, b) => b.score - a.score)
    return hits.slice(0, limit)
  }

  /**
   * 选择"最近采纳"的条目（R13/P1-1）。
   *
   * 背景：`entries()` 是**字典序**（D 盘上 `ledger-1 < rt01` 只是巧合），real 模式曾用
   * `ids[ids.length-1]` 当默认 base → 与任务无关且换名就漂移（loop A/B round-9 T2 D2/D3）。
   * 本方法只看**采纳时间**：新格式取 `EXPERIENCE.md` 的 `- adopted_at:`（rsi_accept 写入）；
   * 旧格式（无 adopted_at）回退 `EXPERIENCE.md` 的文件 mtime（采纳时写入），并显式标注 basis。
   * 排序：adoptedAt 降序；缺时间者排最后；同时间按 id 升序（确定性，不依赖 readdir 顺序）。
   *
   * @returns {Promise<{
   *   id: string|null,
   *   basis: 'adopted_at'|'mtime-fallback'|'empty'|null,
   *   adoptedAt: string|null,
   *   adoptedBy: string|null,
   *   considered: Array<{id:string, adoptedAt:string|null, basis:string, adoptedBy:string|null}>,
   * }>}
   */
  async function latestAdopted() {
    const names = await entries()
    if (names.length === 0) {
      return { id: null, basis: 'empty', adoptedAt: null, adoptedBy: null, considered: [] }
    }
    const rows = []
    for (const name of names) {
      const expPath = path.join(entryDir(name), 'EXPERIENCE.md')
      let exp = null
      try {
        exp = parseExperience(await fsp.readFile(expPath, 'utf8'))
      } catch (e) {
        if (e && e.code !== 'ENOENT') throw e
      }
      let adoptedAt = null
      let adoptedBy = null
      let basis = 'unknown'
      if (exp && exp.adopted === true && typeof exp.adoptedAt === 'string' && exp.adoptedAt.trim()
        && !Number.isNaN(Date.parse(exp.adoptedAt))) {
        adoptedAt = new Date(exp.adoptedAt).toISOString()
        adoptedBy = exp.adoptedBy || null
        basis = 'adopted_at'
      } else {
        // 旧格式/无 adopted_at：用 EXPERIENCE.md 的 mtime（rsi_accept 采纳时写入）作代理；
        // 缺失时再退条目目录 mtime。basis 写明是回退，不冒充 adopted_at。
        for (const p of [expPath, entryDir(name)]) {
          try {
            const st = await fsp.stat(p)
            adoptedAt = st.mtime.toISOString()
            basis = 'mtime-fallback'
            break
          } catch { /* try next */ }
        }
      }
      rows.push({ id: name, adoptedAt, basis, adoptedBy })
    }
    rows.sort((a, b) => {
      if (a.adoptedAt && b.adoptedAt && a.adoptedAt !== b.adoptedAt) return a.adoptedAt < b.adoptedAt ? 1 : -1
      if (a.adoptedAt && !b.adoptedAt) return -1
      if (!a.adoptedAt && b.adoptedAt) return 1
      return a.id.localeCompare(b.id)
    })
    const best = rows[0]
    return {
      id: best.id,
      basis: best.basis,
      adoptedAt: best.adoptedAt,
      adoptedBy: best.adoptedBy,
      considered: rows,
    }
  }

  /** @type {Library} */
  return {
    root,
    surface,
    entries,
    entryDir,
    loadEntry,
    add,
    rebuildIndex,
    forget,
    search,
    latestAdopted,
  }
}

/* ------------------------------ helpers ------------------------------ */

function normalizeRelPath(rel) {
  // 与 surface.js 的语义一致（删除前缀 `./`）。
  let r = String(rel).trim()
  if (!r) throw new Error('empty path')
  r = r.replace(/\\/g, '/')
  if (r.startsWith('/')) throw new Error('absolute path')
  const parts = r.split('/')
  if (parts.includes('..')) throw new Error('path escapes the harness')
  while (r.startsWith('./')) r = r.slice(2)
  while (r.endsWith('/')) r = r.slice(0, -1)
  return r
}

/**
 * 异步遍历目录，`__pycache__` 跳过。
 * @param {string} dir
 */
async function walk(dir) {
  /** @type {Array<{ path: string, isFile: boolean }>} */
  const out = []
  async function recur(d) {
    let list
    try {
      list = await fsp.readdir(d, { withFileTypes: true })
    } catch (e) {
      if (e && e.code === 'ENOENT') return
      throw e
    }
    for (const ent of list) {
      const p = path.join(d, ent.name)
      if (ent.isDirectory()) {
        if (p.includes('__pycache__')) continue
        await recur(p)
      } else if (ent.isFile()) {
        out.push({ path: p, isFile: true })
      }
    }
  }
  await recur(dir)
  return out
}

/**
 * 归一化采纳元数据。add() 本身即采纳动作，所以 by 缺省为 `rsi_accept`、at 缺省为当前时间；
 * snapshotId 仅随返回值/审计用（EXPERIENCE.md 按 docs/30-interface.md §2 渲染固定字段）。
 * @param {{ by?: string, at?: string, label?: string, runId?: string, snapshotId?: string|null }|undefined} raw
 * @param {{ label?: string, runId?: string }} fallback
 */
function normalizeAdoption(raw, fallback = {}) {
  const a = (raw && typeof raw === 'object') ? raw : {}
  const by = a.by != null && String(a.by).trim() !== '' ? String(a.by).trim() : 'rsi_accept'
  const at = a.at != null && String(a.at).trim() !== '' ? String(a.at).trim() : new Date().toISOString()
  const label = a.label != null ? String(a.label) : String(fallback.label || '')
  const runId = a.runId != null ? String(a.runId) : String(fallback.runId || '')
  const snapshotId = a.snapshotId == null ? null : String(a.snapshotId)
  return { by, at, label, runId, snapshotId }
}

/**
 * 渲染 EXPERIENCE.md 文本（采纳语义修正后的格式）。
 *
 * ```
 * # <taskId>
 *
 * - adopted: true
 * - adopted_by: rsi_accept
 * - adopted_at: <ISO>
 * - label: <label>
 * - run: <runId>
 * - cue: ...
 * - lesson: ...
 * - evidence: ...
 * - confidence: medium
 * ```
 * @param {{ taskId: string, adoption: { by: string, at: string, label: string, runId: string }, why: string, experience: object }} input
 */
function renderExperience(input) {
  const lines = []
  lines.push(`# ${input.taskId}`)
  lines.push('')
  // 入库 = 采纳：adopted 恒为布尔 true（不存在 adopted=false 的歧义态）
  lines.push('- adopted: true')
  lines.push(`- adopted_by: ${input.adoption.by}`)
  lines.push(`- adopted_at: ${input.adoption.at}`)
  lines.push(`- label: ${input.adoption.label || 'unknown'}`)
  lines.push(`- run: ${input.adoption.runId}`)
  lines.push(`- cue: ${input.experience.cue}`)
  lines.push(`- lesson: ${input.experience.lesson}`)
  lines.push(`- evidence: ${input.experience.evidence}`)
  const conf = (input.experience.confidence || 'medium').toString().toLowerCase()
  lines.push(`- confidence: ${['high', 'medium', 'low'].includes(conf) ? conf : 'medium'}`)
  lines.push('')
  lines.push('## Why this was chosen')
  lines.push((input.why || '').trim() || '_no narrative provided_')
  lines.push('')
  return lines.join('\n')
}

/**
 * 解析 EXPERIENCE.md 的关键字段（新旧格式兼容）。
 *
 * 新格式（入库 = 采纳，rsi_accept 写入）：
 *   - adopted: true / - adopted_by: rsi_accept / - adopted_at: <ISO> / - label: <label> / - run: <runId>
 *   → { adopted: true, adoptedBy: 'rsi_accept', adoptedAt: '<ISO>', label, run, legacy_format: false }
 *
 * 旧格式（improve 写库时代，候选标签冒充采纳）：
 *   - adopted: `<label>` (run `<runId>`)
 *   → { adopted: null, legacy_adopted_label: '<label>', run: '<runId>', legacy_format: true }
 *   旧标签**不得**被当成布尔采纳。
 *
 * `- adopted: false` 解析为布尔 false（不视为采纳），与 `adopted: null`（未知/旧格式）区分。
 * @param {string} text
 */
function parseExperience(text) {
  const out = {
    cue: '',
    lesson: '',
    evidence: '',
    confidence: 'medium',
    adopted: null,
    adoptedBy: '',
    adoptedAt: '',
    label: '',
    run: '',
    legacy_format: false,
  }
  const lines = String(text || '').split(/\r?\n/)
  let inNarrative = false
  for (const ln of lines) {
    if (ln.startsWith('# ') || ln === '') {
      inNarrative = false
      continue
    }
    if (inNarrative) continue
    const m = ln.match(/^- \*{0,2}([a-zA-Z_]+)\*{0,2}:\s*(.*)$/)
    if (m) {
      const k = m[1].toLowerCase()
      const v = m[2].trim()
      if (k === 'cue') out.cue = v
      else if (k === 'lesson') out.lesson = v
      else if (k === 'evidence') out.evidence = v
      else if (k === 'confidence') out.confidence = v || 'medium'
      else if (k === 'adopted') parseAdoptedValue(v, out)
      else if (k === 'adopted_by') out.adoptedBy = v
      else if (k === 'adopted_at') out.adoptedAt = v
      else if (k === 'label') out.label = v
      else if (k === 'run') out.run = v
    }
    if (ln.startsWith('## ')) inNarrative = true
  }
  return out
}

/**
 * 解析 `- adopted:` 行：新格式布尔 / 旧格式 `<label>` (run `<id>`)。
 * @param {string} v
 * @param {object} out
 */
function parseAdoptedValue(v, out) {
  if (v === 'true' || v === 'false') {
    out.adopted = v === 'true'
    return
  }
  // 旧格式：反引号标签 + 可选 (run `id`)
  out.adopted = null
  out.legacy_format = true
  out.legacy_adopted_label = ''
  const labelMatch = v.match(/`([^`]*)`/)
  if (labelMatch) {
    out.legacy_adopted_label = labelMatch[1]
  } else if (v) {
    out.legacy_adopted_label = v
  }
  const runMatch = v.match(/\(run\s+`([^`]*)`\)/)
  if (runMatch) out.run = runMatch[1]
}

/**
 * 读 EXPERIENCE.md 并 parse（缺失返回 null）。
 * @param {string} p
 */
async function readExperienceIfExists(p) {
  try {
    const t = await fsp.readFile(p, 'utf8')
    return parseExperience(t)
  } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw e
  }
}

/**
 * 读单字段值（cue/lesson/evidence）。
 * @param {string} dir
 * @param {string} fname
 * @param {string} field
 */
async function readCueField(dir, fname, field) {
  const p = path.join(dir, fname)
  const exp = await readExperienceIfExists(p)
  return exp ? exp[field] || '' : ''
}
