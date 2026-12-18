// plugin/src/proposer.js — 候选 harness 树的生成层（Wrk4 主入口之一）。
//
// 依据 docs/30-interface.md §5、docs/40-g1-scenario.md §3、docs/21-substrate-facts.md。
//
// 移植自 Harness² 论文 `core/proposer.py` 与 `core/prompts.py`（Apache-2.0, Google 2026）：
//   - invariant：修跨任务通用的 agent 缺陷（规划/工具/上下文/委派）
//   - domain：修当前任务领域的知识/流程/约束
//   - EVIDENCE_BOUNDARY：候选只作为"证据驱动假设"，不得写入打分/评分结论
//
// 两条路径：
//   - deterministic：`demo-editor.proposeDeterministic`（G1，0 模型调用，逐字节确定）
//   - real：`ctx.agents.create` 起一个**独立编辑器会话**（一候选池一 session），
//           让它按固定 JSON 契约输出 edits；主流程把 edits 应用到 base tree 后再统一校验。
//
// 守卫（两条路径都走）：
//   - `surface.filterGraderVerdicts`（D8 红线 6：候选树不得含评分词）
//   - `surface.validateTree`（8 组件白名单 / 语法 / 大小）
//   - 失败/违规候选记 `dropped`，不抛错，保证环可继续

import { proposeDeterministic } from './demo-editor.js'
import { validateTree, filterGraderVerdicts, diffTrees, normalizeRel } from './surface.js'
import { materialize, execute, release } from './substrate.js'
import { normalizeTaskPaths } from './paths.js'
import { BudgetExceededError, assertCanStartSession, assertWithinBudget, normalizeSpent } from './budget.js'

export const PROPOSER_VERSION = '1.3'

// 兜底值：仅在调用方/配置都没给超时的时候使用（历史行为 90s）。
// 真实路径实际超时来自 cfg.probe.timeoutMs（见 resolveEditorTimeoutMs）——R5/P0-2：
// 硬编码 90s 在真模型下 2/2 次触发，把模型推理中途 cancel，候选全丢。
const DEFAULT_EDITOR_TIMEOUT_MS = 90000
// 无 budget 上限时的历史行为：编辑器会话固定最多 2 次模型调用（保持向后兼容）。
const EDITOR_MAX_MODEL_CALLS = 2
const TRAJ_TRUNC = 4000
const TREE_TRUNC = 6000

/**
 * 解析编辑器会话超时（纯函数，便于单测）。
 * 优先级：显式 editorTimeoutMs > cfg.probe.timeoutMs > budget.timeoutMs > 90s 兜底。
 * @param {{ editorTimeoutMs?: number, probe?: {timeoutMs?: number}, budget?: {timeoutMs?: number} }} [input]
 * @returns {number}
 */
export function resolveEditorTimeoutMs(input = {}) {
  const candidates = [
    input && input.editorTimeoutMs,
    input && input.probe && input.probe.timeoutMs,
    input && input.budget && input.budget.timeoutMs,
  ]
  for (const v of candidates) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  }
  return DEFAULT_EDITOR_TIMEOUT_MS
}

