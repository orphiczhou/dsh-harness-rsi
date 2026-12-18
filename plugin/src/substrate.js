// plugin/src/substrate.js — DSH 侧 materialise / execute / release
// 依据 docs/30-interface.md §4 + docs/20-api-facts.md 的实测事实：
//   - ctx.agents.create({ sessionId, agentOptions, setup }) → { agent, dispose }
//   - setup(agentCtx, agent) 在 agent 发布前执行；agentCtx.tools.register / agentCtx.systemPrompt.section 可用
//   - PromptSection = { name, order, text }（order 必须是有限数字）
//   - agent.followup / whenIdle / cancel / send 为 function
// 设计：每个候选会话=独立 session（一候选一 session）；候选树落盘到 runs/_sessions/<sid>/harness 供确定性探针执行。
import crypto from 'node:crypto'
import { promises as fsp, existsSync } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { readTrajectory, normalizeEvent, eventsFromSessionFile } from './trajectory.js'
import { normalizeTaskPaths, inspectProbePath, PATH_CONTROL_CHAR_RE, describeControlChar } from './paths.js'
import {
  probeParameters,
  probeProtocolLines,
  probeToolDescription,
} from './task-spec.js'

export const SUBSTRATE_VERSION = '1.0'

const DEFAULTS = {
  runsDir: 'runs',
  workspaceRoot: null,
  demo: { enabled: true },
  agentOptions: undefined,
  timeoutMs: 300000,
  probeToolName: 'rsi_demo_run',
  probeRestrictTools: true,
  editorRestrictTools: true,
  maxModelCallsPerSession: 2,
}

let cfg = { ...DEFAULTS, demo: { ...DEFAULTS.demo } }

/* ------------------- 轨迹判定 / 记账（可单测的纯函数） ------------------- */
//
// R5/P0-3：base 探测的"成功"不能只看有没有 `[OBSERVATION]`。历史真模 run
// （runs/rsi-20261022115246-2）的 base 轨迹里观测内容是 `Error: ENOENT ...`，
// 却被 `ok = hasObs` 判成成功，于是环拿一个"没有业务值"的基线继续跑。
// 这里把工具错误观测单独抽出来：探测/编辑器会话的 ok 必须同时满足
// "有观测（或编辑器有正文）" **且** "轨迹里没有工具错误"。
const TOOL_ERROR_MARKERS = /\bENOENT\b|\bEACCES\b|\bEPERM\b|\bEISDIR\b|\bENOTDIR\b|\bECONNREFUSED\b|\bETIMEDOUT\b|Error:\s|\bexit=[1-9]\d*\b|probe error:/i

// R7/P0：工具错误分类——"本会话禁用的工具被 guard 拒绝"是**我们自己的沙箱策略**，
// 不是任务的真实工具失败。编辑器（acceptTextOnly）会话里模型可能去尝试 scoped 工具
// （如 agent-team 的 list_agents），guard 正确拒绝；这不该让整轮 RSI 失败。
// 真实失败（ENOENT / Error: / 非零退出…）仍属 fatal（base 探测尤其必须保持 fatal）。
const SANDBOX_DENIAL_RE = /harness-rsi sandbox:\s*tool\s+"[^"]*"\s+is not allowed in this session/i

/** 单条工具错误 → 'sandbox-denial' | 'fatal'（纯函数）。 */
export function classifyToolError(text) {
  return SANDBOX_DENIAL_RE.test(String(text == null ? '' : text)) ? 'sandbox-denial' : 'fatal'
}

/**
 * 工具错误分类（纯函数）：把 detectToolErrors 的输出分成 fatal / sandboxDenials。
 * @param {string[]} toolErrors
 * @returns {{ total: number, fatal: string[], sandboxDenials: string[] }}
 */
export function classifyToolErrors(toolErrors) {
  const fatal = []
  const sandboxDenials = []
  for (const e of Array.isArray(toolErrors) ? toolErrors : []) {
    if (classifyToolError(e) === 'sandbox-denial') sandboxDenials.push(e)
    else fatal.push(e)
  }
  return { total: fatal.length + sandboxDenials.length, fatal, sandboxDenials }
}

/**
 * 从统一文法轨迹中提取"工具错误"证据（纯函数；不读 IO）。
 * 返回出错块的首行截断列表（最多 max 条），空数组 = 未发现工具错误。
 *
 * 解析按**块**而不是按行：`[OBSERVATION]` 的正文可能跨行（例如 node 的
 * `node:fs:483 ...` 堆栈 + 下一行 `Error: ENOENT ...`），按行扫描会漏掉。
 * @param {string} trajectory
 * @param {{ max?: number }} [opts]
 * @returns {string[]}
 */
export function detectToolErrors(trajectory, opts = {}) {
  const max = Number.isFinite(opts.max) ? opts.max : 10
  const out = []
  let current = null
  const flush = () => {
    if (!current) return
    const body = current.body.trim()
    if (current.kind === 'error' && body) {
      out.push(truncateText(body, 500))
    } else if (current.kind === 'observation' && body && TOOL_ERROR_MARKERS.test(body)) {
      out.push(truncateText(body, 500))
    }
    current = null
  }
  for (const raw of String(trajectory || '').split(/\r?\n/)) {
    const m = /^\s*\[(OBSERVATION|ERROR|ACTION|META)\]\s?([\s\S]*)$/.exec(raw)
    if (m) {
      flush()
      current = { kind: m[1].toLowerCase(), body: m[2] || '' }
    } else if (current) {
      current.body += '\n' + raw
    }
  }
  flush()
  return out.slice(0, max)
}

