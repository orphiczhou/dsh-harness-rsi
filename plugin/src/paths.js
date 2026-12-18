// plugin/src/paths.js — 任务文本与探针参数的路径规范化/校验（纯函数 + 可注入 IO）。
//
// 背景（R6/P0-1，2026-10-22）：真模型 run 里任务文本 `…\tasks\t01\ledger.csv` 进入模型后，
// 工具调用参数变成 `…\tasks\01\ledger.csv`（`t` 丢失）→ base 探测 ENOENT。3/3 次真模 run
// 同形态（`runs/rsi-20261022121326-1/base-trajectory.md`）。根因在**模型把带反斜杠的路径写进
// JSON 字符串**这一层（`\t` 是 JSON 转义序列）：我们无法改模型，但可以在自己这侧做两件事：
//   1) 交给模型的**任务文本一律用正斜杠**（正斜杠不是转义字符，不会被 JSON 层吃掉）；
//   2) 探针工具入口对参数做**显式校验**：含控制字符（TAB/LF/CR…）的路径直接拒绝并给出可执行
//      诊断；反斜杠路径规范化为正斜杠；解析后的文件不存在时**快速失败**（不 spawn、不静默 ENOENT）。
//
// 纯函数优先：normalizeTaskPaths / inspectProbePath 的 IO 依赖（exists/readdir）可注入，便于单测。

import fs from 'node:fs'
import path from 'node:path'

/** 路径里不允许出现的控制字符（含 TAB=U+0009、LF、CR、NUL、DEL）。 */
export const PATH_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

const CONTROL_CHAR_NAMES = Object.freeze({
  0: 'NUL',
  9: 'TAB',
  10: 'LF',
  13: 'CR',
  27: 'ESC',
  127: 'DEL',
})

/** 把控制字符码位描述成 `U+0009 (TAB)` 形式（诊断用）。 */
export function describeControlChar(code) {
  const hex = code.toString(16).toUpperCase().padStart(4, '0')
  return `U+${hex} (${CONTROL_CHAR_NAMES[code] || 'CONTROL'})`
}