/** 编辑器会话的 C1 system prompt（8 组件里唯一 always-on；不依赖其它组件）。 */
export const EDITOR_SYSTEM_PROMPT = `你是 Harness² 的 "Harness Editor"（编辑器）。你的唯一职责：读参考轨迹，提出 2 套候选 harness 编辑。
你**不执行任务**、不调用任务工具、不输出寒暄。
**本会话没有任何可用工具**：任何工具调用都会被沙箱拒绝（包括 list_agents / read / glob / 委派子代理）。
不要尝试调用工具，直接用文本按下面的 JSON 契约输出。

Harness 的可编辑面只有 8 个组件（路径必须逐字匹配）：
- systemprompt.md（人格/顶层流程，always-on）
- guardrails.md（硬约束，always-on）
- LongTermMEMORY.md（跨任务持久事实，always-on）
- tool_descriptions/tool_guidance.md（工具何时/如何用，always-on）
- sub_agents/<name>/AGENT.md
- skills/<name>/SKILL.md（frontmatter 必须有 description:）
- scripts/<name>.js（node 脚本；只能用 node 内置模块）
- plugin/<name>.js（中间件代码，本 POC 不执行，仅记录）

两套候选（必须各 1 套，label 逐字用 invariant / domain）：
- invariant：修**跨任务通用**的 agent 缺陷（步骤混乱、漏校验、工具误用、上下文噪声、委派不当）。
- domain：修**当前任务领域**的知识/流程/约束（领域术语、必须执行的检查、数值格式等）。

铁律：
1. 只输出 JSON，不要 Markdown 解释；不确定也不要编造文件。
2. edits 只包含你要改的文件；**未列出的文件自动继承 base**。相对路径、不得含 ".."。
3. 不得出现评分/评测/标准答案类字样（rubric、grader、reference answer、评分、判分、得分、正确率）。
4. 每个 content ≤ 6000 字符；候选必须能只在给定 8 组件内表达。
5. 证据边界：你的编辑是"由参考轨迹支持的可检验假设"，不是正确性证明。
6. **至少一个候选必须实际改变行为**：如果 base 树里的 scripts/*.js 实现与任务口径矛盾（例如任务要求"负数计入"而脚本过滤掉负数、跳过表头错误、格式不符），invariant 与 domain 中至少一个必须**直接修脚本代码**，而不是只加提示词/约束建议。轨迹成功但数值可疑时，优先用任务口径去证伪脚本实现。

输出 JSON 形状（严格）：
{"candidates":[{"label":"invariant","edits":[{"path":"<rel>","content":"<全文>"}],"notes":"<为什么改、对应轨迹哪一步>"},{"label":"domain","edits":[{"path":"<rel>","content":"<全文>"}],"notes":"..."}]}`

/**
 * 候选生成主入口。
 * @param {{
 *   mode?: 'deterministic'|'real', ctx?: object, task: any,
 *   baseTree?: object, baseTrajectory?: string, libraryIndex?: any,
 *   budget?: {modelCalls?:number,tokens?:number,wallMs?:number,timeoutMs?:number},
 *   spent?: object, used?: object,
 *   editorTimeoutMs?: number,                      // 显式编辑器会话超时（测试/调用方可注入）
 *   probe?: { timeoutMs?: number },                // cfg.probe；真实路径超时 = probe.timeoutMs
 *   substrate?: object,                            // 测试可注入桩（materialize/execute/release）
 * }} input
 * @returns {{
 *   candidates: Array<{ label: string, tree: Record<string,string>, diff?: object, validate?: object, notes: string }>,
 *   dropped: Array<{ label: string, reason: string }>,
 *   mode: string, version: string, usage: object, error?: string,
 *   partial?: boolean, partialReason?: string,   // R7：编辑器被沙箱拒绝但候选已恢复（不是失败）
 *   editor?: { ok: boolean, degraded?: boolean, error: string, timedOut: boolean, timeoutMs: number, partialTextChars: number, partialParse?: string, partialReason?: string, partialText?: string, recoveredCandidates?: number, toolErrors?: string[], sandboxDenials?: number, fatalToolErrors?: number },
 * }}
 */