/**
 * 汇总 assistant/message 事件（纯函数）：调用数 / tokens / 候选正文。
 * R13/P1-3：额外返回 `perCall`——每次模型调用（assistant/message 事件）的 tokens（宿主未给 usage 时 null），
 * 供 provider 请求级账本逐调用记录；既有字段语义不变。
 * @param {any[]} events
 * @returns {{ modelCalls: number, tokens: number, perCall: Array<number|null>, lastText: string, bestText: string, bestHasBrace: boolean }}
 */
export function summarizeAssistantEvents(events) {
  let modelCalls = 0
  let tokens = 0
  /** @type {Array<number|null>} */
  const perCall = []
  let lastText = ''
  let bestText = ''
  let bestHasBrace = false
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || ev.type !== 'assistant/message') continue
    modelCalls += 1
    const d = ev.data || {}
    const u = d.usage || d.message?.usage
    let callTokens = null
    if (u && Number.isFinite(u.totalTokens)) callTokens = u.totalTokens
    else if (u && Number.isFinite(u.outputTokens) && Number.isFinite(u.inputTokens)) callTokens = u.outputTokens + u.inputTokens
    if (callTokens !== null) tokens += callTokens
    perCall.push(callTokens)
    const n = normalizeEvent(ev)
    if (!n || n.kind !== 'assistant-text' || !n.text) continue
    lastText = n.text
    const hasBrace = n.text.includes('{')
    if (hasBrace && (!bestHasBrace || n.text.length > bestText.length)) {
      bestText = n.text
      bestHasBrace = true
    }
  }
  return { modelCalls, tokens, perCall, lastText, bestText, bestHasBrace }
}

/**
 * 在多来源（sessionQuery 投影 / session JSONL 兜底）里挑编辑器正文（纯函数）。
 * acceptTextOnly 时优先"含 `{` 的最长文本"（JSON 契约），否则取最新来源的正文。
 * @param {Array<object|null>} summaries - summarizeAssistantEvents 的结果；靠后的来源更新（file 兜底在后）
 * @param {boolean} acceptTextOnly
 */
export function pickAssistantText(summaries, acceptTextOnly = false) {
  const list = (Array.isArray(summaries) ? summaries : []).filter(Boolean)
  if (acceptTextOnly) {
    const braces = list
      .filter((s) => s.bestHasBrace && s.bestText)
      .map((s) => s.bestText)
      .sort((a, b) => b.length - a.length)
    if (braces.length > 0) return braces[0]
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const text = list[i].lastText
    if (text && String(text).trim().length > 0) return text
  }
  return ''
}

