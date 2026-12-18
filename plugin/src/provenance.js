// plugin/src/provenance.js — 代码版本溯源（R6/P2-3：result.json 记录 commit；不只 runnerVersion）。
//
// 约束：插件跑在 DSH host 进程里，**不 spawn 子进程**（G0 教训：受限环境/跨平台路径问题）。
// 因此这里直接读 `.git/HEAD`（含 worktree 的 `gitdir:` 指向、packed-refs 兜底），不调用 git。
// 纯 IO、best-effort：读不到 → commit='unknown'（显式未知，不编造）。

import fs from 'node:fs'
import path from 'node:path'

/** 从 start 逐级向上找 `.git`（目录，或 worktree 的 `.git` 文件）。返回 git dir 绝对路径或 null。 */
export function findGitDir(start = process.cwd()) {
  let dir
  try {
    dir = path.resolve(start)
  } catch {
    return null
  }
  for (let guard = 0; guard < 64; guard += 1) {
    const dotGit = path.join(dir, '.git')
    try {
      const st = fs.statSync(dotGit)
      if (st.isDirectory()) {
        if (fs.existsSync(path.join(dotGit, 'HEAD'))) return dotGit
      } else if (st.isFile()) {
        // worktree / submodule：`.git` 是文件，内容 `gitdir: <path>`
        const raw = fs.readFileSync(dotGit, 'utf8').trim()
        const m = /^gitdir:\s*(.+)$/i.exec(raw)
        if (m) {
          const target = path.resolve(dir, m[1].trim())
          if (fs.existsSync(path.join(target, 'HEAD'))) return target
        }
      }
    } catch { /* 继续向上 */ }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** 读 `.git/HEAD` → 完整 commit sha（不 spawn git）。读不到 → null。 */
export function readHeadCommit(gitDir) {
  if (!gitDir) return null
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    if (/^[0-9a-f]{40}$/i.test(head)) return head.toLowerCase()
    const m = /^ref:\s*(.+)$/i.exec(head)
    if (!m) return null
    const refRel = m[1].trim()
    const refPath = path.join(gitDir, refRel)
    if (fs.existsSync(refPath)) {
      const sha = fs.readFileSync(refPath, 'utf8').trim()
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
    }
    // packed-refs 兜底
    const packed = path.join(gitDir, 'packed-refs')
    if (fs.existsSync(packed)) {
      for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
        const pm = /^([0-9a-f]{40})\s+(.+)$/i.exec(line.trim())
        if (pm && pm[2].trim() === refRel) return pm[1].toLowerCase()
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 代码版本信息（写入 result.json 的可序列化对象）。
 * @param {string} [start] - 仓库内路径（缺省 process.cwd()）
 * @returns {{ commit: string, commitShort: string, source: 'git-dir'|'unavailable', dirty: null }}
 */
export function readCodeVersion(start = process.cwd()) {
  const gitDir = findGitDir(start)
  const commit = readHeadCommit(gitDir)
  if (!commit) {
    return { commit: 'unknown', commitShort: 'unknown', source: 'unavailable', dirty: null }
  }
  return { commit, commitShort: commit.slice(0, 7), source: 'git-dir', dirty: null }
}
