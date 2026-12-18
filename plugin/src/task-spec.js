// plugin/src/task-spec.js — 任务声明制（真实任务 rt01 等）的解析 / 校验 / 派生面。
//
// 背景（R10 / docs/33 条件 3）：改进环的探测面原先写死两件事——
//   1) 探针工具 `rsi_demo_run` 必填 `csv`，沙箱只允许读 harnessDir + 该 csv；
//   2) 探测协议要求模型回答 `Total: <两位小数>`。
// 这两条是「CSV 对账」任务的口径，对真实维护任务（如 rt01：统计 runs/ 中预算硬停的 run，
// 输出 `Count: <n> runIds=...`）不适用。R10 把这三项（工具参数、允许读路径、输出契约）
// 变成**任务声明**：任务在 `source.json` 的 `probe` 字段里声明，缺省（无声明）保持旧行为
// 逐字节不变（t01–t20 与 G1/G2 夹具都走 legacy 分支）。
//
// 设计约束：
//   - 本模块只做纯解析/校验 + 只读文件访问；不写工作区、不发起会话、不 spawn 脚本。
//   - legacy spec（LEGACY_PROBE_SPEC）是 substrate 旧硬编码的**唯一来源**：参数 schema、
//     工具描述、协议文案全部从这里取，避免"两处各写一份"再次漂移。
//   - 声明式 spec 不允许把 `tasks-real/<id>`（含 expected.txt）暴露给候选脚本：
//     sandboxReads 只能指向工作区内、且不能覆盖任务目录或工作区根（`assertDeclaredReads`）。