function truncateText(s, n) {
  const t = String(s == null ? '' : s)
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/** 由 index.js / 测试注入配置（演示模式开关、默认模型、runs 根目录、显式工作区根）。 */
export function configureSubstrate(partial = {}) {
  cfg = {
    ...cfg,
    ...partial,
    demo: { ...cfg.demo, ...(partial.demo || {}) },
  }
  return cfg
}

export function substrateConfig() {
  return { ...cfg, demo: { ...cfg.demo } }
}

/**
 * 基准工作目录：desktop host 进程的 cwd 是 profile 目录，必须用显式 workspaceRoot
 * 作为会话 cwd / 相对路径解析 / 脚本沙箱的根（否则探测会话里相对路径全部 ENOENT）。
 */
function baseCwd() {
  try {
    return path.resolve(cfg.workspaceRoot || process.cwd())
  } catch {
    return process.cwd()
  }
}

/** 把候选树写到磁盘（run 级隔离目录），返回绝对路径。 */
export async function writeHarnessTree(dir, tree) {
  await fsp.mkdir(dir, { recursive: true })
  for (const rel of Object.keys(tree || {}).sort()) {
    const safe = String(rel).replace(/\\/g, '/')
    if (safe.includes('..') || safe.startsWith('/')) throw new Error(`unsafe harness path: ${rel}`)
    const dest = path.join(dir, safe)
    await fsp.mkdir(path.dirname(dest), { recursive: true })
    await fsp.writeFile(dest, String(tree[rel] ?? ''), 'utf8')
  }
  return dir
}

/**
 * 确定性探针工具：只执行候选树自带的 C7 脚本（G1 mock 用；由 cfg.demo.enabled 控制）。
 * 导出以便单测直接调用 execute（R6/P0-1 路径回归：控制字符拒绝 / 反斜杠规范化 / existsSync 快失败）。
 *
 * R10：探针面由 `probeSpec` 参数化——
 *   - 缺省 / `kind:'legacy'`：保持旧行为（必填 `csv`、沙箱只读 harnessDir+csv、`Total:` 协议）；
 *     这是 t01–t20 与 G1/G2 夹具的路径，**逐字节不变**。
 *   - `kind:'declared'`：参数、读集、输出契约来自任务声明（`tasks-real/<id>/source.json#probe`）。
 *     参数 schema 由 `probeParameters` 生成；沙箱读集 = harnessDir + 声明的 sandboxReads（工作区相对）。
 */
export function createProbeTool({ harnessDir, tree, label, probeSpec } = {}) {
  const scriptRels = Object.keys(tree || {}).filter((rel) => /^scripts\/[a-z0-9_]+\.js$/.test(rel))
  const declared = probeSpec && probeSpec.kind === 'declared' ? probeSpec : null
  const probePathDebug = path.join(path.dirname(harnessDir), 'probe-path.json')
  const recordPathCheck = (check) => {
    // 诊断落盘（best-effort）：无论成功/拒绝都留一条可复核记录，避免"成功了但不知道路径被改过"。
    try {
      const doc = {
        check,
        original: check && check.original,
        resolved: check && check.path,
        normalized: !!(check && check.normalized),
        ok: !!(check && check.ok),
        code: (check && check.code) || null,
        didYouMean: (check && check.didYouMean) || null,
      }
      return fsp.writeFile(probePathDebug, JSON.stringify(doc, null, 2), 'utf8')
    } catch { return Promise.resolve() }
  }
  return {
    name: cfg.probeToolName,
    description: probeToolDescription(probeSpec, { scriptRels, label }),
    parameters: probeParameters(probeSpec, { scriptRels }),
    output: { schema: { type: 'string' }, render: (_a, value) => [{ type: 'text', text: String(value) }] },
    async execute(args) {
      if (declared) return executeDeclaredProbe(args)
      const rel = args && args.script ? String(args.script) : (scriptRels[0] || 'scripts/summarize.js')
      if (rel.includes('..') || rel.startsWith('/') || rel.startsWith('\\')) {
        return `probe error: illegal script path ${JSON.stringify(rel)}`
      }
      // R6/P0-1：探针入口的路径校验/规范化（控制字符 → 显式拒绝；反斜杠 → 正斜杠；
      // 文件不存在 → spawn 前快速失败并给可复核诊断，不再把 ENOENT 留给脚本进程）。
      const check = inspectProbePath(args && args.csv, { cwd: baseCwd() })
      await recordPathCheck(check)
      if (!check.ok) return check.error
      const scriptPath = path.join(harnessDir, rel)
      const csv = check.path
      const result = await runNode([scriptPath, csv], cfg.demo.timeoutMs || 15000, { sandboxReads: [harnessDir, csv] })
      return result.stdout || result.stderr || `(no output; exit=${result.code})`
    },
  }

  /**
   * 声明制探针执行（R10）：参数名/必填/读集全部来自声明，不写死 csv。
   * 校验顺序：未知参数 → 脚本路径 → 必填参数 → 参数控制字符 → 声明读集存在性 → spawn。
   */
  async function executeDeclaredProbe(args) {
    const input = args && typeof args === 'object' ? args : {}
    const declaredNames = Object.keys(declared.args || {})
    const allowed = new Set(['script', ...declaredNames])
    for (const name of Object.keys(input)) {
      if (!allowed.has(name)) {
        return `probe error: unknown parameter ${JSON.stringify(name)} ` +
          `(declared parameters: ${declaredNames.length ? declaredNames.join(', ') : 'none'}; optional script)`
      }
    }
    const rel = input.script ? String(input.script) : (scriptRels[0] || '')
    if (!rel) return 'probe error: no scripts/<name>.js found in this harness tree'
    if (rel.includes('..') || rel.startsWith('/') || rel.startsWith('\\') || path.isAbsolute(rel)) {
      return `probe error: illegal script path ${JSON.stringify(rel)}`
    }
    const scriptPath = path.join(harnessDir, rel)
    if (!existsSync(scriptPath)) return `probe error: script not found: ${rel} (harness dir ${harnessDir})`

    // 位置参数按声明顺序（与旧 csv 传递方式一致）；path:true 的参数过路径校验。
    const positional = []
    for (const name of declaredNames) {
      const def = declared.args[name]
      const raw = input[name]
      if (raw === undefined || raw === null || raw === '') {
        if (def.required) {
          return `probe error: missing required parameter ${JSON.stringify(name)} (${def.description})`
        }
        continue
      }
      const value = String(raw)
      const ctrl = PATH_CONTROL_CHAR_RE.exec(value)
      if (ctrl) {
        const desc = describeControlChar(ctrl[0].charCodeAt(0))
        return `probe error: parameter "${name}" contains control character ${desc} at index ${ctrl.index} — ` +
          'Windows backslash paths inside JSON strings are escapes (`\\t` becomes TAB). ' +
          "Use forward slashes ('/') and copy the value byte-for-byte from the task."
      }
      if (def.path) {
        const check = inspectProbePath(value, { cwd: baseCwd() })
        await recordPathCheck(check)
        if (!check.ok) return check.error
        positional.push(check.path)
      } else {
        positional.push(value)
      }
    }

    // 声明读集：不存在 → spawn 前显式失败（不把 ENOENT 留给脚本进程）。
    const reads = []
    for (const relRead of declared.sandboxReads) {
      const abs = path.resolve(baseCwd(), relRead)
      if (!existsSync(abs)) {
        return `probe error: declared sandbox read path not found: ${abs} (probe.sandboxReads=${JSON.stringify(declared.sandboxReads)})`
      }
      reads.push(abs)
    }
    const result = await runNode([scriptPath, ...positional], cfg.demo.timeoutMs || 15000, {
      sandboxReads: [harnessDir, ...reads],
    })
    return result.stdout || result.stderr || `(no output; exit=${result.code})`
  }
}

/**
 * 执行层工具闸：只允许 allowName 一个工具（allowName=null 表示全禁）。
 * 用于补 restrict 的盲区：scoped 注册的工具不受全局 restrict 影响。
 */
function installToolGuard(agentCtx, allowName) {
  try {
    if (!agentCtx || !agentCtx.tools || typeof agentCtx.tools.guard !== 'function') return false
    agentCtx.tools.guard((exec) => {
      const name = exec && exec.name
      if (allowName && name === allowName) return undefined
      return `harness-rsi sandbox: tool "${name}" is not allowed in this session`
    })
    return true
  } catch {
    return false
  }
}

/**
 * 探测会话可见性收窄：allow(探针) 在 scoped 注册下不被接受（restrict 只认全局工具名），
 * 因此回退为 deny(已知全局工具) —— 从报错信息里解析 known global tools 列表自适应各 profile。
 */
function restrictProbeTools(agentCtx, probeToolName, warnings) {
  try {
    const dispose = agentCtx.tools.restrict({ allow: [probeToolName] })
    if (typeof dispose === 'function') return true
    return true
  } catch (e) {
    const msg = String(e && e.message ? e.message : e)
    const km = msg.match(/known global tools:\s*(.*)$/s)
    if (!km) {
      warnings.push(`tools.restrict(probe) unavailable: ${msg.slice(0, 200)}`)
      return false
    }
    const known = km[1].split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean)
    const deny = known.filter((n) => n !== probeToolName)
    if (deny.length === 0) return false
    try {
      const dispose = agentCtx.tools.restrict({ deny })
      if (typeof dispose === 'function') return true
      return true
    } catch (e2) {
      warnings.push(`tools.restrict(probe deny=${deny.length}) unavailable: ${errText(e2).slice(0, 200)}`)
      return false
    }
  }
}

