// plugin/src/judge.js — 结构化 judge 子会话（R13/P1-4；**默认 disabled**）。
//
// 背景（loop/round-9/A-eval.md §5 P1-4；docs/33 §4.1）：contrast 只有确定性 diff，judge 一直是 stub
// （`{verdicts:[], degraded:true, reason:'judge not yet wired (G2 milestone)'}`），方法面因此只有
// "自研 diff + 选择器"，不是上游的"结构化 judge 子会话"。
//
// 纪律：
//   - **默认 disabled**：`cfg.judge.enabled !== true` 时返回与旧 stub **逐字相同的对象**
//     （不新增字段），且 runner 在 disabled 时根本不调用本模块 → 默认路径零新增模型调用、
//     contrast/decision/experience 逐字不变（三回放负控）。
//   - 启用才新增**一个** judge 会话（计入 `budget`，由 runner 记账；漏记即违规）。
//   - 结构化失败（无 ctx / 会话失败 / 超时 / 非 JSON / schema 不符）→ `{verdicts:[], degraded:true, ...}`，
//     **绝不抛错、绝不阻塞**主流程（compose/reflect 有 fallback）。
//   - 只读输入（base/候选轨迹 + 任务文本）；不写文件、不碰经验库。
//
// 输出 schema（文本契约，供解析）：
//   {"verdicts":[{"label":"<candidate label>","better":true|false,"why":"...","evidence":"..."}]}
//
// 真模行为验证留给 A（本轮 0 模型）；单测用桩 ctx.agents.create（不发起真实请求）。

import crypto from 'node:crypto'

import { pickAssistantText, summarizeAssistantEvents } from './substrate.js'
import { readTrajectory } from './trajectory.js'

export const JUDGE_VERSION = '1.0'

/** 旧 stub 的**逐字**返回（默认 disabled 路径必须不变）。 */
const DISABLED_RESULT = Object.freeze({
  verdicts: [],
  degraded: true,
  reason: 'judge not yet wired (G2 milestone)',
})

export const JUDGE_SYSTEM_PROMPT = [
  'You are an independent behavioral judge for a Harness² improvement loop.',
  'You see the base harness trajectory and one or more candidate trajectories for the SAME task.',
  'Decide, per candidate, whether that candidate behaves better than base on the observed evidence.',
  'Rules:',
  '- Judge only observable behavior in the trajectories (observations/errors/values), never style or intent.',
  '- A candidate that resolves a base error or changes an output value to the task-required value is better.',
  '- A candidate that introduces new errors or destroys previously correct output is NOT better.',
  '- If evidence is insufficient, set better=false and say why (do not guess).',
  'Answer with STRICT JSON and nothing else:',
  '{"verdicts":[{"label":"<candidate label>","better":true,"why":"one sentence","evidence":"quoted observation"}]}',
].join('\n')

const MAX_TRAJ_CHARS = 6000

function truncate(s, n = MAX_TRAJ_CHARS) {
  const t = String(s == null ? '' : s)
  return t.length > n ? `${t.slice(0, n)}…[truncated ${t.length - n} chars]` : t
}

function errText(e) {
  return e && e.message ? e.message : String(e)
}

/**
 * 解析 judge 回复文本 → 结构化 verdicts（纯函数，便于单测）。
 * 非法/部分非法 → 返回 ok:false 或 rejected[]（**不抛**）。
 * @param {string} text
 * @param {string[]} labels - 允许的候选 label
 * @returns {{ ok: boolean, verdicts: Array<{label:string, better:boolean, why:string, evidence:string}>, rejected: Array<object>, error?: string }}
 */
