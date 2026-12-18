// plugin/src/reflect.js — 把决策 + 对比蒸馏成 EXPERIENCE 片段。
//
// 依据 docs/30-interface.md §6（reflect）/ §2（EXPERIENCE.md 结构）。
//
// 移植自 Harness² 论文 `core/selection.py::reflect_adoption` + `_distil` 思路（Apache-2.0, Google 2026）。
//
// 设计要点：
//   - 模板化生成（deterministic）—— 0 模型调用
//   - evidence 必须引用 contrast 观察（fixed/regressions/denials/summary）
//   - cue/lesson 用任务文本 + 决策标签拼出（不含评分词；先过 filterGraderVerdicts 风格守卫）
//   - **lesson 必须与 contrast.fixed 一致（R9/P0-2）**：`fixed>0` 时只能陈述"修复了什么"，
//     不得再输出 "did not fix"（R8 真模环的 lesson 与 fixed=1 自相矛盾，会写错候选经验）；
//     cue 指向**产出 fix 的候选**（缺省回退 decision.label）；regressions / sandbox denials 单列。
//   - 无有效证据 / 经验命中 grader 软过滤 → 返回**结构化空结果**（不是裸 null）：
//       { status:'no-signal', reason:'no-evidence', detail:{fixed,regressions,denials}, experience:null }
//       { status:'filtered',  reason:'grader-keyword', detail:{keywords,fields}, experience:null }
//     两种 null 成因必须可区分（R6/P1-1：此前 `:41` 与 `:54` 共用同一 null 出口，下游无法审计）。
//   - 有证据且未被过滤 → { status:'experience', experience, text, reason:null }
//   - confidence 高/中/低 与 `decision.confidence` 对齐

/**
 * 生成经验条目（结构化结果，永不返回裸 null）。
 *
 * @param {{
 *   task: object|string,
 *   decision: { label: string, why?: string, evidence?: string, confidence?: 'high'|'medium'|'low' },
 *   contrast: { summary?: string, fixed?: Array<object>, regressions?: Array<object>, steps?: number },
 *   judge?: { verdicts: Array<{label:string, better:boolean, why:string, evidence:string}>, degraded?: boolean, reason?: string|null }, // R13/P1-5（缺省 = 不追加任何行）
 *   cfg?: object,
 *   mode?: 'deterministic'|'real',
 * }} input
 * @returns {Promise<{
 *   status: 'experience'|'no-signal'|'filtered',
 *   reason: string|null,
 *   experience: { cue:string, lesson:string, evidence:string, confidence:string }|null,
 *   text: string|null,
 *   detail?: object,
 * }>}
 */
export async function reflect(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('reflect: input is required')
  }
  const mode = input.mode === 'real' ? 'real' : 'deterministic'
  const decision = (input.decision && typeof input.decision === 'object') ? input.decision : {}
  const contrast = (input.contrast && typeof input.contrast === 'object') ? input.contrast : {}
  const task = input.task

  // 无有效证据 → 结构化 no-signal（不进库）。
  // 判定：必须有 fixed > 0 或 regressions > 0 才算"有效证据"。
  // 仅靠空 summary/0 round 不能算证据（空轨迹下的 summary 是"全部为空"，不是观察）。
  const fixedCount = Array.isArray(contrast.fixed) ? contrast.fixed.length : 0
  const regCount = Array.isArray(contrast.regressions) ? contrast.regressions.length : 0
  const denialCount = Array.isArray(contrast.denials) ? contrast.denials.length : 0
  if (fixedCount === 0 && regCount === 0) {
    return {
      status: 'no-signal',
      reason: 'no-evidence',
      experience: null,
      text: null,
      detail: { fixed: fixedCount, regressions: regCount, denials: denialCount },
    }
  }

  // real 模式当前也用同模板（0 模型蒸馏留到后续迭代；模板已满足"决策绑定观察"的入库要求）。
  // 后续若接入 LLM 蒸馏，应在 outputSchema 失败时回落到本模板，而不是返回空结果。
  const cue = buildCue(task, decision, contrast)
  const lesson = buildLesson(decision, contrast)
  const evidence = buildEvidence(decision, contrast, input.judge)
  const confidence = normalizeConfidence(decision.confidence)

  // 体验段也要避免评分词（library.add 也会二次过滤）；命中记录**软过滤**而不是冒充"无信号"。
  const fields = { cue, lesson, evidence }
  const blob = `${cue}\n${lesson}\n${evidence}`
  const keywords = graderKeywordsIn(blob)
  if (keywords.length > 0) {
    return {
      status: 'filtered',
      reason: 'grader-keyword',
      experience: null,
      text: null,
      detail: {
        keywords,
        fields: Object.keys(fields).filter((k) => graderKeywordsIn(fields[k]).length > 0),
      },
    }
  }

  const experience = { cue, lesson, evidence, confidence }
  const text = renderExperienceText(experience, decision)

  return { status: 'experience', reason: null, experience, text }
}