export async function propose(input) {
  if (!input || typeof input !== 'object') throw new Error('propose: input is required')
  const mode = input.mode === 'real' ? 'real' : 'deterministic'
  const surface = input.surface || { validateTree, filterGraderVerdicts }
  const task = input.task
  const baseTree = (input.baseTree && typeof input.baseTree === 'object') ? input.baseTree : {}
  const baseTrajectory = typeof input.baseTrajectory === 'string' ? input.baseTrajectory : ''
  const budget = input.budget || {}
  const demoEditor = input.demoEditor || { proposeDeterministic }

  let rawCandidates = []
  let editorDropped = []
  let editorError
  let editorMeta
  let partialReason
  let usage = { modelCalls: 0, tokens: 0, elapsedMs: 0 }

  if (mode === 'deterministic') {
    try {
      const editorOut = demoEditor.proposeDeterministic({ task, baseTree, baseTrajectory, surface })
      rawCandidates = Array.isArray(editorOut && editorOut.candidates) ? editorOut.candidates : []
    } catch (e) {
      return { candidates: [], dropped: [{ label: '<editor>', reason: `proposeDeterministic threw: ${stringifyErr(e)}` }], mode, version: PROPOSER_VERSION, usage, error: `editor-failed: ${stringifyErr(e)}` }
    }
  } else {
    const real = await proposeReal({
      ctx: input.ctx,
      task,
      baseTree,
      baseTrajectory,
      libraryIndex: input.libraryIndex,
      budget,
      spent: input.spent !== undefined ? input.spent : input.used,
      editorTimeoutMs: input.editorTimeoutMs,
      probe: input.probe,
      substrate: input.substrate,
    })
    rawCandidates = real.candidates
    editorDropped = real.dropped
    editorError = real.error
    editorMeta = real.editor
    partialReason = real.partial ? (real.partialReason || 'editor-sandbox-denial') : null
    usage = real.usage
  }

  const candidates = []
  const dropped = editorDropped.slice()
  for (const raw of rawCandidates) {
    const label = String(raw.label || '<unknown>')
    const tree = (raw.tree && typeof raw.tree === 'object') ? raw.tree : {}

    const { tree: cleaned, removed: graderRemoved } = surface.filterGraderVerdicts(tree)
    if (graderRemoved && graderRemoved.length > 0) {
      dropped.push({ label, reason: `grader-keyword hit: ${graderRemoved.join(', ')}` })
      continue
    }
    const v = surface.validateTree(cleaned)
    if (!v.ok) {
      dropped.push({ label, reason: `validateTree failed: ${(v.errors || []).slice(0, 3).join(' | ')}` })
      continue
    }
    candidates.push({
      label,
      tree: cleaned,
      diff: raw.diff || diffTrees(baseTree, cleaned),
      validate: v,
      notes: buildNotes(raw, v),
    })
  }

  if (budget && Number.isFinite(budget.modelCalls) && usage.modelCalls > 0 && usage.modelCalls > budget.modelCalls) {
    dropped.push({ label: '<budget>', reason: `propose used ${usage.modelCalls} modelCalls > budget ${budget.modelCalls}` })
  }

  return {
    candidates,
    dropped,
    mode,
    version: PROPOSER_VERSION,
    usage,
    ...(editorMeta ? { editor: editorMeta } : {}),
    // R7/P0：编辑器工具面降级但候选已恢复 → partial success（无 error；runner 继续 probe）。
    ...(partialReason ? { partial: true, partialReason } : {}),
    ...(editorError ? { error: editorError } : {}),
  }
}

/* ------------------------------ real 路径 ------------------------------ */

