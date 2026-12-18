// plugin/src/surface.js — DSH 版 8 组件 HarnessTree schema + 校验器
// 依据 docs/30-interface.md §1。
//
// 移植自 Harness² 论文 `core/tree.py` (Apache-2.0, Google 2026)。
// 接口名/语义对齐 docs/30-interface.md §1；本文件不发起任何 IO，只接受 {rel:content} 字典。

import vm from 'node:vm'

export const SURFACE_VERSION = '1.0'

// 8 组件白名单（与 docs/30-interface.md §1 完全一致）。
export const COMPONENTS = Object.freeze([
  Object.freeze({ id: 'C1', path: 'systemprompt.md', kind: 'always-on', maxChars: 6000 }),
  Object.freeze({ id: 'C2', path: 'guardrails.md', kind: 'always-on', maxChars: 3000 }),
  Object.freeze({ id: 'C3', path: 'LongTermMEMORY.md', kind: 'always-on', maxChars: 3000 }),
  Object.freeze({ id: 'C4', path: 'tool_descriptions/tool_guidance.md', kind: 'always-on', maxChars: 3000 }),
  Object.freeze({
    id: 'C5',
    path: 'sub_agents/<name>/AGENT.md',
    kind: 'pattern',
    pattern: /^sub_agents\/[a-z0-9][a-z0-9_-]*\/AGENT\.md$/,
  }),
  Object.freeze({
    id: 'C6',
    path: 'skills/<name>/SKILL.md',
    kind: 'pattern',
    pattern: /^skills\/[a-z0-9][a-z0-9_-]*\/SKILL\.md$/,
  }),
  Object.freeze({
    id: 'C7',
    path: 'scripts/<name>.js',
    kind: 'pattern',
    pattern: /^scripts\/[a-z0-9][a-z0-9_]*\.js$/,
  }),
  Object.freeze({
    id: 'C8',
    path: 'plugin/<name>.js',
    kind: 'pattern',
    pattern: /^plugin\/[a-z0-9][a-z0-9_]*\.js$/,
  }),
])

// C1..C4 合计上限（硬约束）。
export const ALWAYS_ON_MAX_TOTAL = 15000

/** C1..C4 路径列表（保序用于 alwaysOnText / validateTree / diff）。 */
export const ALWAYS_ON_PATHS = Object.freeze(
  COMPONENTS.filter((c) => c.kind === 'always-on').map((c) => c.path),
)

// Grader 泄漏关键词（与 docs/40-g1-scenario.md §6 / docs/30-interface.md §1 一致）。
export const GRADER_KEYWORDS = Object.freeze([
  'grader',
  'rubric',
  'reference_answer',
  '评分',
  '判分',
  '打分',
  '得分',
  '正确率',
])

/**
 * 归一化相对路径，拒绝逃逸。
 * - 把反斜杠转成斜杠
 * - 不允许绝对路径
 * - 不允许 `..` 段（任意段，禁止目录逃逸）
 * - 去掉前导 `./` 与尾随 `/`
 * @param {string} rel
 * @returns {string}
 */