/**
 * 读集归一化（R11/P0）：去重 → 剔除被其它条目覆盖的子孙 → 父在前。
 *
 * 为什么（A7 六组最小复现，见 `docs/00-runlog.md` §R11）：运行期
 * `harnessDir = <workspace>/runs/_sessions/<sid>/harness` 是 rt01 声明读根 `runs/` 的**子孙**，
 * 而旧代码按 `[harnessDir, ...reads]` 顺序生成 `--allow-fs-read=<child>` 再 `--allow-fs-read=<parent>`。
 * Node 24 的权限模型在「子条目在前、父条目在后」时**丢失父授权** → base 脚本 `readdirSync(runs)`
 * `ERR_ACCESS_DENIED`（真实 run `rsi-20261022144129-1` 即此）。父在内层条目之前（或只给父）时
 * `runs/` 与其全部子孙可读。因此归一化为「父先子后」并剔除已被父覆盖的子条目。
 *
 * 约束：只调整**顺序/覆盖**，绝不新增条目——声明外路径仍不可读（授权语义不变）。
 * 纯函数（不碰 IO，不做存在性检查）。
 *
 * @param {string[]} reads - 绝对路径或相对 cwd 的路径
 * @param {{cwd?: string}} [opts]
 * @returns {string[]} 绝对路径，父在前、无重复、无被覆盖的子孙
 */
export function normalizeSandboxReads(reads, opts = {}) {
  const root = path.resolve(opts.cwd || baseCwd())
  const normKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const order = []
  const seen = new Set()
  for (const raw of Array.isArray(reads) ? reads : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const abs = path.resolve(root, raw)
    const key = normKey(abs)
    if (seen.has(key)) continue
    seen.add(key)
    order.push(abs)
  }
  // 孙/子条目：相对某个候选父的路径既非空、也不以 ".." 开头（跨盘/不在其内）。
  const coveredBy = (child, parent) => {
    if (normKey(child) === normKey(parent)) return false
    const rel = path.relative(parent, child)
    if (!rel) return false
    const first = rel.split(path.sep)[0]
    return first !== '..' && !path.isAbsolute(rel)
  }
  const kept = order.filter((cand) => !order.some((other) => coveredBy(cand, other)))
  const depth = (p) => p.split(path.sep).filter(Boolean).length
  const firstSeen = new Map(order.map((p, i) => [p, i]))
  kept.sort((a, b) => (depth(a) - depth(b)) || (firstSeen.get(a) - firstSeen.get(b)))
  return kept
}

/**
 * 归一化后的 Node 权限 argv 前缀（父先子后）。`sandboxReads` 为空 → 只有 `--permission`
 * （即：任何读都被拒），与旧行为一致。纯函数，便于单测钉住 flag 顺序。
 * @param {string[]} sandboxReads
 * @param {{cwd?: string}} [opts]
 * @returns {string[]}
 */
export function permissionArgs(sandboxReads, opts = {}) {
  const args = ['--permission']
  for (const p of normalizeSandboxReads(sandboxReads, opts)) args.push(`--allow-fs-read=${p}`)
  return args
}

/**
 * 候选脚本执行沙箱：Node 24 permission model（只允许读 harness 目录与任务 csv / 声明读集，禁写/禁子进程）。
 * R11/P0：读集先归一化（去重/去嵌套/父先子后），避免「子条目在前」丢失父授权。
 */
