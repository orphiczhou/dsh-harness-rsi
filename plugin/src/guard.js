// plugin/src/guard.js — 安全闸门（docs/30-interface.md §7，D8 红线）。
//
// 职责（全部 fail-closed，返回结构化结果，不静默放行）：
//   1) checkCandidate(tree, surface)      —— 8 组件白名单 + grader 评分词过滤 + 大小上限
//   2) createSnapshot({root, label})      —— 采纳前快照到 <root>/.snapshots/<ts>-<label>/
//   3) adoptWithRollback({snapshot,apply,verify}) —— 失败自动 restore，绝不留半成品
//
// 注意：restore() 必须先校验快照 id 与目录存在（防误恢复/被删快照），
//       且**不得**删除 <root>/.snapshots（快照自身住在里面）。

import { promises as fsp } from 'node:fs'
import path from 'node:path'

import {
  ALWAYS_ON_MAX_TOTAL,
  COMPONENTS,
  filterGraderVerdicts,
  isAllowed,
  normalizeRel,
  validateTree,
} from './surface.js'

export const GUARD_VERSION = '1.1'

/** 单文件字符上限（pattern 组件 C5–C8 也受此限）。 */
export const MAX_FILE_CHARS = 20000
/** 整棵树字符上限。 */
export const MAX_TREE_CHARS = 60000

/** always-on 组件的单文件上限（取 surface 组件表；缺省 3000）。 */
const ALWAYS_ON_CAPS = (() => {
  const caps = {}
  for (const c of COMPONENTS) {
    if (c.kind === 'always-on') caps[c.path] = Number.isFinite(c.maxChars) ? c.maxChars : 3000
  }
  return caps
})()

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 候选闸门：白名单 + grader 评分词 + 大小上限。
 * @param {Record<string,string>} tree
 * @param {{isAllowed?:Function, filterGraderVerdicts?:Function, normalizeRel?:Function}} [surface]
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function checkCandidate(tree, surface = {}) {
  const reasons = []
  const allow = surface.isAllowed || isAllowed
  const normalize = surface.normalizeRel || normalizeRel
  const filterG = surface.filterGraderVerdicts || filterGraderVerdicts

  if (!isPlainObject(tree)) {
    return { ok: false, reasons: ['candidate tree must be an object of relPath -> string'] }
  }

  // 1) 白名单（含路径逃逸拒绝）+ 值类型 + 3) 大小上限
  let totalChars = 0
  let alwaysOnChars = 0
  for (const rel of Object.keys(tree)) {
    let norm
    try {
      norm = normalize(rel)
    } catch (e) {
      reasons.push(`${JSON.stringify(rel)}: ${e && e.message ? e.message : 'invalid path'}`)
      continue
    }
    if (!allow(norm)) {
      reasons.push(`${norm}: not on the 8-component whitelist`)
      continue
    }
    const src = tree[rel]
    if (typeof src !== 'string') {
      reasons.push(`${norm}: content must be a string`)
      continue
    }
    totalChars += src.length
    const cap = ALWAYS_ON_CAPS[norm]
    if (cap !== undefined) {
      alwaysOnChars += src.length
      if (src.length > cap) reasons.push(`${norm}: ${src.length} chars over the ${cap} per-file cap`)
    } else if (src.length > MAX_FILE_CHARS) {
      reasons.push(`${norm}: ${src.length} chars over the ${MAX_FILE_CHARS} per-file cap`)
    }
  }
  if (alwaysOnChars > ALWAYS_ON_MAX_TOTAL) {
    reasons.push(`always-on content is ${alwaysOnChars} chars, over the ${ALWAYS_ON_MAX_TOTAL} cap`)
  }
  if (totalChars > MAX_TREE_CHARS) {
    reasons.push(`tree total is ${totalChars} chars, over the ${MAX_TREE_CHARS} cap`)
  }

  // 2) grader 评分词过滤（红线 6：评分/判分结论不得进候选树/库）
  const { removed } = filterG(tree)
  if (removed.length > 0) {
    reasons.push(`grader keywords in: ${removed.join(', ')}`)
  }

  // 3) 结构性校验（C7/C8 语法编译、skill frontmatter、always-on 合计等）：
  //    accept 路径必须与 propose 路径同样严格（否则未过校验的候选可经 rsi_accept 入库）。
  try {
    const v = (surface.validateTree || validateTree)(tree)
    if (v && v.ok === false) reasons.push(...(v.errors || []).slice(0, 6))
  } catch (e) {
    reasons.push(`validateTree threw: ${e && e.message ? e.message : e}`)
  }

  return { ok: reasons.length === 0, reasons }
}

function safeLabel(label) {
  const s = String(label == null ? 'adopt' : label).replace(/[^\w.-]+/g, '_').slice(0, 40)
  return s || 'adopt'
}