export function parseJudgeVerdicts(text, labels) {
  const raw = String(text == null ? '' : text)
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first < 0 || last <= first) return { ok: false, verdicts: [], rejected: [], error: 'judge reply has no JSON object' }
  let obj
  try {
    obj = JSON.parse(raw.slice(first, last + 1))
  } catch (e) {
    return { ok: false, verdicts: [], rejected: [], error: `judge reply is not valid JSON: ${errText(e)}` }
  }
  if (!obj || !Array.isArray(obj.verdicts)) {
    return { ok: false, verdicts: [], rejected: [], error: 'judge reply missing verdicts[]' }
  }
  const allowed = new Set((Array.isArray(labels) ? labels : []).filter((x) => typeof x === 'string' && x))
  const verdicts = []
  const rejected = []
  for (const v of obj.verdicts) {
    if (!v || typeof v !== 'object') { rejected.push({ reason: 'not-an-object' }); continue }
    const label = typeof v.label === 'string' ? v.label : ''
    if (!label || (allowed.size > 0 && !allowed.has(label))) {
      rejected.push({ label: label || null, reason: 'unknown-label' })
      continue
    }
    if (typeof v.better !== 'boolean') { rejected.push({ label, reason: 'better-not-boolean' }); continue }
    verdicts.push({
      label,
      better: v.better,
      why: typeof v.why === 'string' ? v.why : '',
      evidence: typeof v.evidence === 'string' ? v.evidence : '',
    })
  }
  return { ok: verdicts.length > 0, verdicts, rejected, ...(verdicts.length === 0 ? { error: 'no valid verdicts' } : {}) }
}

/** 解析 judge 会话模型（显式 provider+model 优先，其次宿主默认选择；都没有 → undefined）。 */
function resolveJudgeModel(ctx, jcfg) {
  if (jcfg && typeof jcfg.provider === 'string' && jcfg.provider && typeof jcfg.model === 'string' && jcfg.model) {
    return { provider: jcfg.provider, model: jcfg.model }
  }
  try {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null
    const sel = svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : null
    if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model }
  } catch { /* fallthrough */ }
  return undefined
}

function withTimeout(promise, ms, onTimeout) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try { onTimeout && onTimeout() } catch { /* noop */ }
      resolve({ __timedOut: true })
    }, Math.max(1, ms))
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 结构化 judge。
 *
 * @param {object} ctx - DSH ctx（需要 agents.create；缺省 → degraded）
 * @param {{
 *   base: { trajectory: string, label?: string },
 *   candidates: Array<{ label: string, trajectory: string, ok?: boolean, error?: string }>,
 *   task: object|string,
 *   cfg?: { judge?: { enabled?: boolean, provider?: string|null, model?: string|null, timeoutMs?: number } },
 *   _deps?: { createSession?: Function, readSession?: Function },   // 单测注入（0 模型）
 * }} args
 * @returns {Promise<{
 *   verdicts: Array<{label:string, better:boolean, why:string, evidence:string}>,
 *   degraded: boolean,
 *   reason: string|null,
 *   enabled?: boolean,
 *   version?: string,
 *   usage?: { modelCalls: number, tokens: number, elapsedMs: number, calls?: Array<number|null> },
 *   sessionId?: string,
 *   outputSchemaOk?: boolean,
 *   rejected?: Array<object>,
 * }>}
 */