import { promises as fsp, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { PATH_CONTROL_CHAR_RE, describeControlChar } from './paths.js'

export const TASK_SPEC_VERSION = '1.0'
export const REAL_TASKS_ROOT = 'tasks-real'
export const TASK_SPEC_FILE = 'source.json'

/** 每个 harness 树（base 或候选）必须有的 always-on 组件（其余可选）。 */
export const REQUIRED_TREE_FILES = Object.freeze([
  'systemprompt.md',
  'guardrails.md',
  'tool_descriptions/tool_guidance.md',
])

/** legacy 探针参数 `csv` 的描述（原 substrate.js 硬编码，逐字保留）。 */
export const LEGACY_CSV_DESCRIPTION =
  'Absolute path to the task CSV. Use forward slashes ("/") and copy it byte-for-byte from the task; ' +
  'inside a JSON string a single backslash is an escape (a backslash-t path segment loses characters), ' +
  'which makes the path unreachable.'

/** legacy 探测协议（原 substrate.js 硬编码，逐字保留；t01–t20 / G1 / G2 行为不变）。 */
export const LEGACY_PROBE_PROTOCOL_LINES = Object.freeze([
  'PROBE PROTOCOL（硬性，违反即本次探测失败）：',
  '1. 你只有 rsi_demo_run 一个工具可用。调用它**恰好一次**，参数 csv 使用任务里给的绝对路径，',
  '   **逐字复制**（正斜杠 `/`，不要改成反斜杠——反斜杠在 JSON 参数里是转义字符，会吃掉字符）。',
  '2. 拿到工具输出后，**立即**用一行回答：Total: <两位小数>。不要解释、不要复述、不要再次调用。',
  '3. 不要读取文件、不要心算、不要尝试其它工具（它们不可用）。',
])

/** legacy 探针 spec：substrate 旧行为的唯一事实源（不声明 = 这条）。 */
export const LEGACY_PROBE_SPEC = Object.freeze({
  kind: 'legacy',
  args: Object.freeze({
    csv: Object.freeze({ required: true, positional: true, path: true, description: LEGACY_CSV_DESCRIPTION }),
  }),
  sandboxReads: null,
  outputContract: null,
})

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function errText(e) {
  return e && e.message ? String(e.message) : String(e)
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/')
}

/* ------------------------------ probe 声明 ------------------------------ */

/**
 * 把 `source.json#probe` 规整成内部 spec（纯函数）。
 * 形状（docs/30-interface.md §5.1）：
 *   {
 *     "args": { "<name>": true | { required?, positional?, path?, description? } },
 *     "sandboxReads": ["runs"],                         // 工作区相对路径（文件或目录）
 *     "outputContract": {
 *       "lineRegex": "^Count: \\d+ runIds=[A-Za-z0-9._-]*(?:,[A-Za-z0-9._-]+)*$",
 *       "requireSingleLine": true,
 *       "instruction": "立即用一行回答：Count: <n> runIds=<id1>,<id2>"
 *     }
 *   }
 * @param {any} raw
 * @returns {{ ok: boolean, spec?: object, errors?: string[], error?: string }}
 */
export function normalizeProbeDeclaration(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['probe: object required'], error: 'probe declaration must be an object' }
  }
  const errors = []

  const args = {}
  const rawArgs = raw.args === undefined ? {} : raw.args
  if (!isPlainObject(rawArgs)) {
    errors.push('probe.args must be an object of {name: true|{...}}')
  } else {
    for (const [name, def] of Object.entries(rawArgs)) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
        errors.push(`probe.args.${name}: parameter name must match /^[A-Za-z][A-Za-z0-9_]*$/`)
        continue
      }
      if (name === 'script') {
        errors.push('probe.args.script is reserved (the probe always exposes an optional "script" rel path)')
        continue
      }
      if (def === true) {
        args[name] = { required: true, positional: true, path: false, description: `Value for ${name}.` }
      } else if (isPlainObject(def)) {
        args[name] = {
          required: def.required === true,
          positional: def.positional !== false,
          path: def.path === true,
          description: typeof def.description === 'string' && def.description.trim()
            ? def.description.trim()
            : `Value for ${name}.`,
        }
      } else {
        errors.push(`probe.args.${name}: true or object required`)
      }
    }
  }

  const reads = []
  if (!Array.isArray(raw.sandboxReads) || raw.sandboxReads.length === 0) {
    errors.push('probe.sandboxReads must be a non-empty array of workspace-relative paths')
  } else {
    for (const r of raw.sandboxReads) {
      if (typeof r !== 'string' || !r.trim()) {
        errors.push('probe.sandboxReads entries must be non-empty strings')
        continue
      }
      reads.push(toPosix(r.trim()))
    }
  }

  let outputContract = null
  const oc = raw.outputContract
  if (!isPlainObject(oc) || typeof oc.lineRegex !== 'string' || !oc.lineRegex) {
    errors.push('probe.outputContract.lineRegex (string regex) is required')
  } else {
    try {
      // 只校验可编译；运行时重新编译（spec 会进 result.json，不能带 RegExp 对象）。
      new RegExp(oc.lineRegex)
      outputContract = {
        lineRegex: oc.lineRegex,
        requireSingleLine: oc.requireSingleLine !== false,
        instruction: typeof oc.instruction === 'string' && oc.instruction.trim()
          ? oc.instruction.trim()
          : '立即用一行回答（只输出结果行，不要解释）。',
      }
    } catch (e) {
      errors.push(`probe.outputContract.lineRegex is not a valid regex: ${errText(e)}`)
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, error: errors.join('; ') }
  }
  return { ok: true, spec: { kind: 'declared', args, sandboxReads: reads, outputContract } }
}

/**
 * 声明读集的安全闸：只能读工作区内，且不得暴露任务目录（expected.txt）或工作区根。
 * 纯函数（不碰 IO），路径解析结果由调用方给出或在此按 workspaceRoot 解析。
 * @param {{sandboxReads: string[]}} spec
 * @param {{workspaceRoot: string, taskDir?: string}} opts
 * @returns {{ ok: boolean, error?: string, resolved?: string[] }}
 */