function stamp() {
  // 20261020T053516123Z → 20261020T053516123（文件名安全）
  return new Date().toISOString().replace(/[-:.]/g, '').replace(/Z$/, '')
}

/**
 * 采纳前快照：把 root 的当前内容复制到 `<root>/.snapshots/<id>/`（不含 .snapshots 自身）。
 * @param {{ root: string, label?: string }} input
 * @returns {Promise<{ id: string, dir: string, source: string, restore: () => Promise<void> }>}
 */
export async function createSnapshot({ root, label = 'adopt' } = {}) {
  if (!root || typeof root !== 'string') {
    throw new Error('createSnapshot: field "root" (string) is required')
  }
  const source = path.resolve(root)
  const id = `${stamp()}-${safeLabel(label)}`
  const dir = path.join(source, '.snapshots', id)
  await fsp.mkdir(dir, { recursive: true })

  let existed = true
  try {
    await fsp.access(source)
  } catch {
    existed = false
  }
  if (existed) {
    for (const name of await fsp.readdir(source)) {
      if (name === '.snapshots') continue
      await fsp.cp(path.join(source, name), path.join(dir, name), { recursive: true })
    }
  }

  const manifest = { id, label: safeLabel(label), source, createdAt: new Date().toISOString(), existed }
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')

  let restored = false
  async function restore() {
    // 校验 1：id 与目录名一致
    if (typeof id !== 'string' || path.basename(dir) !== id) {
      throw new Error(`createSnapshot.restore: id/dir mismatch (id=${id}, dir=${path.basename(dir)})`)
    }
    // 校验 2：快照目录存在且是目录
    let stat
    try {
      stat = await fsp.stat(dir)
    } catch {
      throw new Error(`createSnapshot.restore: snapshot dir missing: ${dir}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`createSnapshot.restore: snapshot dir not a directory: ${dir}`)
    }
    // 校验 3：manifest 存在且 id 一致（防手工挪动/复制错快照）
    let saved = null
    try {
      saved = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'))
    } catch {
      throw new Error(`createSnapshot.restore: manifest.json missing or unreadable in ${dir}`)
    }
    if (!saved || saved.id !== id) {
      throw new Error(`createSnapshot.restore: manifest id mismatch (expected ${id}, got ${saved && saved.id})`)
    }
    if (restored) return

    // 清掉 root 现有内容（.snapshots 除外 —— 快照住在里面，绝不能删）
    await fsp.mkdir(source, { recursive: true })
    for (const name of await fsp.readdir(source)) {
      if (name === '.snapshots') continue
      await fsp.rm(path.join(source, name), { recursive: true, force: true })
    }
    for (const name of await fsp.readdir(dir)) {
      if (name === 'manifest.json') continue
      await fsp.cp(path.join(dir, name), path.join(source, name), { recursive: true })
    }
    restored = true
  }

  return { id, dir, source, restore }
}

function errText(e) {
  return e && e.message ? e.message : String(e)
}

/**
 * 采纳 + 自动回滚：apply 抛错或 verify 拒绝 → snapshot.restore()，
 * 返回 `{ ok:false, rolledBack:true, error }`；restore 自身失败时 rolledBack=false + rollbackError。
 * @param {{ snapshot: {restore: Function}, apply: Function, verify?: Function }} input
 * @returns {Promise<{ ok: boolean, rolledBack: boolean, error?: string, rollbackError?: string, applied?: any }>}
 */
export async function adoptWithRollback({ snapshot, apply, verify } = {}) {
  if (!snapshot || typeof snapshot.restore !== 'function') {
    return { ok: false, rolledBack: false, error: 'adoptWithRollback: snapshot.restore (function) is required' }
  }
  if (typeof apply !== 'function') {
    return { ok: false, rolledBack: false, error: 'adoptWithRollback: apply (function) is required' }
  }

  async function rollback() {
    try {
      await snapshot.restore()
      return { rolledBack: true }
    } catch (e) {
      return { rolledBack: false, rollbackError: errText(e) }
    }
  }

  let applied
  try {
    applied = await apply()
  } catch (e) {
    const rb = await rollback()
    return { ok: false, error: `apply failed: ${errText(e)}`, ...rb }
  }

  if (typeof verify === 'function') {
    let verdict
    try {
      verdict = await verify(applied)
    } catch (e) {
      const rb = await rollback()
      return { ok: false, error: `verify threw: ${errText(e)}`, ...rb }
    }
    const rejected = verdict === false || (isPlainObject(verdict) && verdict.ok === false)
    if (rejected) {
      const why = isPlainObject(verdict) && verdict.reason ? `: ${verdict.reason}` : ''
      const rb = await rollback()
      return { ok: false, error: `verify rejected the adoption${why}`, ...rb }
    }
  }

  return { ok: true, rolledBack: false, applied }
}