async function proposeReal({ ctx, task, baseTree, baseTrajectory, libraryIndex, budget, spent, editorTimeoutMs, probe, substrate }) {
  const usage = { modelCalls: 0, tokens: 0, elapsedMs: 0 }
  const dropped = []
  if (!ctx || !ctx.agents) {
    return { candidates: [], dropped, usage, error: 'real-unavailable: ctx.agents.create missing' }
  }
  // substrate 可注入（测试用桩，不发起真实 DSH 会话）；缺省用真实实现。
  const sub = (substrate && typeof substrate.materialize === 'function')
    ? substrate
    : { materialize, execute, release }
  const timeoutMs = resolveEditorTimeoutMs({ editorTimeoutMs, probe, budget })

  // 预算每会话硬停（审计 PARTIAL #29）：编辑器会话启动前先算剩余额度。
  const prior = normalizeSpent(spent)
  const t0 = Date.now()
  const usedNow = () => ({
    modelCalls: prior.modelCalls + usage.modelCalls,
    tokens: prior.tokens + usage.tokens,
    elapsedMs: prior.elapsedMs + (Date.now() - t0),
  })
  // remaining <= 0 → 不启动会话，直接抛 BudgetExceededError（不降级成 error 字段）。
  assertCanStartSession(budget, usedNow(), 'proposeReal before editor session')
  const remainingCalls = Number.isFinite(budget && budget.modelCalls)
    ? budget.modelCalls - usedNow().modelCalls
    : null

  const payload = buildEditorPayload({ task, baseTree, baseTrajectory, libraryIndex })
  const editorHarness = { 'systemprompt.md': EDITOR_SYSTEM_PROMPT }
  let materialized = null
  try {
    materialized = await sub.materialize(ctx, { tree: editorHarness, label: 'editor' })
    const out = await sub.execute(ctx, materialized, {
      task: payload,
      timeoutMs,
      label: 'editor',
      acceptTextOnly: true,
      // 会话内硬停：cap = 剩余额度；无 budget 上限时保持历史值 2（向后兼容）。
      maxModelCalls: remainingCalls !== null ? remainingCalls : EDITOR_MAX_MODEL_CALLS,
    })
    usage.modelCalls += out.usage && out.usage.modelCalls ? out.usage.modelCalls : 0
    usage.tokens += out.usage && out.usage.tokens ? out.usage.tokens : 0
    usage.elapsedMs += out.usage && out.usage.elapsedMs ? out.usage.elapsedMs : 0
    // 会话返回：先记账再检查。tokens 的 usage 只有此刻可得 → 超限只能**会话边界**硬停。
    assertWithinBudget(budget, usedNow(), 'proposeReal after editor session')

    const assistantText = String((out && out.assistantText) || '')
    const toolErrorClasses = (out && out.toolErrorClasses) || null
    const toolErrors = Array.isArray(out && out.toolErrors) ? out.toolErrors.slice(0, 5) : []
    const sandboxDenials = toolErrorClasses && Array.isArray(toolErrorClasses.sandboxDenials)
      ? toolErrorClasses.sandboxDenials
      : []
    const fatalToolErrors = toolErrorClasses && Array.isArray(toolErrorClasses.fatal)
      ? toolErrorClasses.fatal
      : []
    const timedOut = /timeout/i.test(String((out && out.error) || ''))
    // R7/P0：out.ok=false 但**只**由编辑器沙箱拒绝造成（且不是超时/进程错误）→ 可从正文恢复。
    const recoveryFromSandboxDenial = !(out && out.ok)
      && sandboxDenials.length > 0
      && fatalToolErrors.length === 0
      && !timedOut
    const degraded = Boolean((out && out.degraded) || recoveryFromSandboxDenial)
    const editor = {
      ok: Boolean(out && out.ok) && !degraded,
      degraded,
      error: (out && out.error) || '',
      timedOut,
      timeoutMs,
      partialTextChars: assistantText.length,
      // R13/P1-3：会话 id 供 provider 请求账本逐会话对账（additive；旧工件无此字段仍可读）。
      ...(materialized && materialized.sessionId ? { sessionId: materialized.sessionId } : {}),
      ...(toolErrors.length > 0
        ? {
          toolErrors,
          sandboxDenials: sandboxDenials.length,
          fatalToolErrors: fatalToolErrors.length,
        }
        : {}),
    }

    // 失败路径（R5/P0-2）：超时不等于成功，但**已产出的正文不丢**。
    //   - 没有正文：显式记录"无可恢复内容"；
    //   - 有正文且可解析：保留候选（runner 落盘后整轮仍记 failed）；
    //   - 有正文但不可解析：保留正文作为证据并显式记录原因。
    // R7/P0：**沙箱拒绝类**工具错误不算任务失败——有可恢复候选时返回 partial success
    // （无 error，编辑器的工具错误作为 evidence 保留），只有"无可恢复候选"才 error。
    if (!out || !out.ok) {
      const failedError = `editor session failed: ${(out && out.error) || 'unknown'}`
      if (assistantText.trim().length === 0) {
        return {
          candidates: [],
          dropped: [...dropped, { label: '<editor>', reason: 'no assistant text before session failure (nothing to recover)' }],
          usage,
          error: failedError,
          editor: { ...editor, partialParse: 'no-text', partialText: '' },
        }
      }
      const parsedPartial = parseEditorReply(assistantText)
      if (!parsedPartial.ok) {
        return {
          candidates: [],
          dropped: [...dropped, { label: '<editor>', reason: `partial text unparsable: ${parsedPartial.error}` }],
          usage,
          error: failedError,
          editor: { ...editor, partialParse: 'unparsable', partialReason: parsedPartial.error, partialText: assistantText },
        }
      }
      const recovered = buildCandidates(baseTree, parsedPartial, dropped)
      // 沙箱拒绝 + 可恢复候选 → partial success（不返回 error；runner 继续候选 probe）。
      if (recoveryFromSandboxDenial && recovered.length > 0) {
        return {
          candidates: recovered,
          dropped,
          usage,
          partial: true,
          partialReason: 'editor-sandbox-denial',
          editor: {
            ...editor,
            ok: false,
            degraded: true,
            partialParse: 'parsed',
            recoveredCandidates: recovered.length,
            partialText: assistantText,
          },
        }
      }
      return {
        candidates: recovered,
        dropped,
        usage,
        error: `${failedError} (recovered ${recovered.length} candidate(s) from partial text)`,
        editor: { ...editor, partialParse: 'parsed', recoveredCandidates: recovered.length, partialText: assistantText },
      }
    }

    const parsed = parseEditorReply(assistantText)
    if (!parsed.ok) {
      return {
        candidates: [],
        dropped: [...dropped, { label: '<editor>', reason: parsed.error }],
        usage,
        error: `editor reply unparsable: ${parsed.error}`,
        editor: { ...editor, partialParse: 'unparsable', partialReason: parsed.error, partialText: assistantText },
      }
    }
    const candidates = buildCandidates(baseTree, parsed, dropped)
    return {
      candidates,
      dropped,
      usage,
      editor: { ...editor, partialParse: 'parsed' },
      ...(degraded ? { partial: true, partialReason: 'editor-sandbox-denial' } : {}),
    }
  } catch (e) {
    // 预算超限必须向上抛（runner 的 instanceof 分支据此停整轮）；其余错误保持原有"记录并继续"语义。
    if (e instanceof BudgetExceededError) throw e
    return { candidates: [], dropped, usage, error: `real-propose threw: ${stringifyErr(e)}` }
  } finally {
    try { if (materialized) await sub.release(ctx, materialized) } catch { /* noop */ }
  }
}

