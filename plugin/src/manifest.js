// plugin/src/manifest.js — 工件哈希 manifest（R13/P1-3，A4 证据可复现的纯增量文件）。
//
// 背景（loop/round-9/A-eval.md §5 P1-3）：`runs/` 按设计不入 git（`.gitignore:2`），
// result.json 有 commit/runnerVersion 但**没有工件哈希**——实践 run 只能靠人工记 runId + commit。
// 本模块在 runner 收口时给 run 目录写 `manifest.json`：
//   { manifestVersion, algorithm:'sha256', runId, status, runnerVersion, commit, budget,
//     artifacts:[{path, bytes, sha256}], digest }
// digest = sha256(按 path 排序的 `path\0sha256\n` 拼接)，可一行核对整个 run。
//
// 纪律：
//   - `manifest.json` 自身不列入 artifacts（自指会失败）；其余文件（含 result.json）全部列入。
//   - 缺文件/篡改 → `verifyManifest()` 显式返回 missing/mismatched（不静默）。
//   - 运行后由 index.js 追加的 `accept-hint.json` 属"清单外文件"：报告为 `unlisted`，**不算失败**
//     （manifest 在其之前生成；这是设计，不是遗漏）。
//   - 纯 node 内置模块，无 IO 之外的依赖；不发起模型调用。

import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

export const MANIFEST_VERSION = 1
export const MANIFEST_FILENAME = 'manifest.json'
export const MANIFEST_ALGORITHM = 'sha256'

/** 单块数据（string|Buffer）的 sha256 hex。 */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * 由 artifacts 列表算覆盖摘要：按 path 排序后 `path\0sha256\n` 拼接再 sha256。
 * @param {Array<{path:string, sha256:string}>} artifacts
 * @returns {string}
 */
export function digestOfArtifacts(artifacts) {
  const lines = (Array.isArray(artifacts) ? artifacts : [])
    .slice()
    .sort((a, b) => String(a.path).localeCompare(String(b.path)))
    .map((a) => `${a.path}\u0000${a.sha256}\n`)
    .join('')
  return sha256Hex(lines)
}

/**
 * 递归列出 run 目录下的文件（相对 posix 路径；默认排除 manifest.json 自身）。
 * @param {string} dir
 * @param {{ exclude?: string[] }} [opts]
 * @returns {Promise<Array<{path:string, bytes:number, sha256:string}>>}
 */
export async function collectArtifacts(dir, opts = {}) {
  const exclude = new Set(opts.exclude || [MANIFEST_FILENAME])
  const out = []
  async function recur(relDir) {
    const absDir = path.join(dir, relDir)
    const list = await fsp.readdir(absDir, { withFileTypes: true })
    for (const ent of list) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name
      if (exclude.has(rel)) continue
      if (ent.isDirectory()) {
        await recur(rel)
      } else if (ent.isFile()) {
        const buf = await fsp.readFile(path.join(dir, rel))
        out.push({ path: rel, bytes: buf.length, sha256: sha256Hex(buf) })
      }
    }
  }
  await recur('')
  out.sort((a, b) => a.path.localeCompare(b.path))
  return out
}

/**
 * 计算 manifest 对象（不落盘）。
 * @param {string} runDir
 * @param {object} [meta] - 额外字段（runId/status/runnerVersion/commit/budget…）
 * @returns {Promise<object>}
 */
export async function computeManifest(runDir, meta = {}) {
  const artifacts = await collectArtifacts(runDir)
  return {
    manifestVersion: MANIFEST_VERSION,
    algorithm: MANIFEST_ALGORITHM,
    generatedAt: new Date().toISOString(),
    ...meta,
    artifacts,
    digest: digestOfArtifacts(artifacts),
  }
}

/**
 * 写 `manifest.json`（必须在 run 目录其它文件都定稿之后调用）。
 * @param {string} runDir
 * @param {object} [meta]
 * @returns {Promise<object>} 写入的 manifest
 */