function runNode(argv, timeoutMs, { sandboxReads = [] } = {}) {
  const nodeArgs = []
  if (process.env.RSI_PROBE_NO_PERMISSION !== '1') {
    nodeArgs.push(...permissionArgs(sandboxReads, { cwd: baseCwd() }))
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(process.execPath, [...nodeArgs, ...argv], { cwd: baseCwd(), windowsHide: true })
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try { child.kill() } catch { /* noop */ }
        resolve({ code: -1, stdout, stderr: stderr + '\n[timeout]' })
      }
    }, Math.max(1000, timeoutMs))
    child.stdout?.on('data', (d) => { stdout += d.toString() })
    child.stderr?.on('data', (d) => { stderr += d.toString() })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: -2, stdout, stderr: String(e && e.message ? e.message : e) })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * 为一个候选 harness 建独立会话，并在 setup 内注册该候选的 prompt sections + 探针工具。
 * @returns {Promise<{ sessionId: string, agent: any, harnessDir: string, label: string, errors: string[], warnings: string[], applyCount: number, undo: () => Promise<void>, dispose: () => Promise<void> }>}
 */
export async function materialize(ctx, { tree, label, runId, sessionId, agentOptions, probeSpec } = {}) {
  if (!ctx || !ctx.agents || typeof ctx.agents.create !== 'function') {
    throw new Error('materialize: ctx.agents.create unavailable')
  }
  const sid = sessionId || crypto.randomUUID()
  const lbl = label || 'candidate'
  const runsRoot = path.resolve(baseCwd(), cfg.runsDir || 'runs')
  const harnessDir = path.join(runsRoot, '_sessions', `${sid.slice(0, 8)}-${lbl}`, 'harness')
  await writeHarnessTree(harnessDir, tree || {})

  const errors = []
  const warnings = []
  let applyCount = 0
  let probeRestricted = false
  const markers = [
    `[[HARNESS_DIR=${harnessDir.replace(/\\/g, '/')}]]`,
    `[[HARNESS_LABEL=${lbl}]]`,
    `[[RUN_ID=${runId || ''}]]`,
  ]
  const sections = [
    ['C1', 'systemprompt.md', 100],
    ['C2', 'guardrails.md', 110],
    ['C3', 'LongTermMEMORY.md', 120],
    ['C4', 'tool_descriptions/tool_guidance.md', 130],
  ]
  const modelOpt = agentOptions || cfg.agentOptions || defaultAgentOptions(ctx) || undefined
  const debugDir = path.dirname(harnessDir)
  const debug = { sessions: sid, label: lbl, applyCount: 0, errors, warnings, agentKeys: null, followup: null, whenIdle: null, setupCalled: false, modelOpt, probeSpecKind: probeSpec ? probeSpec.kind : null }
  const skipSections = process.env.RSI_PROBE_MINIMAL === '1'
  const skipProbeTool = process.env.RSI_PROBE_NO_TOOL === '1'
  // 只有真正携带 C7 脚本的候选树才是"探测会话"；编辑器/无脚本树不注册探针工具、不收窄工具面。
  const hasScripts = Object.keys(tree || {}).some((rel) => /^scripts\/[a-z0-9_]+\.js$/.test(rel))
  // 关键：agents.create 的会话必须有 provider/model（否则 system prompt 的 {{model}} 变量无值，
  // 表现为 turn/end error: prompt variable "{{model}}" has no value）以及 preset/cwd 元数据。
  const presetId = process.env.RSI_AGENT_PRESET || 'standard'
  const meta = { cwd: baseCwd(), agentPreset: presetId }

  let created
  try {
    created = await ctx.agents.create({
      sessionId: sid,
      ...(modelOpt ? { agentOptions: modelOpt } : {}),
      meta,
      setup(agentCtx) {
        debug.setupCalled = true
        debug.agentCtxKeys = Object.keys(agentCtx || {})
        if (!skipSections) {
          for (const [id, rel, order] of sections) {
            const text = typeof (tree || {})[rel] === 'string' ? tree[rel] : ''
            if (!text.trim()) continue
            try {
              const dispose = agentCtx.systemPrompt.section({ name: `rsi:${id.toLowerCase()}`, order, text })
              if (typeof dispose === 'function') applyCount += 1
              else applyCount += 1
            } catch (e) {
              errors.push(`section ${id} (${rel}): ${errText(e)}`)
            }
          }
          try {
            agentCtx.systemPrompt.section({ name: 'rsi:runtime-markers', order: 900, text: markers.join('\n') })
            applyCount += 1
          } catch (e) {
            errors.push(`section runtime-markers: ${errText(e)}`)
          }
        }
        if (cfg.demo && cfg.demo.enabled && !skipProbeTool && hasScripts) {
          try {
            agentCtx.tools.register(createProbeTool({ harnessDir, tree: tree || {}, label: lbl, probeSpec }))
            applyCount += 1
            // 关键：探测会话只暴露确定性探针工具，杜绝真实模型在 probe 里 read/glob/pwsh 乱跑
            // （G2 首跑教训：8 次模型调用预算被"找脚本"烧穿，见 docs/00-runlog.md R2.1）。
            if (cfg.probeRestrictTools !== false) {
              probeRestricted = restrictProbeTools(agentCtx, cfg.probeToolName, warnings)
            }
            // 第二道闸：restrict 只遮全局工具，scoped 工具（如 agent-team 的 spawn_teammate）不被遮；
            // 用 tool guard 在**执行层**硬拒绝探针会话里除探针工具外的一切调用。
            if (installToolGuard(agentCtx, cfg.probeToolName)) applyCount += 1
          } catch (e) {
            errors.push(`probe tool: ${errText(e)}`)
          }
        } else if (cfg.editorRestrictTools !== false && !hasScripts && !skipProbeTool) {
          // 编辑器/无脚本会话：屏蔽全部全局工具（否则真实模型会去 read/glob/pwsh 找上下文并烧穿预算）。
          const restricted = restrictProbeTools(agentCtx, '__no_such_scoped_tool__', warnings)
          if (restricted) applyCount += 1
          if (installToolGuard(agentCtx, null)) applyCount += 1
        }
        const skillRels = Object.keys(tree || {}).filter((rel) => /^skills\/[^/]+\/SKILL\.md$/.test(rel))
        for (const rel of skillRels) {
          const skillName = skillNameFromRel(rel)
          const { description, content } = splitSkillFrontmatter(String((tree || {})[rel] ?? ''))
          try {
            if (agentCtx.skills && typeof agentCtx.skills.register === 'function') {
              agentCtx.skills.register({ name: skillName, description, source: 'runtime', content })
              applyCount += 1
            } else {
              warnings.push(`skills service unavailable in setup scope — skill '${skillName}' not registered`)
            }
          } catch (e) {
            errors.push(`skill ${rel}: ${errText(e)}`)
          }
        }
      },
    })
  } catch (e) {
    throw new Error(`materialize: agents.create failed: ${errText(e)}`)
  }
  debug.agentKeys = created ? Object.keys(created) : []
  if (created && created.agent) {
    debug.followup = typeof created.agent.followup
    debug.whenIdle = typeof created.agent.whenIdle
    debug.cancel = typeof created.agent.cancel
  }
  try {
    await fsp.mkdir(debugDir, { recursive: true })
    await fsp.writeFile(path.join(debugDir, 'materialize-debug.json'), JSON.stringify(debug, null, 2), 'utf8')
  } catch { /* best effort */ }

  const agent = created && (created.agent || created.handle || created)
  const dispose = async () => {
    try { if (created && typeof created.dispose === 'function') await created.dispose() } catch { /* noop */ }
  }
  return {
    sessionId: sid,
    agent,
    harnessDir,
    label: lbl,
    errors,
    warnings,
    applyCount,
    probeRestricted,
    probeSpec: probeSpec || null,
    modelOpt,
    undo: dispose,
    dispose,
  }
}