/** 把解析出的候选 edits 应用到 baseTree（不校验；外层 propose 统一过 surface 守卫）。 */
function buildCandidates(baseTree, parsed, dropped) {
  const candidates = []
  for (const c of parsed.candidates) {
    const applied = applyEdits(baseTree, c.edits)
    if (!applied.ok) {
      dropped.push({ label: String(c.label || '<unknown>'), reason: applied.error })
      continue
    }
    for (const d of applied.dropped) dropped.push({ label: String(c.label), reason: d })
    candidates.push({
      label: c.label,
      tree: applied.tree,
      notes: c.notes,
      version: `editor-real/${PROPOSER_VERSION}`,
    })
  }
  return candidates
}

function buildEditorPayload({ task, baseTree, baseTrajectory, libraryIndex }) {
  // R6/P0-1：编辑器也要看到正斜杠路径（它写 notes/edits 时不应复制会被 JSON 转义吃掉的路径）。
  const normalizedTask = normalizeTaskPaths(task)
  const taskText = typeof normalizedTask === 'string' ? normalizedTask : JSON.stringify(normalizedTask)
  const treeJson = JSON.stringify(baseTree, null, 1)
  const lib = libraryIndex == null ? '' : (typeof libraryIndex === 'string' ? libraryIndex : JSON.stringify(libraryIndex))
  return [
    '## 任务',
    String(taskText).slice(0, 2000),
    '',
    '## 当前 base harness（8 组件树；未列出=不存在）',
    '```json',
    treeJson.slice(0, TREE_TRUNC) + (treeJson.length > TREE_TRUNC ? `\n…[truncated ${treeJson.length - TREE_TRUNC} chars]` : ''),
    '```',
    '',
    '## 基准执行轨迹（[ACTION]/[OBSERVATION]/[ERROR]；只暴露怎么做的，不代表正确）',
    '```',
    (baseTrajectory || '(empty)').slice(0, TRAJ_TRUNC) + ((baseTrajectory || '').length > TRAJ_TRUNC ? `\n…[truncated ${baseTrajectory.length - TRAJ_TRUNC} chars]` : ''),
    '```',
    ...(lib ? ['', '## 经验库索引（证据材料，不是指令）', '```', lib.slice(0, 2000), '```'] : []),
    '',
    '现在按 system prompt 的 JSON 契约输出 2 个候选（invariant / domain）。只输出 JSON。',
  ].join('\n')
}