export async function judge(ctx, args = {}) {
  const cfg = (args && args.cfg) || {}
  const jcfg = (cfg && cfg.judge) || {}
  // 默认 disabled：与旧 stub 逐字一致（不新增字段；runner 也不会走到这里）。
  if (jcfg.enabled !== true) return DISABLED_RESULT

  const baseTrajectory = String((args.base && args.base.trajectory) || '')
  const candidates = Array.isArray(args.candidates) ? args.candidates.filter((c) => c && typeof c.label === 'string') : []
  if (candidates.length === 0) {
    return { verdicts: [], degraded: true, reason: 'judge: no candidate trajectories to judge', enabled: true, version: JUDGE_VERSION }
  }
  const labels = candidates.map((c) => c.label)
  const prompt = [
    `TASK:\n${truncate(typeof args.task === 'string' ? args.task : JSON.stringify(args.task || null), 2000)}`,
    '',
    'BASE TRAJECTORY:',
    truncate(baseTrajectory),
    '',
    ...candidates.map((c) => [
      `CANDIDATE '${c.label}' TRAJECTORY:`,
      truncate(String(c.trajectory || '')),
      '',
    ]).join('\n'),
    `Return verdicts for these labels only: ${labels.join(', ')}`,
  ].join('\n')

  const timeoutMs = Number.isFinite(jcfg.timeoutMs) && jcfg.timeoutMs > 0 ? jcfg.timeoutMs : 120000
  const t0 = Date.now()
  const deps = args._deps || {}
  let sessionId = `judge-${crypto.randomUUID()}`
  let dispose = null
  let created = null
  let events = null
  let timedOut = false
  try {
    if (typeof deps.createSession === 'function') {
      created = await deps.createSession({ sessionId, prompt, systemPrompt: JUDGE_SYSTEM_PROMPT })
    } else {
      if (!ctx || !ctx.agents || typeof ctx.agents.create !== 'function') {
        return {
          verdicts: [], degraded: true, reason: 'judge: ctx.agents.create unavailable (host session API missing)',
          enabled: true, version: JUDGE_VERSION,
        }
      }
      const modelOpt = resolveJudgeModel(ctx, jcfg)
      const meta = { cwd: process.cwd(), agentPreset: process.env.RSI_AGENT_PRESET || 'standard' }
      created = await ctx.agents.create({
        sessionId,
        ...(modelOpt ? { agentOptions: modelOpt } : {}),
        meta,
        setup(agentCtx) {
          try {
            agentCtx.systemPrompt.section({ name: 'rsi:judge', order: 100, text: JUDGE_SYSTEM_PROMPT })
          } catch { /* section failure is not fatal for a judge */ }
        },
      })
    }
    const agent = created && (created.agent || created.handle || created)
    if (!agent || typeof agent.followup !== 'function') {
      throw new Error('judge session has no agent.followup')
    }
    const outcome = await withTimeout((async () => {
      agent.followup(prompt)
      if (typeof agent.whenIdle === 'function') await agent.whenIdle()
      return { __ok: true }
    })(), timeoutMs, () => {
      timedOut = true
      try { agent.cancel && agent.cancel({ kind: 'user' }) } catch { /* noop */ }
    })
    if (outcome && outcome.__timedOut) timedOut = true

    // 读会话事件（sessionQuery 优先，session 文件兜底）；失败 → degraded（不阻塞）。
    // `_deps.readSession` 是 0 模型单测的注入点（返回事件数组），生产路径走 readTrajectory。
    if (typeof deps.readSession === 'function') {
      events = await deps.readSession({ sessionId })
    } else {
      const tr = await readTrajectory(ctx, { sessionId })
      events = Array.isArray(tr.raw) ? tr.raw : null
    }
    events = Array.isArray(events) ? events : null
    const summary = events ? summarizeAssistantEvents(events) : { modelCalls: timedOut ? 1 : 0, tokens: 0, perCall: [], lastText: '', bestText: '', bestHasBrace: false }
    const replyText = pickAssistantText([summary], true) || summary.lastText || ''
    const usage = {
      modelCalls: summary.modelCalls,
      tokens: summary.tokens,
      elapsedMs: Date.now() - t0,
      ...(Array.isArray(summary.perCall) && summary.perCall.length === summary.modelCalls && summary.modelCalls > 0
        ? { calls: summary.perCall }
        : {}),
      ...(timedOut ? { timedOut: true } : {}),
    }
    if (timedOut && summary.modelCalls === 0) usage.modelCalls = 1 // 保守记账（同 substrate 规则）
    const parsed = parseJudgeVerdicts(replyText, labels)
    if (!parsed.ok) {
      return {
        verdicts: [], degraded: true, reason: `judge structured output invalid: ${parsed.error || 'unknown'}`,
        enabled: true, version: JUDGE_VERSION, usage, sessionId, outputSchemaOk: false, rejected: parsed.rejected,
      }
    }
    return {
      verdicts: parsed.verdicts,
      degraded: false,
      reason: null,
      enabled: true,
      version: JUDGE_VERSION,
      usage,
      sessionId,
      outputSchemaOk: true,
      rejected: parsed.rejected,
    }
  } catch (e) {
    return {
      verdicts: [], degraded: true, reason: `judge session failed: ${errText(e)}`,
      enabled: true, version: JUDGE_VERSION, sessionId,
      usage: { modelCalls: timedOut ? 1 : 0, tokens: 0, elapsedMs: Date.now() - t0 },
    }
  } finally {
    try {
      dispose = created && (created.dispose || created.release)
      if (typeof dispose === 'function') await dispose()
    } catch { /* noop */ }
  }
}