/**
 * 解析会话内 model-call cap（纯函数，便于单测）：
 *   - 显式 `maxModelCalls` 优先（probe/proposer 现在传"本会话剩余额度"）；
 *   - 未传时回退 `cfg.maxModelCallsPerSession`（历史默认 2，最后兜底 3）。
 * 语义与修复前完全一致（未传 budget 的调用路径行为不变）。
 */
export function resolveSessionCallCap(maxModelCalls) {
  return Number.isFinite(maxModelCalls)
    ? maxModelCalls
    : (Number.isFinite(cfg.maxModelCallsPerSession) ? cfg.maxModelCallsPerSession : 3)
}

/**
 * 跑一轮 rollout：followup(task) → whenIdle()（带硬超时）→ 读轨迹。
 *
 * 所有会话类型（base 探测 / 候选探测 / proposer 编辑器）都走这里，因此下面的
 * `maxModelCalls` 轮询 cap 对**所有会话**生效：会话内 assistant/message 数超过 cap
 * 立即 agent.cancel()，是预算红线的会话内硬停兜底（跨会话累计由 probe/proposer 记账）。
 * 注意：tokens 的 usage 只有在会话结束后才可得，本函数**无法**在会话内按 token 取消。
 * @returns {Promise<{ ok: boolean, error?: string, trajectory: string, trajectoryMeta?: object, deliverable?: object, usage: object }>}
 */