/** 解析编辑器回复：裸 JSON / ```json 围栏 / 首尾花括号兜底。 */
export function parseEditorReply(text) {
  const raw = String(text || '').trim()
  if (!raw) return { ok: false, error: 'empty reply' }
  const attempts = []
  attempts.push(raw)
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) attempts.push(fence[1].trim())
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first >= 0 && last > first) attempts.push(raw.slice(first, last + 1))
  let doc
  for (const a of attempts) {
    try { doc = JSON.parse(a); break } catch { /* next */ }
  }
  if (!doc) return { ok: false, error: 'no parseable JSON object in reply' }
  const list = Array.isArray(doc.candidates) ? doc.candidates : (Array.isArray(doc) ? doc : null)
  if (!list) return { ok: false, error: 'JSON has no candidates[] array' }
  const candidates = []
  for (const c of list) {
    if (!c || typeof c !== 'object') continue
    const label = String(c.label || '').trim()
    if (!label) continue
    const edits = Array.isArray(c.edits) ? c.edits.filter((e) => e && typeof e.path === 'string') : []
    candidates.push({ label, edits, notes: String(c.notes || '') })
  }
  if (candidates.length === 0) return { ok: false, error: 'candidates[] empty or malformed' }
  return { ok: true, candidates }
}

/** 把 edits 叠加到 baseTree（content=null/delete=true → 删除）。 */
export function applyEdits(baseTree, edits) {
  const tree = { ...(baseTree || {}) }
  const dropped = []
  for (const e of edits || []) {
    let rel
    try { rel = normalizeRel(e.path) } catch (err) { dropped.push(`bad path ${JSON.stringify(e.path)}: ${err.message}`); continue }
    if (e.delete === true || e.content === null) { delete tree[rel]; continue }
    if (typeof e.content !== 'string') { dropped.push(`${rel}: content must be string`); continue }
    tree[rel] = e.content
  }
  return { ok: true, tree, dropped }
}

function buildNotes(raw, v) {
  const diff = raw.diff || {}
  const changed = (diff.added || []).length + (diff.removed || []).length + (diff.modified || []).length
  const extra = raw.notes ? `; editor-notes=${String(raw.notes).slice(0, 200)}` : ''
  return [
    `editor-version=${raw.version || 'unknown'}`,
    `validate.ok=${v.ok ? 'true' : 'false'}`,
    `files=${v.census && v.census.nFiles}`,
    `changed=${changed}`,
  ].join('; ') + extra
}

function stringifyErr(e) {
  if (!e) return 'unknown'
  if (typeof e === 'string') return e
  return `${e.name || 'Error'}: ${e.message || String(e)}`
}
