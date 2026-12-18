// plugin/src/provider-ledger.js — provider 请求级账本（R13/P1-3）。
//
// 背景（loop/round-9/A-eval.md §5 P1-3）：`result.budget` 只有汇总（modelCalls/tokens/elapsedMs），
// 没有"这些调用分别发生在哪个会话/阶段"的记录，真模 run 无法逐会话对账。
//
// 本模块把 runner 已经记账的**逐会话 usage**（base 探测 / 候选探测 / 编辑器会话）摊平成
// `runs/<runId>/provider-requests.json`：
//   { ledgerVersion, runId, granularity, requestCount,
//     sessions:[{stage,label,sessionId,modelCalls,tokens,elapsedMs,perCall:[{index,tokens}]|null}],
//     totals:{modelCalls,tokens,elapsedMs}, budget:{...}, consistent:boolean, note }
//
// 纪律：
//   - 只用 runner 已有的 usage 数据，**不新增模型调用、不改预算语义**；
//   - `totals` 必须与 `result.budget` 相等（`consistent=true`）；不等时如实 `consistent=false`
//     （例如某路径在收口前丢了 usage），不伪造；
//   - `perCall` 来自 substrate 从 assistant/message 事件抽取的**每调用 tokens**（宿主暴露时）；
//     宿主不暴露时退化为 session 级（`granularity='session'`，`perCall=null`），不编造。
//   - 预算红线不变：账本只记录、不改变 any hard-stop。
//
// 纯函数 + node 内置；不发起模型调用。

export const PROVIDER_LEDGER_VERSION = 1
export const PROVIDER_LEDGER_FILENAME = 'provider-requests.json'

const num = (v) => (Number.isFinite(v) ? v : 0)

/**
 * 构造账本（纯函数）。
 * @param {object} record - RunRecord（finalize 前的状态：base/candidates/editor/budget）
 * @returns {object}
 */
export function buildProviderLedger(record) {
  const rec = record && typeof record === 'object' ? record : {}
  const rows = []
  const add = (stage, label, sessionId, usage) => {
    const u = (usage && typeof usage === 'object') ? usage : null
    if (!u) return
    const modelCalls = num(u.modelCalls)
    const tokens = num(u.tokens)
    if (modelCalls === 0 && tokens === 0) return
    const perCall = Array.isArray(u.calls) && u.calls.length === modelCalls
      ? u.calls.map((t, i) => ({ index: i + 1, tokens: Number.isFinite(t) ? t : null }))
      : null
    rows.push({
      stage,
      label: label || null,
      sessionId: sessionId || null,
      modelCalls,
      tokens,
      elapsedMs: Number.isFinite(u.elapsedMs) ? u.elapsedMs : null,
      perCall,
      ...(u.conservativeCall === true ? { conservativeCall: true } : {}),
      ...(Number.isFinite(u.mockCalls) && u.mockCalls > 0 ? { mockCalls: u.mockCalls } : {}),
    })
  }

  add('base-probe', 'base', rec.base && rec.base.sessionId, rec.base && rec.base.usage)
  if (rec.candidatesSource === 'probe') {
    for (const c of Array.isArray(rec.candidates) ? rec.candidates : []) {
      add('candidate-probe', c && c.label, c && c.sessionId, c && c.usage)
    }
  }
  // 编辑器会话（propose 阶段；失败/超时也记账——它确实发起过 provider 请求）。
  add('propose-editor', 'editor', rec.editor && rec.editor.sessionId, rec.editor && rec.editor.usage)

  const totals = {
    modelCalls: rows.reduce((n, r) => n + r.modelCalls, 0),
    tokens: rows.reduce((n, r) => n + r.tokens, 0),
    elapsedMs: rows.reduce((n, r) => n + (r.elapsedMs || 0), 0),
  }
  const budget = (rec.budget && typeof rec.budget === 'object') ? rec.budget : {}
  const budgetModelCalls = num(budget.modelCalls)
  const budgetTokens = num(budget.tokens)
  const consistent = totals.modelCalls === budgetModelCalls && totals.tokens === budgetTokens
  const granularity = rows.some((r) => Array.isArray(r.perCall) && r.perCall.length > 0)
    ? 'per-call+session'
    : 'session'
  return {
    ledgerVersion: PROVIDER_LEDGER_VERSION,
    runId: rec.runId || null,
    generatedAt: new Date().toISOString(),
    granularity,
    requestCount: totals.modelCalls,
    source: 'substrate usage (assistant/message events + session-file fallback); editor session from proposer usage',
    sessions: rows,
    totals,
    budget: {
      modelCalls: budgetModelCalls,
      tokens: budgetTokens,
      elapsedMs: num(budget.elapsedMs),
    },
    consistent,
    note: consistent
      ? 'sum(sessions) == result.budget; one session row per provider-backed session (per-call tokens when the host exposes them)'
      : 'MISMATCH: sum(sessions) != result.budget — evidence only, do not silently trust either side',
  }
}