export async function execute(ctx, materialized, { task, timeoutMs, budget, label, acceptTextOnly = false, maxModelCalls } = {}) {
  const t0 = Date.now()
  const timeout = Number.isFinite(timeoutMs) ? timeoutMs : Number.isFinite(cfg.timeoutMs) ? cfg.timeoutMs : 300000
  const agent = materialized && materialized.agent
  if (!agent || typeof agent.followup !== 'function') {
    return { ok: false, error: 'execute: agent.followup unavailable', trajectory: '', usage: { modelCalls: 0, tokens: 0, elapsedMs: 0 } }
  }
  // R6/P0-1：任务文本里的 Windows 反斜杠绝对路径一律转正斜杠再交给模型。
  // 反斜杠在 JSON 字符串里是转义引导符（`\t` = TAB），3/3 次真模 run 都因此把 `tasks\t01`
  // 写成 `tasks\01` → ENOENT。正斜杠不是转义字符，模型逐字复制即安全。
  let promptText = normalizeTaskPaths(normalizeTaskPrompt(task))
  if (materialized && materialized.probeRestricted) {
    // 探测协议：R10 起由 probeSpec 提供（缺省 = legacy `Total:` 文案，与 R9 逐字一致；
    // rt01 等真实任务用声明制的 `Count: <n> runIds=...` 契约，见 plugin/src/task-spec.js）。
    const protocolLines = probeProtocolLines(materialized.probeSpec || null)
    promptText += ['', '', ...protocolLines].join('\n')
  }
  const prompt = makeUserMessage(promptText)
  let timedOut = false
  let runError
  // 硬上限：轮询会话事件，assistant/message 数超过 cap 立即 cancel（预算红线兜底）。
  // cap 来源见 resolveSessionCallCap：probe/proposer 传"剩余额度"，未传走配置默认值。
  const cap = resolveSessionCallCap(maxModelCalls)
  let capped = false
  let watchBusy = false
  const watcher = setInterval(async () => {
    if (watchBusy || capped) return
    watchBusy = true
    try {
      const evs = await eventsFromSessionFile(materialized.sessionId)
      const n = evs.filter((e) => e && e.type === 'assistant/message').length
      if (n > cap) {
        capped = true
        try { agent.cancel && agent.cancel({ kind: 'user' }) } catch { /* noop */ }
      }
    } catch { /* session file not ready yet */ } finally {
      watchBusy = false
    }
  }, 1200)
  try {
    await withTimeout((async () => {
      agent.followup(prompt)
      if (typeof agent.whenIdle === 'function') await agent.whenIdle()
    })(), timeout, () => {
      timedOut = true
      try { agent.cancel && agent.cancel({ kind: 'user' }) } catch { /* noop */ }
    })
  } catch (e) {
    runError = errText(e)
  } finally {
    clearInterval(watcher)
  }

  let trajectory = ''
  let trajectoryMeta = {}
  let rawEvents = []
  try {
    const tr = await readTrajectory(ctx, { sessionId: materialized.sessionId })
    trajectory = tr.text
    trajectoryMeta = { source: tr.source, stats: tr.stats, error: tr.error }
    if (Array.isArray(tr.raw)) rawEvents = tr.raw
  } catch (e) {
    trajectoryMeta = { source: 'failed', error: errText(e) }
  }

  // 记账：assistant/message 事件数 ≈ 模型调用次数；usage.totalTokens 求和（若有）。
  // R5/P1-2：sessionQuery 的投影事件在超时/cancel 时可能拿不到 assistant 正文与 usage，
  // 而 session JSONL 的落盘有 flush 时序差 → 兜底读文件最多重试 3 次（60/120ms 间隔），
  // 不再"读一次拿不到就当 0"。execute-debug 里的 eventTypes 复用同一次读取，避免二次时序差。
  const rawSummary = summarizeAssistantEvents(rawEvents)
  let fileEvents = []
  let fileSummary = null
  const needFile = acceptTextOnly || rawSummary.modelCalls === 0 || rawSummary.lastText.trim().length === 0
  if (needFile) {
    const attempts = (timedOut || acceptTextOnly) ? 3 : 1
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        fileEvents = await eventsFromSessionFile(materialized.sessionId)
      } catch {
        fileEvents = []
      }
      fileSummary = summarizeAssistantEvents(fileEvents)
      if (fileSummary.modelCalls > 0) break
      if (attempt < attempts - 1) await delay(60 * (attempt + 1))
    }
  }
  let modelCalls = Math.max(rawSummary.modelCalls, fileSummary ? fileSummary.modelCalls : 0)
  let tokens = Math.max(rawSummary.tokens, fileSummary ? fileSummary.tokens : 0)
  const assistantText = pickAssistantText([rawSummary, fileSummary], acceptTextOnly)
  // R13/P1-3：每调用 tokens（来自 assistant/message 事件）随 usage 透传；宿主未暴露时不传（不编造）。
  const richerSummary = (fileSummary && fileSummary.modelCalls > rawSummary.modelCalls) ? fileSummary : rawSummary
  const perCallTokens = Array.isArray(richerSummary.perCall) ? richerSummary.perCall : []
  // 保守记账（R5/P1-2）：会话超时说明 followup 已发出，至少消耗 1 次模型调用。
  // 若事件与 JSONL 都读不到（cancel 时投影缺失），宁可记 1 也不漏记——预算红线方向是宁多勿少。
  let conservativeCall = false
  if (modelCalls === 0 && timedOut) {
    modelCalls = 1
    conservativeCall = true
  }
  // mock provider 的会话不计真实模型调用（G1 判据 9：modelCalls 必须为 0）。
  let mockCalls = 0
  if (materialized && materialized.modelOpt && materialized.modelOpt.provider === 'mock') {
    mockCalls = modelCalls
    modelCalls = 0
    tokens = 0
  }
  const usage = {
    modelCalls,
    tokens,
    elapsedMs: Date.now() - t0,
    ...(modelCalls > 0 && perCallTokens.length === modelCalls ? { calls: perCallTokens } : {}),
    ...(conservativeCall ? { conservativeCall: true } : {}),
    ...(mockCalls ? { mockCalls } : {}),
  }
  // 工具错误观测（R5/P0-3）：`ok` 不能只看有没有 `[OBSERVATION]`——ENOENT / Error: / 非零退出
  // 的观测说明探测事实上失败（历史 run 判据 1 的误判点）。
  const toolErrors = detectToolErrors(trajectory)
  const toolErrorClasses = classifyToolErrors(toolErrors)
  // R7/P0：acceptTextOnly（编辑器）会话里，**只**由 guard 拒绝构成的工具错误不是任务失败：
  // 模型尝试了本会话禁用的工具（例如 list_agents），沙箱正确拒绝；只要已有可用正文，
  // 就降级为 evidence 并让 proposer 继续解析候选。真实工具失败/超时/进程错误仍然 fatal。
  const editorTextUsable = acceptTextOnly && String(assistantText || '').trim().length > 0
  const sandboxDenialOnly = toolErrors.length > 0 && toolErrorClasses.fatal.length === 0
  const downgradedToolErrors = acceptTextOnly && sandboxDenialOnly && editorTextUsable
  // 诊断：把 execute 观测写进 run 目录（fail-open，best effort）
  try {
    await fsp.writeFile(
      path.join(path.dirname(materialized.harnessDir), 'execute-debug.json'),
      JSON.stringify({
        sessionId: materialized.sessionId,
        timedOut,
        capped,
        cap,
        runError,
        trajectoryMeta,
        eventTypes: fileEvents.map((e) => e && e.type),
        usage,
        toolErrors,
        toolErrorClasses,
        downgradedToolErrors,
        applyCount: materialized.applyCount,
        applyErrors: materialized.errors,
        applyWarnings: materialized.warnings,
      }, null, 2),
      'utf8',
    )
  } catch { /* best effort */ }
  if (capped) {
    return { ok: false, error: `model-call-cap: session used more than ${cap} model calls`, trajectory, trajectoryMeta, usage, assistantText, toolErrors, toolErrorClasses }
  }
  if (timedOut) {
    return { ok: false, error: `timeout after ${timeout}ms`, trajectory, trajectoryMeta, usage, assistantText, toolErrors, toolErrorClasses }
  }
  if (runError) {
    return { ok: false, error: `run failed: ${runError}`, trajectory, trajectoryMeta, usage, assistantText, toolErrors, toolErrorClasses }
  }
  const hasObs = /\[OBSERVATION\]/.test(trajectory)
  if (toolErrors.length > 0 && !downgradedToolErrors) {
    return {
      ok: false,
      error: `tool errors in trajectory (${toolErrors.length}): ${truncateText(toolErrors[0], 300)}`,
      trajectory, trajectoryMeta, usage, assistantText, toolErrors, toolErrorClasses,
    }
  }
  if (acceptTextOnly) {
    const ok = hasObs || assistantText.trim().length > 0
    return {
      ok,
      error: ok ? undefined : 'no assistant text and no [OBSERVATION]',
      trajectory, trajectoryMeta, usage, assistantText, toolErrors, toolErrorClasses,
      // 降级证据：编辑器被工具沙箱拒绝但正文可用 → 继续解析候选（proposer/runner 记 partial）。
      ...(downgradedToolErrors
        ? { degraded: true, degradedReason: 'sandbox-denial-only', droppedToolErrors: toolErrorClasses.sandboxDenials.length }
        : {}),
    }
  }
  return { ok: hasObs, error: hasObs ? undefined : 'no [OBSERVATION] in trajectory', trajectory, trajectoryMeta, usage, assistantText, toolErrors, toolErrorClasses }
}