export function normalizeRel(rel) {
  if (rel == null) throw new Error('path is required')
  const r0 = String(rel).trim()
  if (r0 === '') throw new Error('path is empty')
  if (r0.includes('\u0000')) throw new Error(`path contains NUL: ${JSON.stringify(rel)}`)
  const r = r0.replace(/\\/g, '/')
  if (r.startsWith('/')) {
    throw new Error(`path escapes the harness: ${JSON.stringify(rel)}`)
  }
  const parts = r.split('/')
  if (parts.includes('..')) {
    throw new Error(`path escapes the harness: ${JSON.stringify(rel)}`)
  }
  let out = r
  while (out.startsWith('./')) out = out.slice(2)
  while (out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/**
 * 是否 8 组件白名单路径（predicate，永不抛错）。
 * 无效输入 → false。
 * @param {string} rel
 * @returns {boolean}
 */
export function isAllowed(rel) {
  let norm
  try {
    norm = normalizeRel(rel)
  } catch {
    return false
  }
  for (const c of COMPONENTS) {
    if (c.kind === 'always-on') {
      if (norm === c.path) return true
    } else if (c.kind === 'pattern') {
      if (c.pattern.test(norm)) return true
    }
  }
  return false
}

/**
 * 把所有 8 组件路径列出。
 * @returns {string[]}
 */
export function allowedPaths() {
  // 仅 always-on 4 条 + pattern 的通配形式（schema 仅展示用，匹配以 regex 为准）。
  return ALWAYS_ON_PATHS.slice()
}

/**
 * 按 C1→C4 顺序拼接 always-on 内容，分隔符 `\n\n`；缺失视为空串；空树返回 `''`。
 * @param {Record<string,string>} tree
 * @returns {string}
 */
export function alwaysOnText(tree) {
  if (!tree || typeof tree !== 'object') return ''
  const blocks = ALWAYS_ON_PATHS
    .map((p) => (typeof tree[p] === 'string' ? tree[p] : ''))
    .filter((s) => s.length > 0)
  return blocks.join('\n\n')
}

/**
 * 从 frontmatter 头 800 字符抽出 `description:` 第一段值。
 * @param {string} src
 */
function frontmatterDescription(src) {
  const head = String(src || '').slice(0, 800)
  // 在第一段 frontmatter 内（`---` 包裹）找首个 `description:` 行；宽容处理裸写情况。
  let fm = head
  const dash = head.match(/^---\s*[\r\n]/)
  if (dash) {
    const closing = head.indexOf('\n---', dash[0].length)
    if (closing > 0) {
      fm = head.slice(dash[0].length, closing)
    }
  }
  const m = fm.match(/^description:\s*(\S.*)$/m)
  if (!m) return null
  // 去掉行尾包裹的引号
  let v = m[1].trim()
  v = v.replace(/^['"]|['"]$/g, '')
  return v || null
}

/**
 * 校验候选 harness 树。**不抛错**，返回 `{ ok, errors, warnings, census }`。
 * @param {Record<string,string>} tree
 * @param {{ allowSubagents?: boolean }} [opts]
 */
export function validateTree(tree, opts = {}) {
  const { allowSubagents = true } = opts || {}
  const errors = []
  const warnings = []
  const census = {
    alwaysOnChars: 0,
    nFiles: 0,
    skills: 0,
    subAgents: 0,
    scripts: 0,
    plugins: 0,
  }

  const t = tree && typeof tree === 'object' ? tree : {}
  census.nFiles = Object.keys(t).length

  // 1) 路径白名单 + 逃逸
  const safe = new Map() // rel -> normalized rel
  for (const k of Object.keys(t)) {
    let n
    try {
      n = normalizeRel(k)
    } catch (e) {
      errors.push(`${JSON.stringify(k)}: ${e.message}`)
      continue
    }
    if (!isAllowed(n)) {
      errors.push(`${n}: not on the 8-component whitelist`)
      continue
    }
    safe.set(n, n)
  }

  // 2) C1 必须存在且非空
  const sys = typeof t['systemprompt.md'] === 'string' ? t['systemprompt.md'] : ''
  if (!safe.has('systemprompt.md')) {
    errors.push('systemprompt.md is missing')
  } else if (sys.trim() === '') {
    errors.push('systemprompt.md is empty')
  }

  // 3) 总是载文件单独上限
  const limits = {
    'systemprompt.md': 6000,
    'guardrails.md': 3000,
    'LongTermMEMORY.md': 3000,
    'tool_descriptions/tool_guidance.md': 3000,
  }
  for (const [p, lim] of Object.entries(limits)) {
    const v = typeof t[p] === 'string' ? t[p] : ''
    if (v.length > lim) {
      errors.push(`${p} is ${v.length} chars, over the ${lim} per-file cap`)
    }
  }

  // 4) 合计 15000
  const aoText = alwaysOnText(t)
  census.alwaysOnChars = aoText.length
  if (aoText.length > ALWAYS_ON_MAX_TOTAL) {
    errors.push(
      `always-on content is ${aoText.length} chars, over the ${ALWAYS_ON_MAX_TOTAL} cap ` +
        `(reduce C1..C4 total)`,
    )
  }

  // 5) skills / sub_agents / scripts / plugin 计数 + frontmatter
  const skillRe = /^skills\/([a-z0-9][a-z0-9_-]*)\/SKILL\.md$/
  const subagentRe = /^sub_agents\/([a-z0-9][a-z0-9_-]*)\/AGENT\.md$/
  const scriptRe = /^scripts\/([a-z0-9][a-z0-9_]*)\.js$/
  const pluginRe = /^plugin\/([a-z0-9][a-z0-9_]*)\.js$/

  const skillNames = []
  const subagentNames = []
  for (const rel of safe.keys()) {
    if (!Object.prototype.hasOwnProperty.call(t, rel)) continue
    const src = typeof t[rel] === 'string' ? t[rel] : ''
    if (skillRe.test(rel)) {
      census.skills += 1
      const m = rel.match(skillRe)
      const name = m[1]
      skillNames.push(name)
      const desc = frontmatterDescription(src)
      if (!desc) {
        errors.push(
          `${rel} needs a \`description:\` in its frontmatter, ` +
            `or the skill is dropped SILENTLY at load`,
        )
      }
    } else if (subagentRe.test(rel)) {
      if (!allowSubagents) {
        errors.push(`sub_agents are not available on this deployment: [${rel}]`)
      }
      census.subAgents += 1
      const m = rel.match(subagentRe)
      const name = m[1]
      subagentNames.push(name)
      const desc = frontmatterDescription(src)
      if (!desc) {
        errors.push(`${rel} needs a \`description:\``)
      }
    } else if (scriptRe.test(rel)) {
      census.scripts += 1
      // C7 / C8 纯语法编译
      try {
        // 只做语法检查，不执行（vm.Script 不会执行顶层代码）。
        new vm.Script(src, { filename: rel })
      } catch (e) {
        const msg = e && e.message ? e.message : String(e)
        errors.push(`${rel} does not compile: ${msg.slice(0, 200)}`)
      }
    } else if (pluginRe.test(rel)) {
      census.plugins += 1
      try {
        new vm.Script(src, { filename: rel })
      } catch (e) {
        const msg = e && e.message ? e.message : String(e)
        errors.push(`${rel} does not compile: ${msg.slice(0, 200)}`)
      }
    }
  }

  // 6) warning：C1..C4 中未出现 skill 名（非阻断；触发提示）
  for (const name of skillNames) {
    if (!aoText.includes(name)) {
      warnings.push(
        `skill '${name}' is never named in the always-on text, ` +
          `so the agent will not know to invoke it — add an autotrigger line to tool_guidance.md`,
      )
    }
  }

  // 7) warning：C8 plugin 存在但 C4 tool_guidance.md 完全为空
  if (census.plugins > 0 && (typeof t['tool_descriptions/tool_guidance.md'] !== 'string' ||
      t['tool_descriptions/tool_guidance.md'].trim() === '')) {
    warnings.push(
      `tool_descriptions/tool_guidance.md is empty but ${census.plugins} plugin file(s) exist — ` +
        `document when each plugin should be invoked`,
    )
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    census,
  }
}

/**
 * 候选 diff。返回 `{ added, removed, modified, alwaysOnCharDelta }`。
 * 输入键必须已 normalizeRel 过的相对路径（normalizeRel 抛错则归错集）。
 * @param {Record<string,string>} before
 * @param {Record<string,string>} after
 */
export function diffTrees(before, after) {
  const b = before && typeof before === 'object' ? before : {}
  const a = after && typeof after === 'object' ? after : {}

  const added = []
  const removed = []
  const modified = []

  const seen = new Set()
  for (const rel of Object.keys(a)) {
    seen.add(rel)
    if (!(rel in b)) {
      added.push(rel)
    } else if (b[rel] !== a[rel]) {
      modified.push(rel)
    }
  }
  for (const rel of Object.keys(b)) {
    if (!seen.has(rel)) removed.push(rel)
  }
  added.sort()
  removed.sort()
  modified.sort()
  return {
    added,
    removed,
    modified,
    alwaysOnCharDelta: alwaysOnText(a).length - alwaysOnText(b).length,
  }
}

/**
 * 评分词/判分结论过滤（论文 grader 泄漏守卫）。
 * 命中关键词的文件**整文件**移除；返回被移除的路径列表。
 * @param {Record<string,string>} tree
 */
export function filterGraderVerdicts(tree) {
  const t = tree && typeof tree === 'object' ? tree : {}
  const removed = []
  const out = {}
  for (const [rel, src] of Object.entries(t)) {
    const text = String(src == null ? '' : src).toLowerCase()
    let hit = false
    for (const kw of GRADER_KEYWORDS) {
      if (text.includes(kw.toLowerCase())) {
        hit = true
        break
      }
    }
    if (hit) {
      removed.push(rel)
    } else {
      out[rel] = src
    }
  }
  removed.sort()
  return { tree: out, removed }
}

/**
 * 多候选之间的近似性（行级 Jaccard）。n < 2 时返回退化值。
 * @param {Record<string,Record<string,string>>} treesByName
 */
export function diversity(treesByName) {
  const names = Object.keys(treesByName || {}).sort()
  if (names.length < 2) {
    return {
      n: names.length,
      nDistinct: names.length,
      meanLineJaccard: names.length === 1 ? 1.0 : 0.0,
    }
  }
  const sets = new Map()
  for (const n of names) {
    const t = treesByName[n] || {}
    const lines = new Set()
    for (const [rel, src] of Object.entries(t)) {
      const body = typeof src === 'string' ? src : ''
      for (const ln of body.split(/\r?\n/)) {
        if (!ln) continue
        lines.add(`${rel}:${ln}`)
      }
    }
    sets.set(n, lines)
  }
  const sims = []
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const A = sets.get(names[i])
      const B = sets.get(names[j])
      let inter = 0
      for (const x of A) if (B.has(x)) inter += 1
      const uni = A.size + B.size - inter
      sims.push(uni === 0 ? 1.0 : inter / uni)
    }
  }
  const distinct = new Set(names.map((n) => JSON.stringify(sortEntries(treesByName[n] || {}))))
  return {
    n: names.length,
    nDistinct: distinct.size,
    meanLineJaccard: Math.round((sims.reduce((a, b) => a + b, 0) / sims.length) * 10000) / 10000,
  }
}

function sortEntries(t) {
  const keys = Object.keys(t).sort()
  const out = []
  for (const k of keys) out.push([k, t[k]])
  return out
}
