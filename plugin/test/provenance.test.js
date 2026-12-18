// plugin/test/provenance.test.js — 代码版本溯源（R6/P2-3：result.json.commit）。
//
// 插件不 spawn 子进程（G0 教训），只读 `.git/HEAD`；本测试造一个假 repo 目录验证解析，
// 并验证"读不到 → 显式 unknown（不编造）"。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { findGitDir, readHeadCommit, readCodeVersion } from '../src/provenance.js'

const SHA = '0123456789abcdef0123456789abcdef01234567'

test('readCodeVersion: .git/HEAD → ref → 40-hex commit（commitShort=7 位）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-prov-'))
  try {
    const repo = path.join(root, 'repo')
    await fs.mkdir(path.join(repo, '.git', 'refs', 'heads'), { recursive: true })
    await fs.writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await fs.writeFile(path.join(repo, '.git', 'refs', 'heads', 'main'), `${SHA}\n`, 'utf8')
    // 从子目录上溯也能找到
    const sub = path.join(repo, 'plugin', 'src')
    await fs.mkdir(sub, { recursive: true })
    assert.equal(findGitDir(sub), path.join(repo, '.git'))
    assert.equal(readHeadCommit(findGitDir(sub)), SHA)
    const v = readCodeVersion(sub)
    assert.equal(v.commit, SHA)
    assert.equal(v.commitShort, SHA.slice(0, 7))
    assert.equal(v.source, 'git-dir')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('readCodeVersion: detached HEAD（HEAD 直接是 sha）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-prov-detached-'))
  try {
    await fs.mkdir(path.join(root, '.git'), { recursive: true })
    await fs.writeFile(path.join(root, '.git', 'HEAD'), `${SHA}\n`, 'utf8')
    assert.equal(readCodeVersion(root).commit, SHA)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('readCodeVersion: worktree 的 .git 文件（gitdir: …）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-prov-wt-'))
  try {
    const mainGit = path.join(root, 'main', '.git')
    await fs.mkdir(path.join(mainGit, 'worktrees', 'wt', 'refs'), { recursive: true })
    await fs.writeFile(path.join(mainGit, 'worktrees', 'wt', 'HEAD'), `${SHA}\n`, 'utf8')
    const worktree = path.join(root, 'wt')
    await fs.mkdir(worktree, { recursive: true })
    await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${path.join(mainGit, 'worktrees', 'wt')}\n`, 'utf8')
    assert.equal(readCodeVersion(worktree).commit, SHA)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('readCodeVersion: 无 .git → commit=unknown, source=unavailable（不编造）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rsi-prov-none-'))
  try {
    const v = readCodeVersion(root)
    assert.equal(v.commit, 'unknown')
    assert.equal(v.commitShort, 'unknown')
    assert.equal(v.source, 'unavailable')
    assert.equal(v.dirty, null)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