/* ---------------------------- internals ---------------------------- */

/**
 * cue 指向**产出 fix 的候选**（R9/P0-2）：decision.label 在修复前可能指向别的候选（compose 选错时），
 * 但经验讲的是"哪份 harness 修了什么"，所以有 fixed 时优先用 fixed[0].label。
 */
function buildCue(task, decision, contrast) {
  const t = shortTask(task)
  const fixed = Array.isArray(contrast && contrast.fixed) ? contrast.fixed : []
  const lbl = (fixed[0] && fixed[0].label) || decision.label || 'base'
  return `task: ${t} → proposed harness '${lbl}'`
}

function buildLesson(decision, contrast) {
  const fixed = Array.isArray(contrast.fixed) ? contrast.fixed : []
  const fixedCount = fixed.length
  const regCount = Array.isArray(contrast.regressions) ? contrast.regressions.length : 0
  const denialCount = Array.isArray(contrast.denials) ? contrast.denials.length : 0
  const fixLabel = (fixed[0] && fixed[0].label) || decision.label || 'base'
  const denialNote = denialCount > 0
    ? `; ${denialCount} sandbox denial(s) recorded separately (not behavior regressions)`
    : ''
  if (fixedCount > 0) {
    // R8/P0-1：区分 ERROR 修复与输出变化（value-fix:VALUE_FIX/SIGN_FIX/TEXT_CHANGE），
    // 不把 signed-zero 之类的输出修复说成"base error"。
    const classes = [...new Set(fixed.map((f) => f.changeClass || (f.kind === 'value-fix' ? 'VALUE_FIX' : 'ERROR_RESOLVED')))]
    const regNote = regCount === 0
      ? 'with no regressions observed'
      : `with ${regCount} regression(s) listed separately as cost`
    return `harness '${fixLabel}' fixed ${fixedCount} observation issue(s) (${classes.join(', ')}) ${regNote}${denialNote}`
  }
  if (regCount > 0) {
    return `harness '${decision.label || 'base'}' produced no fix and introduced ${regCount} new issue(s)${denialNote}`
  }
  return `harness '${decision.label || 'base'}' produced no measurable behavior change vs base`
}

