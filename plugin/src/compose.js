// plugin/src/compose.js — 由对比结果合成 successor + 决策。
//
// 依据 docs/30-interface.md §6 / §5（contrast.summary 引用）。
//
// 移植自 Harness² 论文 `core/selection.py::run_selection` 的"绑观察 + 待人工"思路（Apache-2.0, Google 2026）。
//
// 设计要点：
//   - **只在被探测过的候选上决策（R9/P0-1）**：k < 候选数时只有部分候选进过 probe；从未 probe 的
//     proposal 没有任何行为证据，**不得**被选中。候选集合按 `args.probedLabels`（runner 传入）过滤，
//     缺省回退到 `contrast.perCandidate` 的键（contrast 只可能含被探测候选），两者都没有时才视为
//     "探测集合未知"（向后兼容旧调用方）。被排除的候选写进 `decision.excluded`（未评估记录，不丢证据）。
//   - 决策策略（极简、确定性、可解释）：
//     1) 若有 fixed 候选 → **优先选它**：先按"regressions 最少（0 优先）"、再按 fixed 数最多排序；
//        即使有 regressions 也选有 fix 的（regressions 作为**代价**逐条列出），confidence=high/medium，
//        **绝不因未探测候选"regressions=0"而改选它**。
//     2) 否则若所有候选都无 fixed 且无 regressions → 选与 base 差异最大的（diff.alwaysOnCharDelta 绝对值最大）
//     3) 仍无解 → 保持 base（successor=null）
//   - `decision.why` 必须引用 `contrast.summary` 的具体行 + fixed 观察值（OBSERVATION）；不允许空泛
//   - `autoAdopt` 默认 false（就算 cfg.autoAdopt=true 也返回 adopted:false + pendingApproval:true）；
//     真正采纳由 Wrk5 的 `rsi_accept` + guard 负责（红线 4）
//   - 证据片段（evidence lines）取自 contrast.fixed/regressions/summary，含具体观察值

/**
 * 合成主入口。
 *
 * @param {object} _ctx - DSH ctx（保留给未来 wiring）
 * @param {{
 *   baseTree: Record<string,string>,
 *   candidates: Array<{ label: string, tree: Record<string,string>, diff?: object }>,
 *   contrast: { steps: number, fixed: Array<object>, regressions: Array<object>, summary: string, perCandidate?: object },
 *   probedLabels?: string[],                            // R9/P0-1：实际进过 probe 的候选 label（runner 传入）
 *   judge?: { verdicts: Array<{label:string, better:boolean, why:string, evidence:string}>, degraded?: boolean, reason?: string|null }, // R13/P1-5（缺省 = 无 judge，证据逐字不变）
 *   cfg?: { autoAdopt?: boolean, confidenceThreshold?: number },
 *   surface?: object,
 *   libraryIndex?: object,                              // 经验库检索结果（保留给未来 wiring）
 * }} args
 * @returns {Promise<{
 *   successor: Record<string,string>|null,
 *   decision: { label: string, why: string, evidence: string, confidence: 'high'|'medium'|'low',
 *               evaluatedLabels: string[], excluded: Array<{label:string, reason:string}> },
 *   adopted: false,
 *   pendingApproval: true,
 *   autoAdoptRequested: boolean,
 * }>}
 */