/** 释放会话资源。 */
export async function release(ctx, materialized) {
  if (!materialized) return
  try {
    if (typeof materialized.undo === 'function') await materialized.undo()
  } catch { /* noop */ }
}

function normalizeTaskPrompt(task) {
  if (typeof task === 'string') return task
  if (task && typeof task === 'object') {
    if (typeof task.prompt === 'string') return task.prompt
    if (typeof task.text === 'string') return task.text
    if (typeof task.task === 'string') return task.task
  }
  return String(task ?? '')
}

/**
 * 拼一个 DSH `UserMessage`（外置 bundle 不能 import `createUserMessage`，
 * 手拼 id/role/content/source 形状，实测 followup 需要完整消息对象）。
 */
function makeUserMessage(text) {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'user' },
  }
}

/** skills/<name>/SKILL.md → kebab-case skill name（registry 只收小写连字符）。 */
function skillNameFromRel(rel) {
  const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(String(rel))
  const raw = m ? m[1] : 'skill'
  return raw.toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'skill'
}

/** 解析 SKILL.md 的 `---\ndescription: ...\n---` frontmatter。 */
function splitSkillFrontmatter(raw) {
  const text = String(raw ?? '')
  let description = ''
  let content = text
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(text)
  if (m) {
    content = text.slice(m[0].length)
    const dm = /^description\s*:\s*(.+)$/m.exec(m[1])
    if (dm) description = dm[1].trim()
  }
  if (!description) description = 'harness skill'
  return { description, content }
}

function withTimeout(promise, ms, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { onTimeout && onTimeout() } catch { /* noop */ }
      reject(new Error(`timeout after ${ms}ms`))
    }, Math.max(100, ms))
    promise.then(
      (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v) },
      (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e) },
    )
  })
}

function errText(e) {
  if (!e) return 'unknown error'
  return e && e.message ? String(e.message) : String(e)
}

/** 探测会话的默认模型：优先 ctx.get('agentDefaultModel').currentSelection()，再环境变量。 */
function defaultAgentOptions(ctx) {
  const withEffort = (opt) => {
    const eff = process.env.RSI_PROBE_EFFORT
    return opt && eff ? { ...opt, reasoningEffort: eff } : opt
  }
  const env = envAgentOptions()
  if (env) return withEffort(env)
  let svc
  try {
    if (ctx && typeof ctx.get === 'function') svc = ctx.get('agentDefaultModel')
  } catch { /* noop */ }
  if (!svc) {
    try { svc = ctx && ctx.agentDefaultModel } catch { /* noop */ }
  }
  try {
    const sel = svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : null
    if (sel && sel.provider && sel.model) return withEffort({ provider: sel.provider, model: sel.model })
  } catch { /* noop */ }
  return undefined
}

function envAgentOptions() {
  const raw = process.env.RSI_PROBE_MODEL
  if (!raw || !raw.includes('/')) return undefined
  const [provider, model] = raw.split('/')
  return { provider, model }
}