function buildEvidence(decision, contrast, judge) {
  const lines = []
  const summary = String(contrast.summary || '').trim()
  if (summary) {
    lines.push(summary.split(/\r?\n/).slice(0, 5).join('\n'))
  }
  if (Array.isArray(contrast.fixed)) {
    for (const f of contrast.fixed.slice(0, 3)) {
      if (f.kind === 'value-fix') {
        // R8/P0-1：value-fix 没有 baseError；旧模板会渲染成 "base ERROR \"undefined\""。
        const cls = f.changeClass ? `/${f.changeClass}` : ''
        lines.push(`step ${f.step} [${f.label}, value-fix${cls}]: base OBSERVATION "${f.baseObservation}" -> candidate OBSERVATION "${f.candidateObservation}"`)
      } else {
        lines.push(`step ${f.step} [${f.label}]: base ERROR "${f.baseError}" -> OBSERVATION "${f.candidateObservation}"`)
      }
    }
  }
  // R9/P0-2：regressions 与 sandbox denials **单列**（denial 是策略拒绝，不是行为回归）。
  if (Array.isArray(contrast.regressions)) {
    for (const r of contrast.regressions.slice(0, 2)) {
      lines.push(`regression step ${r.step} [${r.label}]: "${r.candidateError}"`)
    }
  }
  if (Array.isArray(contrast.denials)) {
    for (const d of contrast.denials.slice(0, 2)) {
      lines.push(`sandbox denial step ${d.step} [${d.label}]: "${d.error}" (policy rejection, not a behavior regression)`)
    }
  }
  // R13/P1-5：judge verdict 作证据（advisory）；judge 缺省时**不追加任何行**（默认经验逐字不变）。
  for (const ln of buildJudgeLines(judge, contrast)) lines.push(ln)
  // 一定要带上决策 why（"绑定观察"）
  if (decision.why) {
    lines.push(`decision: ${String(decision.why).split(/\r?\n/).slice(0, 2).join(' / ')}`)
  }
  return lines.join('\n')
}

/**
 * judge verdict → 经验 evidence 行（R13/P1-5）。仅启用 judge 时出现；degraded 也只留一行说明。
 * cue/lesson **不因 judge 改变**（lesson 仍由 contrast.fixed 决定；负控：fixed>0 不得出现 "did not fix"）。
 */
function buildJudgeLines(judge, contrast) {
  if (!judge || typeof judge !== 'object') return []
  const verdicts = Array.isArray(judge.verdicts) ? judge.verdicts : []
  if (judge.degraded === true || verdicts.length === 0) {
    return [`judge: degraded (${judge.reason || 'no structured verdicts'}) — template reflect used`]
  }
  const lines = []
  for (const v of verdicts.slice(0, 2)) {
    const pair = observationPair(contrast, v && v.label)
    lines.push(`judge verdict [${v && v.label}]: better=${v && v.better === true} — "${String((v && v.why) || '').slice(0, 200)}"; ${pair || 'no aligned OBSERVATION'}`)
  }
  return lines
}

/** 取某候选在 contrast 里对齐到的两端观察（fixed 优先，其次 deltas；与 compose 同式）。 */
function observationPair(contrast, label) {
  const fixed = Array.isArray(contrast && contrast.fixed) ? contrast.fixed : []
  const deltas = Array.isArray(contrast && contrast.deltas) ? contrast.deltas : []
  const hit = fixed.find((x) => x && x.label === label) || deltas.find((x) => x && x.label === label)
  if (!hit) return null
  return `base OBSERVATION "${hit.baseObservation}" -> ${label} OBSERVATION "${hit.candidateObservation}"`
}

function renderExperienceText(exp, decision) {
  return [
    `- cue: ${exp.cue}`,
    `- lesson: ${exp.lesson}`,
    `- evidence: ${exp.evidence.replace(/\n/g, ' / ')}`,
    `- confidence: ${exp.confidence}`,
    `(decision.label=${decision.label || 'base'})`,
  ].join('\n')
}

function shortTask(task) {
  if (task == null) return '<unknown task>'
  const s = typeof task === 'string' ? task : JSON.stringify(task)
  return s.length > 160 ? s.slice(0, 159) + '…' : s
}

function normalizeConfidence(c) {
  const v = String(c || '').toLowerCase()
  if (v === 'high' || v === 'medium' || v === 'low') return v
  return 'medium'
}

const GRADER_KW = ['grader', 'rubric', 'reference_answer', '评分', '判分', '打分', '得分', '正确率']

/** 返回命中的评分词（小写比较；空数组 = 未命中）。 */
export function graderKeywordsIn(s) {
  const t = String(s || '').toLowerCase()
  const hits = []
  for (const k of GRADER_KW) {
    if (t.includes(k.toLowerCase())) hits.push(k)
  }
  return hits
}