export async function compose(_ctx, args) {
  if (!args || typeof args !== 'object') {
    throw new Error('compose: args is required')
  }
  const cfg = args.cfg || {}
  const autoAdoptRequested = cfg.autoAdopt === true
  const contrastObj = (args.contrast && typeof args.contrast === 'object') ? args.contrast : null
  const candidates = Array.isArray(args.candidates) ? args.candidates : []
  const baseTree = (args.baseTree && typeof args.baseTree === 'object') ? args.baseTree : {}

  // 防御：contrast 缺失时返回 base-only 决策（不抛错，保证环可继续）
  if (!contrastObj) {
    return {
      successor: null,
      decision: {
        label: 'base',
        why: 'no contrast available; staying on base',
        evidence: 'contrast is missing',
        confidence: 'low',
      },
      adopted: false,
      pendingApproval: true,
      autoAdoptRequested,
    }
  }

  // R9/P0-1：候选集合必须限定为**实际被 probe 过**的候选；未探测 proposal 只留作 excluded 记录。
  const probedSet = resolveProbedLabelSet(args, contrastObj)
  const eligible = probedSet ? candidates.filter((c) => c && probedSet.has(c.label)) : candidates
  const excludedFromCandidates = probedSet
    ? candidates
      .filter((c) => !c || !probedSet.has(c.label))
      .map((c) => ({ label: (c && c.label) || '<unknown>', reason: 'not-probed' }))
    : []
  // runner 可显式传入"未进 probe 的 proposal"（compose 收到的候选已过滤时，这里仍留下未评估记录）。
  const declaredUnprobed = Array.isArray(args.unprobedCandidates)
    ? args.unprobedCandidates.map((x) => (typeof x === 'string'
      ? { label: x, reason: 'not-probed' }
      : { label: (x && x.label) || '<unknown>', reason: (x && x.reason) || 'not-probed' }))
    : []
  const excluded = []
  const seenExcluded = new Set()
  for (const e of [...declaredUnprobed, ...excludedFromCandidates]) {
    if (seenExcluded.has(e.label)) continue
    seenExcluded.add(e.label)
    excluded.push(e)
  }

  const { label, evidenceLines, confidence } = pickCandidate(contrastObj, eligible)
  const candidateTree = eligible.find((c) => c.label === label)
  const successor = candidateTree && label !== 'base' ? { ...candidateTree.tree } : null

  const why = buildWhy(label, contrastObj, evidenceLines)
  if (excluded.length > 0) {
    // 未探测候选只作"未评估记录"：出现在 decision 里可审计，但不参与选择、不进 why 的结论段。
    evidenceLines.push(`not evaluated (never probed, excluded from selection): ${excluded.map((e) => e.label).join(', ')}`)
  }

  // R13/P1-5：judge verdict 只作 **advisory evidence** 被消费——不改变选择权威（R9：只在已 probe
  // 候选上决策；未探测 label 的 verdict 一律忽略并记录）。judge 缺省/degraded 时**不追加任何证据行**
  // （默认路径逐字不变，三回放负控）。
  const judgeInfo = resolveJudgeVerdicts(args.judge, eligible, contrastObj, label)
  if (judgeInfo.lines.length > 0) evidenceLines.push(...judgeInfo.lines)
  // 有 judge 佐证且确定性选择本身只有 low 置信 → 升到 medium（不再更高：judge 不是 ground truth）。
  const finalConfidence = judgeInfo.agreesWithSelection === true && confidence === 'low' ? 'medium' : confidence

  return {
    successor,
    decision: {
      label,
      why,
      evidence: evidenceLines.join('\n'),
      confidence: finalConfidence,
      evaluatedLabels: eligible.map((c) => c.label),
      excluded,
      // 仅在 judge 被启用时出现（默认路径 decision 逐字不变）。
      ...(judgeInfo.present ? { judge: judgeInfo.summary } : {}),
    },
    adopted: false,
    pendingApproval: true,
    autoAdoptRequested,
  }
}

/* ---------------------------- internals ---------------------------- */

/**
 * 解析"实际被 probe 过的候选 label 集合"（R9/P0-1）。
 * 优先级：
 *   1) `args.probedLabels`（runner 显式传入 —— 唯一权威；空数组 = 一个都没探测过）；
 *   2) `contrast.perCandidate` 的键（contrast 只可能包含被探测候选的轨迹）；
 *   3) 都没有 → null（探测集合未知，调用方自行保证；向后兼容旧单测/旧工件）。
 * @returns {Set<string>|null}
 */
function resolveProbedLabelSet(args, contrastObj) {
  if (Array.isArray(args.probedLabels)) {
    return new Set(args.probedLabels.filter((x) => typeof x === 'string' && x))
  }
  const per = contrastObj && contrastObj.perCandidate && typeof contrastObj.perCandidate === 'object'
    ? Object.keys(contrastObj.perCandidate)
    : []
  return per.length > 0 ? new Set(per) : null
}

/**
 * 选候选的极简启发式 + 置信度。
 * `candidates` 已经过"只含被 probe 候选"过滤（见 resolveProbedLabelSet）。
 * @returns {{ label:string, evidenceLines:string[], confidence:'high'|'medium'|'low' }}
 */