// Windows 绝对路径：盘符 + 分隔符 + 路径体。路径体遇到空白/中文标点/引号/尖括号/冒号即停，
// 这样任务文本里 `D:\a\b\c.csv，汇总…` 只匹配到 `.csv`。
const WINDOWS_ABS_PATH_RE = /[A-Za-z]:[\\/][^\s，。；、（）()【】"'<>|*?\r\n\t:]+/g

/** 把一段文本里的 Windows 反斜杠绝对路径改写成正斜杠（其余文本原样）。 */
export function normalizePathText(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.replace(WINDOWS_ABS_PATH_RE, (m) => m.replace(/\\/g, '/'))
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 任务（string | object | array）里的路径统一成正斜杠。非字符串原样返回。
 * 返回新对象（不修改入参）。
 */
export function normalizeTaskPaths(task) {
  if (typeof task === 'string') return normalizePathText(task)
  if (Array.isArray(task)) return task.map((v) => normalizeTaskPaths(v))
  if (isPlainObject(task)) {
    const out = {}
    for (const [k, v] of Object.entries(task)) {
      out[k] = typeof v === 'string' ? normalizePathText(v) : normalizeTaskPaths(v)
    }
    return out
  }
  return task
}

/** 任务文本是否被规范化过（string 直接用 ===；object/array 用 JSON 比较）。 */
export function taskPathsChanged(rawTask, normalizedTask) {
  if (typeof rawTask === 'string') return rawTask !== normalizedTask
  try {
    return JSON.stringify(rawTask) !== JSON.stringify(normalizedTask)
  } catch {
    return false
  }
}

/**
 * 探针工具入口的 csv 参数检查/规范化。
 *
 * 返回：
 *   { ok:true, path, normalized:boolean, original }
 *   { ok:false, code:'empty'|'control-char'|'not-found', error, ... }
 *
 * 语义（R6/P0-1）：
 *   - 空路径 → 显式错误（不 spawn）；
 *   - 含控制字符（TAB/LF/CR/NUL…）→ 显式拒绝。这通常意味着模型把 Windows 路径写进了 JSON
 *     字符串但只写了一个反斜杠（`\t` 被 JSON 层解释成 TAB）；
 *   - 反斜杠 → 正斜杠规范化（Windows 接受正斜杠；规范化本身不改变语义）；
 *   - `exists` 为 false → **快速失败**，附解析后的绝对路径；若只是丢了路径段首字母（例如
 *     `tasks\01` vs `tasks\t01`），用父目录里唯一能匹配的兄弟项给出 `didYouMean` 提示（只提示，
 *     不自动改写，避免把失败伪装成成功）。
 *
 * @param {string} raw
 * @param {{ cwd?: string, exists?: (p:string)=>boolean, readdir?: (p:string)=>string[] }} [opts]
 */
export function inspectProbePath(raw, opts = {}) {
  const cwd = opts.cwd || process.cwd()
  const exists = opts.exists || ((p) => fs.existsSync(p))
  const readdir = opts.readdir || ((p) => fs.readdirSync(p))
  const original = raw == null ? '' : String(raw)
  const trimmed = original.trim()

  if (trimmed.length === 0) {
    return { ok: false, code: 'empty', original, error: 'probe error: csv path is empty (provide the absolute path from the task, using forward slashes)' }
  }

  const ctrl = PATH_CONTROL_CHAR_RE.exec(trimmed)
  if (ctrl) {
    const desc = describeControlChar(ctrl[0].charCodeAt(0))
    return {
      ok: false,
      code: 'control-char',
      original,
      controlChar: desc,
      error:
        `probe error: csv path contains control character ${desc} at index ${ctrl.index} — ` +
        'Windows backslash paths inside JSON strings are escapes (`\\t` becomes TAB), which corrupts the path. ' +
        "Use forward slashes ('/') and copy the path byte-for-byte from the task.",
    }
  }

  const slashed = trimmed.replace(/\\/g, '/')
  const normalized = slashed !== trimmed
  const absolute = path.resolve(cwd, slashed)
  if (exists(absolute)) {
    return { ok: true, path: absolute, normalized, original }
  }

  const diag = diagnoseMissingPath(absolute, { exists, readdir })
  const hints = []
  if (normalized) hints.push('backslashes were normalized to /')
  if (diag.didYouMean) hints.push(`did you mean ${diag.didYouMean}?`)
  if (diag.missingSegments && diag.missingSegments.length > 0) {
    hints.push(`missing path segment(s): ${diag.missingSegments.join('/')}`)
  }
  return {
    ok: false,
    code: 'not-found',
    original,
    path: absolute,
    normalized,
    absolute,
    missingSegments: diag.missingSegments || [],
    didYouMean: diag.didYouMean || null,
    error: `probe error: csv not found: ${absolute}${hints.length ? ` (${hints.join('; ')})` : ''}`,
  }
}

/**
 * 缺路径诊断：找出最深的已存在祖先目录；对第一个缺失段在父目录里找唯一近似兄弟项。
 * 近似规则：忽略大小写相等；或兄弟项以缺失段结尾（`t01` endsWith `01`——丢首字母的典型形态）。
 * 只有**唯一**命中才给 didYouMean。
 */
export function diagnoseMissingPath(absolute, { exists = (p) => fs.existsSync(p), readdir = (p) => fs.readdirSync(p) } = {}) {
  let dir = path.dirname(absolute)
  if (!exists(absolute)) {
    // 向上找到存在的祖先
    let guard = 0
    while (!exists(dir) && path.dirname(dir) !== dir && guard < 64) {
      dir = path.dirname(dir)
      guard += 1
    }
  }
  if (!exists(dir)) return { missingSegments: [], didYouMean: null }
  const rel = path.relative(dir, absolute)
  const missingSegments = rel.split(/[\\/]/).filter(Boolean)
  if (missingSegments.length === 0) return { missingSegments: [], didYouMean: null }

  const first = missingSegments[0]
  let entries = []
  try {
    entries = readdir(dir)
  } catch {
    return { missingSegments, didYouMean: null }
  }
  const lower = first.toLowerCase()
  const matches = entries.filter((e) => {
    const el = e.toLowerCase()
    if (el === lower) return true
    // 丢首字母的路径段：`01` ← `t01`；不匹配纯数字差异以外的过度匹配
    return first.length >= 2 && (el.endsWith(lower) || lower.endsWith(el))
  })
  if (matches.length !== 1) return { missingSegments, didYouMean: null }
  const candidate = [dir, matches[0], ...missingSegments.slice(1)].join(path.sep)
  return { missingSegments, didYouMean: exists(candidate) ? candidate : null }
}
