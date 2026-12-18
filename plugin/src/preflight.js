// plugin/src/preflight.js — 花钱/建会话前的健康检查（docs/30-interface.md §4）。
// 原则：能查的查；查不到的记 warning，不误报失败（fail-open on unverifiable, fail-closed on invalid params）。

export const PREFLIGHT_VERSION = '1.0'

const okCheck = (name, detail = '') => ({ name, ok: true, detail })
const badCheck = (name, detail = '') => ({ name, ok: false, detail })
const warnCheck = (name, detail = '') => ({ name, ok: true, warning: true, detail })

/**
 * @returns {Promise<{ ok: boolean, checks: Array<{name:string, ok:boolean, detail:string, warning?:boolean}> }>}
 */
export async function preflight(ctx, cfg = {}) {
  const checks = []

  // 1) 参数合法性（失败即 fail-closed）
  const k = Number(cfg.k ?? 1)
  if (!Number.isInteger(k) || k < 1 || k > 2) checks.push(badCheck('k', `k must be integer in [1,2], got ${JSON.stringify(cfg.k)}`))
  else checks.push(okCheck('k', String(k)))

  const budget = cfg.budget || {}
  if (budget.modelCalls != null && !(Number.isFinite(budget.modelCalls) && budget.modelCalls >= 0)) {
    checks.push(badCheck('budget.modelCalls', `invalid: ${JSON.stringify(budget.modelCalls)}`))
  } else if (budget.tokens != null && !(Number.isFinite(budget.tokens) && budget.tokens >= 0)) {
    checks.push(badCheck('budget.tokens', `invalid: ${JSON.stringify(budget.tokens)}`))
  } else {
    checks.push(okCheck('budget', JSON.stringify(budget)))
  }

  if (cfg.autoAdopt !== undefined && typeof cfg.autoAdopt !== 'boolean') {
    checks.push(badCheck('autoAdopt', `must be boolean, got ${JSON.stringify(cfg.autoAdopt)}`))
  } else {
    checks.push(okCheck('autoAdopt', String(Boolean(cfg.autoAdopt))))
  }

  // 2) 服务面（缺失 fail-closed；形状不可判定则 warning）
  const agents = ctx && ctx.agents
  if (!agents || typeof agents.create !== 'function') checks.push(badCheck('agents.create', 'ctx.agents.create unavailable (inject missing?)'))
  else checks.push(okCheck('agents.create'))

  if (!ctx || !ctx.sessionQuery) checks.push(warnCheck('sessionQuery', 'unavailable — trajectory falls back to session JSONL'))
  else checks.push(okCheck('sessionQuery'))

  // 4.5) 目标 session 冲突（同 session 单写句柄；目标已存在则 fail）
  if (cfg.sessionId) {
    try {
      if (ctx && ctx.sessionQuery && typeof ctx.sessionQuery.listSessions === 'function') {
        const sessions = await ctx.sessionQuery.listSessions()
        const ids = sessions.map((s) => (s && (s.header && s.header.id || s.id)) || s)
        const hit = ids.some((id) => String(id) === String(cfg.sessionId))
        if (hit) checks.push(badCheck('session.conflict', `session ${cfg.sessionId} already exists`))
        else checks.push(okCheck('session.conflict', `session ${cfg.sessionId} not in corpus`))
      } else {
        checks.push(warnCheck('session.conflict', 'listSessions unavailable — cannot verify'))
      }
    } catch (e) {
      checks.push(warnCheck('session.conflict', String(e && e.message ? e.message : e)))
    }
  } else {
    checks.push(okCheck('session.conflict', 'no target sessionId'))
  }

  // 3) provider/model 目录（尽力而为；API 形状未冻结时只记 warning）
  const llm = ctx && ctx.llm
  if (!llm) {
    checks.push(warnCheck('llm', 'ctx.llm unavailable — skip provider catalog check'))
  } else {
    let listed = false
    for (const m of ['listProviders', 'listModels']) {
      if (typeof llm[m] !== 'function') continue
      try {
        const out = await llm[m]()
        const n = Array.isArray(out) ? out.length : (out && typeof out === 'object' ? Object.keys(out).length : 0)
        checks.push(okCheck(`llm.${m}`, `${n} entries`))
        listed = true
      } catch (e) {
        checks.push(warnCheck(`llm.${m}`, String(e && e.message ? e.message : e)))
      }
    }
    if (!listed) checks.push(warnCheck('llm.catalog', 'no listProviders/listModels method'))
  }

  // 4) 工作区可写（runs/）
  try {
    const { promises: fsp } = await import('node:fs')
    const path = await import('node:path')
    const dir = path.resolve(process.cwd(), cfg.runsDir || 'runs', '_preflight')
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, '.ok'), String(Date.now()), 'utf8')
    checks.push(okCheck('workspace.runs', dir))
  } catch (e) {
    checks.push(badCheck('workspace.runs', `not writable: ${e && e.message ? e.message : e}`))
  }

  return { ok: checks.every((c) => c.ok), checks }
}

/** 把 checks 渲染成一段可读文本（工具输出用）。 */
export function renderPreflight(result) {
  const lines = [`preflight: ${result.ok ? 'PASS' : 'FAIL'}`]
  for (const c of result.checks) {
    lines.push(`${c.ok ? (c.warning ? '⚠' : '✔') : '✖'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
  }
  return lines.join('\n')
}