export async function writeManifest(runDir, meta = {}) {
  const manifest = await computeManifest(runDir, meta)
  await fsp.mkdir(runDir, { recursive: true })
  await fsp.writeFile(path.join(runDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2), 'utf8')
  return manifest
}

/**
 * 用 manifest 重算并比对 run 目录。**缺 manifest / 缺文件 / 篡改都是显式失败**。
 * @param {string} runDir
 * @param {{ manifest?: object }} [opts] - 可注入已解析的 manifest（缺省读盘）
 * @returns {Promise<{
 *   ok: boolean,
 *   reason: string|null,
 *   manifestPath: string,
 *   expectedDigest: string|null,
 *   recomputedDigest: string|null,
 *   artifacts: number,
 *   missing: string[],
 *   mismatched: Array<{path:string, expected:string, actual:string}>,
 *   unlisted: string[],
 * }>}
 */
export async function verifyManifest(runDir, opts = {}) {
  const manifestPath = path.join(runDir, MANIFEST_FILENAME)
  const fail = (reason, extra = {}) => ({
    ok: false,
    reason,
    manifestPath,
    expectedDigest: null,
    recomputedDigest: null,
    artifacts: 0,
    missing: [],
    mismatched: [],
    unlisted: [],
    ...extra,
  })
  let manifest = opts.manifest
  if (!manifest) {
    let text
    try {
      text = await fsp.readFile(manifestPath, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') return fail('manifest missing (run has no manifest.json — pre-R13 or tampered)')
      return fail(`manifest unreadable: ${e && e.message ? e.message : e}`)
    }
    try {
      manifest = JSON.parse(text)
    } catch (e) {
      return fail(`manifest is not valid JSON: ${e && e.message ? e.message : e}`)
    }
  }
  if (!manifest || !Array.isArray(manifest.artifacts)) {
    return fail('manifest is malformed (missing artifacts[])')
  }
  if (manifest.algorithm !== MANIFEST_ALGORITHM) {
    return fail(`unsupported manifest.algorithm ${JSON.stringify(manifest.algorithm)} (expected ${MANIFEST_ALGORITHM})`)
  }

  const missing = []
  const mismatched = []
  for (const art of manifest.artifacts) {
    const p = path.join(runDir, String(art.path).replace(/\//g, path.sep))
    let buf
    try {
      buf = await fsp.readFile(p)
    } catch (e) {
      if (e && e.code === 'ENOENT') { missing.push(art.path); continue }
      return fail(`cannot read artifact ${art.path}: ${e && e.message ? e.message : e}`)
    }
    const actual = sha256Hex(buf)
    if (actual !== art.sha256) mismatched.push({ path: art.path, expected: art.sha256, actual })
  }
  const expectedDigest = manifest.digest || null
  const recomputedDigest = digestOfArtifacts(manifest.artifacts)
  // 清单外文件（例如 index.js 在 runner 收口后写的 accept-hint.json）：报告但不判失败。
  let unlisted = []
  try {
    const onDisk = await collectArtifacts(runDir)
    const listed = new Set(manifest.artifacts.map((a) => a.path))
    unlisted = onDisk.map((a) => a.path).filter((p) => !listed.has(p))
  } catch (e) {
    return fail(`cannot list run dir for unlisted check: ${e && e.message ? e.message : e}`)
  }
  const ok = missing.length === 0 && mismatched.length === 0
    && (expectedDigest == null || expectedDigest === recomputedDigest)
  return {
    ok,
    reason: ok ? null
      : missing.length > 0 ? `artifact(s) missing: ${missing.join(', ')}`
        : mismatched.length > 0 ? `artifact hash mismatch: ${mismatched.map((m) => m.path).join(', ')}`
          : 'manifest digest does not match its own artifact list (manifest tampered)',
    manifestPath,
    expectedDigest,
    recomputedDigest,
    artifacts: manifest.artifacts.length,
    missing,
    mismatched,
    unlisted,
  }
}