export function assertDeclaredReads(spec, { workspaceRoot, taskDir } = {}) {
  if (!spec || spec.kind !== 'declared') return { ok: true, resolved: [] }
  const root = path.resolve(workspaceRoot || process.cwd())
  const task = taskDir ? path.resolve(taskDir) : null
  const resolved = []
  for (const rel of spec.sandboxReads) {
    if (PATH_CONTROL_CHAR_RE.test(rel)) {
      return { ok: false, error: `probe.sandboxReads entry contains a control character: ${JSON.stringify(rel)}` }
    }
    const abs = path.resolve(root, rel)
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      return { ok: false, error: `probe.sandboxReads entry must stay inside the workspace: ${rel} -> ${abs}` }
    }
    if (abs === root) {
      return { ok: false, error: 'probe.sandboxReads must not expose the workspace root (expected answers live there)' }
    }
    if (task && (abs === task || abs === path.join(task, 'expected.txt') || task.startsWith(abs + path.sep))) {
      return {
        ok: false,
        error: `probe.sandboxReads must not expose the task directory (${toPosix(task)}), which contains expected.txt`,
      }
    }
    resolved.push(abs)
  }
  return { ok: true, resolved }
}

/** spec → 工具参数 JSON Schema（legacy 时与旧硬编码逐字一致）。 */
export function probeParameters(spec, { scriptRels = [] } = {}) {
  const scriptDefault = scriptRels[0] || 'scripts/summarize.js'
  if (!spec || spec.kind === 'legacy') {
    return {
      type: 'object',
      additionalProperties: false,
      properties: {
        csv: { type: 'string', description: LEGACY_CSV_DESCRIPTION },
        script: { type: 'string', description: `Optional script rel path; default ${scriptDefault}` },
      },
      required: ['csv'],
    }
  }
  const properties = {}
  const required = []
  for (const [name, def] of Object.entries(spec.args || {})) {
    properties[name] = { type: 'string', description: def.description }
    if (def.required) required.push(name)
  }
  properties.script = {
    type: 'string',
    description: `Optional script rel path (default: ${scriptDefault}).`,
  }
  const out = { type: 'object', additionalProperties: false, properties }
  if (required.length > 0) out.required = required
  return out
}

/** spec → 探针工具描述。 */
export function probeToolDescription(spec, { scriptRels = [], label = 'candidate' } = {}) {
  const scripts = scriptRels.join(', ') || 'scripts/*.js'
  if (!spec || spec.kind === 'legacy') {
    return `Deterministic probe runner (${label}): executes a candidate harness script from ${scripts} ` +
      'against a CSV file and returns its stdout. Runs under the Node permission sandbox (read-only, no child processes).'
  }
  const argNames = Object.keys(spec.args || {})
  const argText = argNames.length === 0 ? 'no arguments' : `arguments: ${argNames.join(', ')}`
  const reads = spec.sandboxReads.join(', ')
  return `Deterministic probe runner (${label}): executes a candidate harness script from ${scripts} ` +
    `(${argText}; optional script rel path) and returns its stdout. Declared read paths: ${reads}. ` +
    'Runs under the Node permission sandbox (read-only, no child processes).'
}

/** spec → 探测协议（legacy 逐字保留旧文案）。 */
export function probeProtocolLines(spec) {
  if (!spec || spec.kind === 'legacy') return LEGACY_PROBE_PROTOCOL_LINES
  const argNames = Object.keys(spec.args || {})
  const argsLine = argNames.length === 0
    ? '（不需要参数；可选 script=<相对路径>）'
    : `（参数：${argNames.map((n) => {
      const d = spec.args[n]
      return d.required ? `${n}（必填，逐字复制任务里的值）` : `${n}（可选，逐字复制任务里的值）`
    }).join('、')}）`
  return [
    'PROBE PROTOCOL（硬性，违反即本次探测失败）：',
    `1. 你只有 rsi_demo_run 一个工具可用。调用它**恰好一次**${argsLine}，不要编造参数名。`,
    `2. 拿到工具输出后，**立即**用一行回答：${spec.outputContract.instruction}。不要解释、不要复述、不要再次调用。`,
    '3. 不要读取文件、不要心算、不要尝试其它工具（它们不可用）。',
  ]
}