function pickCandidate(contrastObj, candidates) {
  const fixed = Array.isArray(contrastObj.fixed) ? contrastObj.fixed : []
  const regressions = Array.isArray(contrastObj.regressions) ? contrastObj.regressions : []

  // 按 label 聚合 fixed / regressions
  const fixedByLabel = countByLabel(fixed)
  const regByLabel = countByLabel(regressions)

  const candLabels = candidates.map((c) => c.label)
  const evidence = []

  // 策略 1（R9/P0-1）：有 fixed 的候选**必须优先**——先 clean（regressions=0），再 fixed 最多，
  // 再 regressions 最少；regressions 作为代价列出，而不是把决策让给"零回归"的未探测候选。
  const withFix = candLabels
    .map((lbl) => ({ label: lbl, f: fixedByLabel.get(lbl) || 0, r: regByLabel.get(lbl) || 0 }))
    .filter((x) => x.f > 0)
  if (withFix.length > 0) {
    withFix.sort((a, b) =>
      Number(a.r !== 0) - Number(b.r !== 0)
      || b.f - a.f
      || a.r - b.r
      || a.label.localeCompare(b.label))
    const best = withFix[0]
    const matched = fixed.filter((x) => x.label === best.label).slice(0, 3)
    for (const f of matched) {
      if (f.kind === 'value-fix') {
        // R8/P0-1：evidence 带上 changeClass（VALUE_FIX/SIGN_FIX/TEXT_CHANGE）+ 两端数值，
        // 让 decision.json 能复核"为什么算 fix"（旧工件的 fixed 无 changeClass，退化为 [value-fix]）。
        const cls = f.changeClass ? `[value-fix:${f.changeClass}]` : '[value-fix]'
        const nums = Array.isArray(f.baseNumbers) && Array.isArray(f.candidateNumbers)
          ? ` (numbers ${JSON.stringify(f.baseNumbers)} -> ${JSON.stringify(f.candidateNumbers)})`
          : ''
        evidence.push(`step ${f.step} ${cls}: base OBSERVATION "${f.baseObservation}" -> ${best.label} OBSERVATION "${f.candidateObservation}"${nums}`)
      } else {
        evidence.push(`step ${f.step}: base ERROR "${f.baseError}" -> ${best.label} OBSERVATION "${f.candidateObservation}"`)
      }
    }
    if (best.r > 0) {
      // 有 fix 但有回归：仍选它（没有更好的已探测候选），把回归逐条列为**代价**。
      for (const r of regressions.filter((x) => x.label === best.label).slice(0, 2)) {
        evidence.push(`cost step ${r.step} [${r.kind}]: ${best.label} ERROR "${r.candidateError}" (base had "${r.baseObservation}")`)
      }
      evidence.push(`chose the candidate with a fix despite ${best.r} regression(s); regressions listed as cost`)
    }
    return { label: best.label, evidenceLines: evidence, confidence: best.r === 0 ? 'high' : 'medium' }
  }

  // 策略 2：所有候选都无 fixed 但有 regressions → 选 regressions 最少的（仅相对更好）
  const regScores = candLabels.map((lbl) => regByLabel.get(lbl) || 0)
  const minReg = Math.min(...regScores)
  if (minReg >= 0 && candLabels.length > 0 && regScores.some((x) => x > 0)) {
    const lbl = candLabels[regScores.indexOf(minReg)]
    const matched = regressions.filter((x) => x.label === lbl).slice(0, 3)
    for (const r of matched) {
      evidence.push(`step ${r.step} [${r.kind}]: ${lbl} ERROR "${r.candidateError}" (base had "${r.baseObservation}")`)
    }
    return {
      label: lbl,
      evidenceLines: evidence.length > 0 ? evidence : [`${lbl} had the fewest regressions (${minReg})`],
      confidence: 'low',
    }
  }

  // 策略 3：与 base 差异最大（alwaysOnCharDelta 绝对值最大）的候选作为"中性提出"
  let maxDelta = -Infinity
  let deltaLabel = 'base'
  for (const c of candidates) {
    const d = (c && c.diff && typeof c.diff.alwaysOnCharDelta === 'number') ? c.diff.alwaysOnCharDelta : 0
    if (Math.abs(d) > maxDelta) {
      maxDelta = Math.abs(d)
      deltaLabel = (c && c.label) || 'base'
    }
  }
  evidence.push(`no fix and no regression signal; falling back to largest-diff candidate '${deltaLabel}' (|Δ|=${maxDelta})`)
  return { label: deltaLabel, evidenceLines: evidence, confidence: 'low' }
}

function countByLabel(arr) {
  const m = new Map()
  for (const x of arr) {
    const lbl = x && x.label
    if (!lbl) continue
    m.set(lbl, (m.get(lbl) || 0) + 1)
  }
  return m
}

function buildWhy(label, contrastObj, evidenceLines) {
  const summaryHead = String(contrastObj.summary || '').split(/\r?\n/)[0] || ''
  const fixedCount = Array.isArray(contrastObj.fixed) ? contrastObj.fixed.length : 0
  const regCount = Array.isArray(contrastObj.regressions) ? contrastObj.regressions.length : 0
  const parts = []
  parts.push(`chose '${label}' based on ${fixedCount} fixed vs ${regCount} regressions across ${contrastObj.steps} base steps`)
  if (summaryHead) parts.push(`summary: ${summaryHead}`)
  for (const ln of evidenceLines.slice(0, 3)) parts.push(`- ${ln}`)
  return parts.join('\n')
}

/**
 * 取某候选在 contrast 里对齐到的两端观察（fixed 优先，其次 deltas）。
 * @returns {string|null}
 */
function observationPair(contrastObj, label) {
  const fixed = Array.isArray(contrastObj && contrastObj.fixed) ? contrastObj.fixed : []
  const deltas = Array.isArray(contrastObj && contrastObj.deltas) ? contrastObj.deltas : []
  const hit = fixed.find((x) => x && x.label === label) || deltas.find((x) => x && x.label === label)
  if (!hit) return null
  return `base OBSERVATION "${hit.baseObservation}" -> ${label} OBSERVATION "${hit.candidateObservation}"`
}

/**
 * R13/P1-5：把 judge verdict 转成 **advisory evidence**（不改变选择权威）。
 *
 * 纪律：
 *   - 只接受**已 probe** 候选（eligible）的 verdict；未探测 label 的 verdict 一律忽略并记录（R9 负控）。
 *   - degraded / 无 verdicts → 一行 degraded 说明（不阻塞主流程）。
 *   - 每条接受 verdict 引用判词 +（能对齐时）两端 OBSERVATION；judge 偏好别的已 probe 候选时只记录
 *     "advisory only"，绝不改选（确定性选择器仍是权威，R9）。
 *   - `judge` 缺省时 `present:false`、`lines:[]` → 调用方不追加任何内容（默认路径逐字不变）。
 *
 * @param {object|undefined} judge - `{verdicts, degraded, reason}`
 * @param {Array<{label:string}>} eligible - 实际被 probe 的候选
 * @param {object} contrastObj
 * @param {string} chosenLabel - 确定性选择器已选中的 label
 */
function resolveJudgeVerdicts(judge, eligible, contrastObj, chosenLabel) {
  if (!judge || typeof judge !== 'object') {
    return { present: false, lines: [], agreesWithSelection: null, summary: null }
  }
  const verdicts = Array.isArray(judge.verdicts) ? judge.verdicts : []
  const eligibleLabels = new Set((Array.isArray(eligible) ? eligible : []).map((c) => c && c.label).filter(Boolean))
  const summary = {
    enabled: true,
    degraded: judge.degraded === true,
    verdicts: verdicts.length,
    accepted: [],
    ignored: [],
    agreesWithSelection: null,
  }
  const lines = []
  if (judge.degraded === true || verdicts.length === 0) {
    const why = judge.reason ? `: ${judge.reason}` : ''
    lines.push(`judge: degraded (no structured verdicts${why}) — deterministic selector used`)
    return { present: true, lines, agreesWithSelection: null, summary }
  }
  const accepted = []
  const ignored = []
  for (const v of verdicts) {
    if (!v || typeof v.label !== 'string') continue
    if (!eligibleLabels.has(v.label)) { ignored.push(v.label); continue }
    accepted.push(v)
  }
  for (const v of accepted.slice(0, 2)) {
    const pair = observationPair(contrastObj, v.label)
    lines.push(
      `judge verdict [${v.label}]: better=${v.better === true} — "${String(v.why || '').slice(0, 240)}"; ` +
      `${pair || 'no aligned OBSERVATION'}`,
    )
  }
  if (ignored.length > 0) {
    lines.push(`judge verdict(s) ignored (candidate not probed, R9): ${[...new Set(ignored)].join(', ')}`)
  }
  const betterLabels = [...new Set(accepted.filter((v) => v.better === true).map((v) => v.label))]
  const agrees = betterLabels.includes(chosenLabel)
  const preferredOther = betterLabels.find((l) => l !== chosenLabel)
  if (preferredOther) {
    // judge 与确定性选择器不一致时**不改选**：只记录 advisory，selection 仍由 pickCandidate 决定（R9）。
    lines.push(`judge preferred '${preferredOther}' over chosen '${chosenLabel}' (advisory only — deterministic selector stays authoritative, R9)`)
  }
  summary.accepted = accepted.map((v) => v.label)
  summary.ignored = [...new Set(ignored)]
  summary.agreesWithSelection = agrees ? true : (preferredOther ? false : null)
  return { present: true, lines, agreesWithSelection: summary.agreesWithSelection, summary }
}