/** spec 的紧凑摘要（写进 result.json；不含 RegExp 对象）。 */
export function describeProbeSpec(spec) {
  if (!spec) return null
  if (spec.kind === 'legacy') return { kind: 'legacy', args: Object.keys(spec.args || {}) }
  return {
    kind: 'declared',
    args: Object.keys(spec.args || {}),
    sandboxReads: spec.sandboxReads.slice(),
    outputContract: spec.outputContract
      ? { lineRegex: spec.outputContract.lineRegex, requireSingleLine: spec.outputContract.requireSingleLine }
      : null,
  }
}

/* ------------------------------ 输出契约 ------------------------------ */

/**
 * 输出契约判定（纯函数）：把一段输出（工具 stdout / 模型最终回答）按声明正则判定。
 * 语义：默认要求**恰好一行非空文本**，且该行完全匹配 `lineRegex`。
 * @param {string} text
 * @param {{lineRegex: string, requireSingleLine?: boolean}} contract
 * @returns {{ ok: boolean, line: string, reason?: string }}
 */
export function validateOutputContract(text, contract) {
  if (!contract || typeof contract.lineRegex !== 'string') {
    return { ok: false, line: '', reason: 'no outputContract declared' }
  }
  const lines = String(text == null ? '' : text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const line = lines.length > 0 ? lines[0] : ''
  if (lines.length === 0) return { ok: false, line, reason: 'empty output' }
  let re
  try {
    re = new RegExp(contract.lineRegex)
  } catch (e) {
    return { ok: false, line, reason: `invalid lineRegex: ${errText(e)}` }
  }
  if (contract.requireSingleLine !== false && lines.length !== 1) {
    return { ok: false, line, reason: `expected exactly one non-empty line, got ${lines.length}` }
  }
  if (!re.test(line)) {
    return { ok: false, line, reason: `first line does not match ${contract.lineRegex}` }
  }
  return { ok: true, line }
}

/* ------------------------------ 任务声明加载 ------------------------------ */

/**
 * 读一个任务声明文件（`tasks-real/<id>/source.json`）。
 * 校验：taskId/来源字段 + probe 声明 + measurementWindow + baseTree.dir（可缺省）。
 * @param {string} file - 绝对路径或相对 workspaceRoot
 * @param {{ workspaceRoot: string }} opts
 * @returns {Promise<{ok:boolean, error?:string, spec?:object, taskId?:string, taskDir?:string, specPath?:string, probeSpec?:object, baseTreeDir?:string}>}
 */
export async function loadTaskSpecFile(file, { workspaceRoot } = {}) {
  const root = path.resolve(workspaceRoot || process.cwd())
  const raw = String(file == null ? '' : file)
  if (!raw.trim()) return { ok: false, error: 'task spec path is empty' }
  if (PATH_CONTROL_CHAR_RE.test(raw)) return { ok: false, error: 'task spec path contains a control character' }
  const abs = path.resolve(root, raw.replace(/\\/g, '/'))
  let text
  try {
    text = await fsp.readFile(abs, 'utf8')
  } catch (e) {
    return { ok: false, error: `task spec not found: ${abs} (${errText(e)})` }
  }
  let doc
  try {
    doc = JSON.parse(text)
  } catch (e) {
    return { ok: false, error: `task spec is not valid JSON: ${abs} (${errText(e)})` }
  }
  if (!isPlainObject(doc)) return { ok: false, error: `task spec must be a JSON object: ${abs}` }
  if (typeof doc.taskId !== 'string' || !doc.taskId.trim()) {
    return { ok: false, error: 'task spec requires a non-empty "taskId"' }
  }
  for (const field of ['source', 'measuredAt', 'method', 'doneCriteria']) {
    if (typeof doc[field] !== 'string' || !doc[field].trim()) {
      return { ok: false, error: `task spec requires a non-empty "${field}"` }
    }
  }
  const taskDir = path.dirname(abs)
  const taskId = doc.taskId.trim()

  if (!isPlainObject(doc.measurementWindow) || typeof doc.measurementWindow.until !== 'string' || !doc.measurementWindow.until) {
    return { ok: false, error: 'task spec requires "measurementWindow.until" (ISO timestamp) so the expected value cannot rot' }
  }
  const w = doc.measurementWindow
  if (Number.isNaN(Date.parse(w.until))) {
    return { ok: false, error: `measurementWindow.until is not a parseable timestamp: ${w.until}` }
  }
  // 早于窗口期望值的 run 若缺 startedAt 会被漏计 → 这里只要求字段名合法，由 recomputeWindow 决定。
  const windowField = typeof w.field === 'string' && w.field ? w.field : 'startedAt'

  const probeNorm = normalizeProbeDeclaration(doc.probe)
  if (!probeNorm.ok) return { ok: false, error: `task spec probe declaration invalid: ${probeNorm.error}` }
  const readsCheck = assertDeclaredReads(probeNorm.spec, { workspaceRoot: root, taskDir })
  if (!readsCheck.ok) return { ok: false, error: `task spec probe declaration unsafe: ${readsCheck.error}` }

  let baseTreeDir = null
  if (doc.baseTree !== undefined) {
    if (!isPlainObject(doc.baseTree) || typeof doc.baseTree.dir !== 'string' || !doc.baseTree.dir.trim()) {
      return { ok: false, error: 'task spec "baseTree" must be {"dir": "<relative dir>"} when present' }
    }
    const rel = toPosix(doc.baseTree.dir.trim())
    if (rel.startsWith('/') || rel.split('/').includes('..')) {
      return { ok: false, error: `task spec baseTree.dir must be a workspace-relative path without "..": ${rel}` }
    }
    baseTreeDir = path.resolve(taskDir, rel)
  }

  return {
    ok: true,
    spec: doc,
    taskId,
    taskDir,
    specPath: abs,
    probeSpec: probeNorm.spec,
    baseTreeDir,
    measurementWindow: { field: windowField, until: w.until, basis: w.basis || null, note: w.note || null },
  }
}

/** `<id>` / `task:<id>` → tasks-real/<id>/source.json（只读；找不到给出可用 id 列表）。 */
export async function resolveTaskRef(ref, { workspaceRoot } = {}) {
  const root = path.resolve(workspaceRoot || process.cwd())
  const raw = String(ref == null ? '' : ref).trim()
  if (!raw) return { ok: false, error: 'taskRef is empty' }
  const id = raw.startsWith('task:') ? raw.slice('task:'.length) : raw
  if (!/^[A-Za-z0-9._-]+$/.test(id)) {
    return { ok: false, error: `taskRef must be "<id>" or "task:<id>" (id: letters/digits/._-), got ${JSON.stringify(raw)}` }
  }
  const specPath = path.join(root, REAL_TASKS_ROOT, id, TASK_SPEC_FILE)
  try {
    const st = await fsp.stat(specPath)
    if (!st.isFile()) return { ok: false, error: `taskRef ${JSON.stringify(id)} does not resolve to a file: ${specPath}` }
  } catch {
    let available = []
    try {
      available = readdirSync(path.join(root, REAL_TASKS_ROOT), { withFileTypes: true })
        .filter((d) => d.isDirectory()).map((d) => d.name).sort()
    } catch { /* no tasks-real */ }
    return {
      ok: false,
      error: `unknown taskRef ${JSON.stringify(id)}: ${specPath} not found` +
        (available.length ? ` (available: ${available.join(', ')})` : ''),
    }
  }
  return loadTaskSpecFile(specPath, { workspaceRoot: root })
}

/** `<id>` / `task:<id>` / 工作区相对目录 → base harness 目录（只解析路径，不读内容）。 */
export function resolveBaseHarnessRef(ref, { workspaceRoot } = {}) {
  const root = path.resolve(workspaceRoot || process.cwd())
  const raw = String(ref == null ? '' : ref).trim()
  if (!raw) return { ok: false, error: 'baseHarnessRef is empty' }
  if (PATH_CONTROL_CHAR_RE.test(raw)) return { ok: false, error: 'baseHarnessRef contains a control character' }
  const rel = toPosix(raw)
  const looksLikePath = rel.includes('/')
  if (looksLikePath) {
    const dir = path.resolve(root, rel)
    if (dir !== root && !dir.startsWith(root + path.sep)) {
      return { ok: false, error: `baseHarnessRef must stay inside the workspace: ${raw} -> ${dir}` }
    }
    return { ok: true, dir, kind: 'explicit-ref' }
  }
  const id = rel.startsWith('task:') ? rel.slice('task:'.length) : rel
  if (!/^[A-Za-z0-9._-]+$/.test(id)) {
    return { ok: false, error: `baseHarnessRef must be "<id>", "task:<id>" or a workspace-relative dir, got ${JSON.stringify(raw)}` }
  }
  return { ok: true, dir: path.join(root, REAL_TASKS_ROOT, id, 'base-tree'), kind: 'explicit-ref' }
}

/* ------------------------------ base tree 落盘读取 ------------------------------ */

/**
 * 把一个 base harness 目录读成 `Record<rel, content>`（写域只读；深度/文件数/大小有上限）。
 * 校验 always-on 三件套 + 至少一个 `scripts/*.js`（探针会话靠它注册工具）。
 * @param {string} dir - 绝对路径或相对 workspaceRoot
 * @param {{ workspaceRoot: string }} opts
 */
export async function readBaseTreeDir(dir, { workspaceRoot } = {}) {
  const root = path.resolve(workspaceRoot || process.cwd())
  const raw = String(dir == null ? '' : dir).trim()
  if (!raw) return { ok: false, error: 'base harness dir is empty' }
  const abs = path.resolve(root, raw.replace(/\\/g, '/'))
  let st
  try {
    st = await fsp.stat(abs)
  } catch {
    return { ok: false, error: `base harness dir not found: ${abs}` }
  }
  if (!st.isDirectory()) return { ok: false, error: `base harness path is not a directory: ${abs}` }

  const tree = {}
  const files = []
  let bytes = 0
  const MAX_FILES = 200
  const MAX_BYTES = 512 * 1024
  const walk = async (current, prefix, depth) => {
    if (depth > 6) throw new Error(`base harness dir is nested too deep (${abs})`)
    const entries = await fsp.readdir(current, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      const full = path.join(current, e.name)
      if (e.isDirectory()) {
        await walk(full, rel, depth + 1)
        continue
      }
      if (!e.isFile()) continue
      if (files.length >= MAX_FILES) throw new Error(`base harness dir has more than ${MAX_FILES} files`)
      const buf = await fsp.readFile(full)
      bytes += buf.length
      if (bytes > MAX_BYTES) throw new Error(`base harness dir is larger than ${MAX_BYTES} bytes`)
      if (buf.includes(0)) throw new Error(`base harness file is binary (contains NUL): ${rel}`)
      tree[rel] = buf.toString('utf8')
      files.push(rel)
    }
  }
  try {
    await walk(abs, '', 0)
  } catch (e) {
    return { ok: false, error: `cannot read base harness dir ${abs}: ${errText(e)}` }
  }

  const missing = REQUIRED_TREE_FILES.filter((f) => !Object.prototype.hasOwnProperty.call(tree, f))
  if (missing.length > 0) {
    return { ok: false, error: `base harness dir ${abs} is missing required file(s): ${missing.join(', ')}` }
  }
  const scripts = files.filter((f) => /^scripts\/[a-z0-9_]+\.js$/.test(f))
  if (scripts.length === 0) {
    return { ok: false, error: `base harness dir ${abs} has no scripts/<name>.js (the probe would have nothing to run)` }
  }
  return { ok: true, dir: abs, tree, files, bytes, scripts }
}

/** base tree 的紧凑来源记录（进 result.json；不含文件正文）。 */
export function describeBaseTree(result) {
  if (!result || !result.ok) return null
  return { dir: result.dir, files: result.files.slice(), bytes: result.bytes }
}

/* ------------------------------ 统计窗口重算 ------------------------------ */

/**
 * 按声明窗口独立重算 rt01 的期望集合（纯读）：rsi-* run 中 startedAt <= until 且
 * status === 'budget-exceeded'，runId 字典序。窗口外的 run 永不计入（expected 不自坏）。
 * @param {string} runsRoot
 * @param {{field?: string, until: string}} window
 * @param {{readdir?: Function, readFile?: Function, exists?: Function}} [io]
 * @returns {{ok: boolean, ids: string[], error?: string, scanned?: number}}
 */
export function recomputeWindow(runsRoot, window, io = {}) {
  const readdir = io.readdir || ((p) => readdirSync(p, { withFileTypes: true }))
  const readFile = io.readFile || ((p) => readFileSync(p, 'utf8'))
  const exists = io.exists || ((p) => {
    try { statSync(p); return true } catch { return false }
  })
  const field = (window && window.field) || 'startedAt'
  const until = window && window.until
  if (!until || Number.isNaN(Date.parse(until))) {
    return { ok: false, ids: [], error: `measurementWindow.until is missing or invalid: ${JSON.stringify(until)}` }
  }
  let entries
  try {
    entries = readdir(runsRoot)
  } catch (e) {
    return { ok: false, ids: [], error: `cannot read runs root ${runsRoot}: ${errText(e)}` }
  }
  const ids = []
  let scanned = 0
  for (const d of entries) {
    const name = typeof d === 'string' ? d : d.name
    const isDir = typeof d === 'string' ? true : d.isDirectory()
    if (!isDir || !name.startsWith('rsi-')) continue
    const p = path.join(runsRoot, name, 'result.json')
    if (!exists(p)) continue
    let rec
    try {
      rec = JSON.parse(readFile(p))
    } catch {
      continue
    }
    scanned += 1
    const ts = rec && rec[field]
    if (typeof ts !== 'string' || ts > until) continue
    if (rec.status === 'budget-exceeded') ids.push(name)
  }
  ids.sort()
  return { ok: true, ids, scanned }
}

/**
 * 任务文本是否像"真实维护任务"（用于 real 模式缺 base 时的显式拒绝）。
 *
 * R13/P1-1：旧实现只拦 `tasks-real/` 与 `rt01` 字样（T2 的 A1/A2 证明：非 rt01 形状的新真实任务
 * 会**静默**拿走经验库字典序末位树 + legacy 探针面）。现在同时拦"引用 runs/ 目录"的任务——
 * 这类任务是审计 run 记录，与库里的 CSV/归一化 harness 族不同源，必须显式选 base；
 * 仍不匹配 `tasks/t01..t20` 的 CSV 任务文本（它们引用 `tasks/…/ledger.csv`，不引用 `runs/`），
 * 因此 legacy 路径行为不变。
 * @param {object|string} task
 * @returns {boolean}
 */
export function looksLikeRealTaskText(task) {
  const s = typeof task === 'string' ? task : JSON.stringify(task == null ? '' : task)
  if (/tasks-real[\\/]/i.test(s) || /\brt01\b/i.test(s)) return true
  return /(^|[^A-Za-z0-9_])runs[\\/]/i.test(s)
}
