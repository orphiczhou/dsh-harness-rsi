// plugin/src/contrast.js — 行为对比（diff + judge stub）。
//
// 依据 docs/30-interface.md §5 / §6（probe.contrast / compose / reflect）。
//
// 移植自 Harness² 论文 `core/selection.py` 的 `_render_pool` + `_distil` 思路（Apache-2.0, Google 2026）。
// 本 POC **不实现真 judge**（G2 之前用模板化退化）；G2 接真 judge 时按 docs/30-interface.md §5 接入。
//
// 设计要点：
//   - 把统一轨迹归一化为"逻辑步"（round = 一个 [ACTION] + 紧随的 [OBSERVATION]/[ERROR]）
//   - 用 LCS 在 round 序列上对齐（按 kind）；META 不参与对齐（仅用于审计）
//   - fixed = base.round.kind='error' 且候选 round.kind='success'（修复 ERROR）
//           + value-fix = 两 round 都是 success 但**输出确实变了**（见下条分类）
//   - regressions = 反向（base success, candidate error）+ 候选新增的 error round
//   - **sandbox denial 单列（R9/P1-1）**：候选轨迹里被**本插件工具沙箱策略**拒绝的工具调用
//     （如 `harness-rsi sandbox: tool "read" is not allowed in this session`）记为 `denials[]`，
//     **不计入行为回归**（它不是"候选把任务做坏了"，而是模型尝试了本会话禁用的工具）；判据复用
//     `substrate.js::classifyToolError`（单一来源）。真正的 ERROR（ReferenceError/ENOENT/非零退出…）
//     仍计回归；**base 探测**的工具错误仍由 probe/substrate 判 fatal（本文件不改变该语义）。
//   - **value-fix 分类（R8/P0-1）**：`classifyObservationDelta(baseLine, candLine)` 先按十进制
//     **精确**比较数值（不经 Number() 浮点归一化），并把符号位/负零单列；只有"值/符号/文本确有
//     变化"才算 fix，纯格式差（`1.0` vs `1.00`）记 FORMAT_ONLY **不算 fix**：
//       SAME         字节相同（或数值与文本形状都相同）→ 不算 fix
//       FORMAT_ONLY  数值精确相等、文本形状相同，仅小数位/尾零等格式差 → **不算 fix**
//       MINOR_TEXT   数值相等、文本有轻微差异（相似度≥0.5）→ 不算 fix
//       VALUE_FIX    数值量级/数量变了 → fix（既有语义：行为 delta）
//       SIGN_FIX     量级相同但符号变了；`-0.00 → 0.00` 属"负零 → 规范零"→ fix
//       TEXT_CHANGE  无（或相等）数值但非数字文本显著不同（相似度<0.5）→ fix（既有语义）
//     所有非 SAME 的对齐对都写进 `deltas`（含 changeClass/isFix/两端 raw 数值），summary 里
//     也列出"未计 fix 的 delta"，便于 contrast.json / decision.json 复核。
//   - summary 必须含**具体观察**：step 编号、ERROR 文摘、OBSERVATION 文摘（带数值/文本片段）
//   - judge() 退化实现：返回 `{verdicts:[], degraded:true}`；G2 前补真 judge

import { classifyToolError } from './substrate.js'


/**
 * 在统一轨迹文本上做行为对比。
 *
 * @param {{
 *   base: { trajectory: string, label?: string },
 *   candidates: Array<{ label: string, trajectory: string, ok?: boolean, error?: string }>,
 * }} input
 * @returns {{
 *   steps: number,
 *   changed: string[],
 *   fixed: Array<{ step: number, label: string, kind: 'error-resolved'|'value-fix', changeClass?: 'VALUE_FIX'|'SIGN_FIX'|'TEXT_CHANGE', baseError?: string, candidateObservation: string, baseObservation?: string, baseNumbers?: string[], candidateNumbers?: string[], reason?: string }>,
 *   regressions: Array<{ step: number, label: string, kind: 'regression'|'new-error', baseObservation: string, candidateError: string }>,
 *   deltas: Array<{ step: number, label: string, changeClass: 'FORMAT_ONLY'|'MINOR_TEXT'|'VALUE_FIX'|'SIGN_FIX'|'TEXT_CHANGE', isFix: boolean, reason: string, baseObservation: string, candidateObservation: string, baseNumbers: string[], candidateNumbers: string[], normalizedBase: string, normalizedCandidate: string }>,
 *   denials: Array<{ step: number, label: string, kind: 'sandbox-denial', baseObservation: string, error: string }>,
 *   summary: string,
 *   perCandidate: Record<string,{ stepsMatched:number, errors:number, observations:number, denials:number, ok:boolean }>,
 * }}
 */
export function contrast({ base, candidates }) {
  if (!base || typeof base.trajectory !== 'string') {
    throw new Error('contrast: base.trajectory (string) is required')
  }
  const candList = Array.isArray(candidates) ? candidates : []

  const baseRounds = toRounds(parseSteps(base.trajectory))
  const perCand = []
  for (const c of candList) {
    const traj = (c && typeof c.trajectory === 'string') ? c.trajectory : ''
    const rounds = toRounds(parseSteps(traj))
    perCand.push({ cand: c, rounds })
  }

  /** @type {Array<{ step:number, label:string, kind:string, baseError?:string, baseObservation?:string, candidateObservation:string, candidateError?:string }>} */
  const fixed = []
  /** @type {Array<{ step:number, label:string, kind:'regression'|'new-error', baseObservation:string, candidateError:string }>} */
  const regressions = []
  /** @type {Array<{ step:number, label:string, kind:'sandbox-denial', baseObservation:string, error:string }>} */
  const denials = []
  /** @type {Array<object>} success/success 对齐对的分类（含未计 fix 的 FORMAT_ONLY；R8/P0-1） */
  const deltas = []
  /** @type {string[]} */
  const changed = []
  /** @type {Record<string,{ stepsMatched:number, errors:number, observations:number, ok:boolean }>} */
  const perCandidate = {}

  for (const { cand, rounds } of perCand) {
    const label = cand.label || '<unknown>'
    const matched = lcsAlignRounds(baseRounds, rounds)
    let candStepsMatched = 0
    let candErrors = 0
    let candObservations = 0
    let candDenials = 0

    // matched[i] = base round index matched with candidate round index, or -1
    for (let i = 0; i < matched.length; i += 1) {
      const bIdx = matched[i]
      const cIdx = i
      const cr = rounds[cIdx]
      candErrors += cr.kind === 'error' ? 1 : 0
      candObservations += cr.kind === 'success' ? 1 : 0
      if (bIdx >= 0) {
        candStepsMatched += 1
        const br = baseRounds[bIdx]
        if (br.kind === 'error' && cr.kind === 'success') {
          // 修复：base 出错 → 候选成功
          fixed.push({
            step: bIdx + 1, // 1-based for human
            label,
            kind: 'error-resolved',
            baseError: truncate(br.lastLine, 120),
            candidateObservation: truncate(cr.lastLine, 120),
          })
        } else if (br.kind === 'success' && cr.kind === 'error') {
          // 回归：base 成功 → 候选出错；但**沙箱策略拒绝**不是行为回归（R9/P1-1），单列 denials。
          if (classifyToolError(cr.lastLine) === 'sandbox-denial') {
            candDenials += 1
            denials.push({
              step: cIdx + 1,
              label,
              kind: 'sandbox-denial',
              baseObservation: truncate(br.lastLine, 120),
              error: truncate(cr.lastLine, 120),
            })
          } else {
            regressions.push({
              step: cIdx + 1,
              label,
              kind: 'regression',
              baseObservation: truncate(br.lastLine, 120),
              candidateError: truncate(cr.lastLine, 120),
            })
          }
        } else if (br.kind === 'success' && cr.kind === 'success') {
          // 值修复 / 行为 delta：两 round 都成功但输出确实变了。
          // R8/P0-1：不再用 Number() 归一化（会把 "-0.00" 与 "0.00" 抹成同值）；
          // 精确十进制比较 + 符号/负零单列 + 纯格式差不算 fix（详见文件头）。
          const delta = classifyObservationDelta(br.lastLine, cr.lastLine)
          if (delta.changeClass !== 'SAME') {
            deltas.push({
              step: bIdx + 1,
              label,
              changeClass: delta.changeClass,
              isFix: delta.isFix,
              reason: delta.reason,
              baseObservation: truncate(br.lastLine, 120),
              candidateObservation: truncate(cr.lastLine, 120),
              baseNumbers: delta.baseNumbers,
              candidateNumbers: delta.candidateNumbers,
              normalizedBase: delta.normalizedBase,
              normalizedCandidate: delta.normalizedCandidate,
            })
          }
          if (delta.isFix) {
            fixed.push({
              step: bIdx + 1,
              label,
              kind: 'value-fix',
              changeClass: delta.changeClass,
              reason: delta.reason,
              baseObservation: truncate(br.lastLine, 120),
              candidateObservation: truncate(cr.lastLine, 120),
              baseNumbers: delta.baseNumbers,
              candidateNumbers: delta.candidateNumbers,
            })
          }
        }
      } else {
        // 候选独有 round
        if (cr.kind === 'error') {
          if (classifyToolError(cr.lastLine) === 'sandbox-denial') {
            // R9/P1-1：策略拒绝 → denials[] 证据，不计行为回归。
            candDenials += 1
            denials.push({
              step: cIdx + 1,
              label,
              kind: 'sandbox-denial',
              baseObservation: '(no corresponding base round)',
              error: truncate(cr.lastLine, 120),
            })
          } else {
            regressions.push({
              step: cIdx + 1,
              label,
              kind: 'new-error',
              baseObservation: '(no corresponding base round)',
              candidateError: truncate(cr.lastLine, 120),
            })
          }
        }
      }
    }

    // base 独有的 round（候选没对齐到的）—— 视作"候选未到达"
    const baseMatched = new Set(matched.filter((x) => x >= 0))
    let candMissed = 0
    for (let i = 0; i < baseRounds.length; i += 1) {
      if (!baseMatched.has(i)) candMissed += 1
    }
    if (candMissed > 0) {
      changed.push(`${label}: missed ${candMissed} base round(s)`)
    }

    perCandidate[label] = {
      stepsMatched: candStepsMatched,
      errors: candErrors,
      observations: candObservations,
      denials: candDenials,
      ok: cand.ok !== false,
    }
  }

  const summary = buildSummary({
    baseRounds,
    baseLabel: base.label || 'base',
    candidates: candList,
    perCand: perCand.map((p) => ({ label: (p.cand.label || '<unknown>'), rounds: p.rounds })),
    fixed,
    regressions,
    denials,
    deltas,
    changed,
  })

  return {
    steps: baseRounds.length,
    changed,
    fixed,
    regressions,
    deltas,
    denials,
    summary,
    perCandidate,
  }
}

/**
 * 结构化 judge（R13/P1-4 起实现在 `./judge.js`）。
 *
 * 默认 disabled（`cfg.judge.enabled !== true`）时返回与历史 stub **逐字相同**的
 * `{ verdicts: [], degraded: true, reason: 'judge not yet wired (G2 milestone)' }`；
 * 启用时才新增一个 judge 子会话（计入 budget），结构化失败降级为 `{verdicts:[],degraded:true}`
 * 且不阻塞主流程。保留此处 re-export 以兼容既有调用方与单测（contrast.test.js 的 degradation 用例）。
 */
export { judge } from './judge.js'

/* ---------------------------- internals ---------------------------- */

/**
 * 解析统一文法轨迹为步骤数组（不归并）。
 * - [ACTION] line → { kind:'action', text }
 * - [OBSERVATION] line → { kind:'observation', text }
 * - [ERROR] line → { kind:'error', text }
 * - [META] line → { kind:'meta', text }（不参与对齐）
 * 其它行折进上一非 meta 步骤（让多行输入/输出对齐更稳）。
 *
 * @param {string} text
 * @returns {Array<{ kind:'action'|'observation'|'error'|'meta', text:string }>}
 */
export function parseSteps(text) {
  /** @type {Array<{ kind:string, text:string }>} */
  const out = []
  const lines = String(text || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i]
    if (/^\[ACTION\]\s/.test(ln)) {
      out.push({ kind: 'action', text: ln.replace(/^\[ACTION\]\s*/, '').trim() })
    } else if (/^\[OBSERVATION\]\s/.test(ln)) {
      out.push({ kind: 'observation', text: ln.replace(/^\[OBSERVATION\]\s*/, '').trim() })
    } else if (/^\[ERROR\]\s/.test(ln)) {
      out.push({ kind: 'error', text: ln.replace(/^\[ERROR\]\s*/, '').trim() })
    } else if (/^\[META\]\s/.test(ln)) {
      out.push({ kind: 'meta', text: ln.replace(/^\[META\]\s*/, '').trim() })
    } else if (ln.trim() !== '') {
      // 其它非空行折进上一非 meta 步骤
      if (out.length > 0 && out[out.length - 1].kind !== 'meta') {
        out[out.length - 1].text += '\n' + ln
      }
    }
  }
  return out
}

/**
 * 把步骤归并成"逻辑轮次"（round）。
 * - 每个 round 由一个 [ACTION] 起始，紧跟 0 或多个 [OBSERVATION]/[ERROR]/续行
 * - META 不创建 round；附给前一个 round 的 meta 字段
 * - round.kind:
 *     - 'success' = 最后一个非续行步骤是 [OBSERVATION]（或全无 obs/error）
 *     - 'error'   = 最后一个非续行步骤是 [ERROR]
 *
 * @param {Array<{ kind:string, text:string }>} steps
 * @returns {Array<{ kind:'success'|'error', action:string, lastLine:string, meta: string[] }>}
 */
export function toRounds(steps) {
  /** @type {Array<{ kind:'success'|'error', action:string, lastLine:string, meta:string[] }>} */
  const out = []
  let current = null
  for (const s of steps) {
    if (s.kind === 'action') {
      if (current) out.push(current)
      current = { kind: 'success', action: s.text, lastLine: s.text, meta: [] }
    } else if (s.kind === 'observation') {
      if (!current) {
        // 没 action 起头：单独成一个 round
        current = { kind: 'success', action: '', lastLine: s.text, meta: [] }
      } else {
        current.kind = 'success'
        current.lastLine = s.text
      }
    } else if (s.kind === 'error') {
      if (!current) {
        current = { kind: 'error', action: '', lastLine: s.text, meta: [] }
      } else {
        current.kind = 'error'
        current.lastLine = s.text
      }
    } else if (s.kind === 'meta') {
      if (current) {
        current.meta.push(s.text)
      }
      // 孤立 meta 不创建 round
    }
  }
  if (current) out.push(current)
  return out
}

/**
 * LCS 对齐：返回长度 = candidate round 数；每项 = 对应的 base round 索引，或 -1。
 * 两 round 相等的判定：
 *   - kind 完全相同
 *   - 或其中之一是 error 且双方 action 文本 token 相似度 >= 0.6（识别 error→success 修复）
 *
 * @param {Array<{ kind:string, action?: string }>} base
 * @param {Array<{ kind:string, action?: string }>} cand
 * @returns {number[]}
 */
function lcsAlignRounds(base, cand) {
  const m = base.length
  const n = cand.length
  /** @type {number[][]} */
  const dp = []
  for (let i = 0; i <= m; i += 1) dp.push(new Array(n + 1).fill(0))
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      if (roundsMatch(base[i - 1], cand[j - 1])) {
        dp[i][j] = dp[i - 1][j - 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1])
      }
    }
  }
  /** @type {number[]} */
  const aligned = new Array(n).fill(-1)
  let i = m
  let j = n
  while (i > 0 && j > 0) {
    if (roundsMatch(base[i - 1], cand[j - 1])) {
      aligned[j - 1] = i - 1
      i -= 1
      j -= 1
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i -= 1
    } else {
      j -= 1
    }
  }
  return aligned
}

/**
 * 两 round 是否"逻辑等价"（同一执行步骤）。
 * - 同 kind → 是
 * - 不同 kind 但其中一方是 error 且 action 文本相似 → 是（识别 error→success 修复）
 * - 其它 → 否
 */
function roundsMatch(a, b) {
  if (!a || !b) return false
  if (a.kind === b.kind) return true
  if (a.kind === 'error' || b.kind === 'error') {
    return tokenSimilar(a.action || '', b.action || '') >= 0.6
  }
  return false
}

/**
 * 廉价相似度：分词后集合 Jaccard。空串 = 1（同空步骤）。
 */
function tokenSimilar(a, b) {
  const ta = String(a || '').toLowerCase()
  const tb = String(b || '').toLowerCase()
  if (ta === '' && tb === '') return 1
  const A = new Set(ta.split(/[^a-z0-9一-鿿]+/i).filter(Boolean))
  const B = new Set(tb.split(/[^a-z0-9一-鿿]+/i).filter(Boolean))
  if (A.size === 0 && B.size === 0) return 1
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  const uni = A.size + B.size - inter
  return uni === 0 ? 1 : inter / uni
}

/**
 * 观察文本对的分类结果（R8/P0-1）。对比器没有 expected（ground truth），因此这里只判
 * **可观察的输出差异**：
 *   - 数值用十进制字符串精确比较（`1.00` 与 `1` 量级相同；`0.1+0.2` 之类的浮点噪声不参与）；
 *   - 符号位/负零单独判：`-0.00` 与 `0.00` 是**不同渲染**（负零 → 规范零），记 SIGN_FIX；
 *   - 纯格式差（`1.0` vs `1.00`、`1` vs `1.00`）记 FORMAT_ONLY，**不计 fix**；
 *   - 非数字文本差异沿用既有相似度门槛（<0.5 记 TEXT_CHANGE），保留原行为。
 *
 * @param {string} baseText
 * @param {string} candidateText
 * @returns {{
 *   changeClass: 'SAME'|'FORMAT_ONLY'|'MINOR_TEXT'|'VALUE_FIX'|'SIGN_FIX'|'TEXT_CHANGE',
 *   isFix: boolean,
 *   reason: string,
 *   baseNumbers: string[],
 *   candidateNumbers: string[],
 *   normalizedBase: string,
 *   normalizedCandidate: string,
 * }}
 */
export function classifyObservationDelta(baseText, candidateText) {
  const b = String(baseText == null ? '' : baseText)
  const c = String(candidateText == null ? '' : candidateText)
  const bNums = extractNumberTokens(b)
  const cNums = extractNumberTokens(c)
  const bShape = numberShape(b)
  const cShape = numberShape(c)
  const baseNumbers = bNums.map((n) => n.raw)
  const candidateNumbers = cNums.map((n) => n.raw)
  const out = (changeClass, reason) => ({
    changeClass,
    isFix: FIX_CHANGE_CLASSES.has(changeClass),
    reason,
    baseNumbers,
    candidateNumbers,
    normalizedBase: bShape,
    normalizedCandidate: cShape,
  })

  if (b === c) return out('SAME', 'observations are byte-identical')

  // 数值数量变了 = 输出结构/值变了（保留旧语义："数值集合不同即 delta"）。
  if (bNums.length !== cNums.length) {
    return out('VALUE_FIX', `numeric token count changed (${bNums.length} -> ${cNums.length}): ${formatNumbers(baseNumbers)} -> ${formatNumbers(candidateNumbers)}`)
  }

  let magnitudeChanged = false
  let signChanged = false
  let signChangeIsZeroOnly = true
  for (let i = 0; i < bNums.length; i += 1) {
    const x = bNums[i]
    const y = cNums[i]
    if (x.magnitude !== y.magnitude) magnitudeChanged = true
    if (x.negative !== y.negative) {
      signChanged = true
      if (x.magnitude !== '0' || y.magnitude !== '0') signChangeIsZeroOnly = false
    }
  }

  if (magnitudeChanged) {
    return out('VALUE_FIX', `numeric value changed: ${formatNumbers(baseNumbers)} -> ${formatNumbers(candidateNumbers)}`)
  }
  if (signChanged) {
    if (signChangeIsZeroOnly) {
      return out('SIGN_FIX', 'signed zero normalized (negative zero -> canonical zero): -0.00 -> 0.00')
    }
    return out('VALUE_FIX', `numeric sign changed: ${formatNumbers(baseNumbers)} -> ${formatNumbers(candidateNumbers)}`)
  }

  // 数值按十进制精确相等。文本形状（数值占位后）相同 ⇒ 只有格式差。
  if (bShape === cShape) {
    return out('FORMAT_ONLY', `numeric formatting only (${formatNumbers(baseNumbers)} -> ${formatNumbers(candidateNumbers)}); exact decimal values and sign are equal`)
  }
  // 非数字文本也不同：沿用旧判据（相似度 <0.5 = 显著文本变化）。
  const sim = tokenSimilar(b, c)
  if (sim < 0.5) {
    return out('TEXT_CHANGE', `non-numeric observation text changed materially (tokenSimilar=${sim.toFixed(2)})`)
  }
  return out('MINOR_TEXT', `numeric values equal; minor non-numeric text difference (tokenSimilar=${sim.toFixed(2)})`)
}

/** 计为 fix 的分类（FORMAT_ONLY / MINOR_TEXT / SAME 不算）。 */
const FIX_CHANGE_CLASSES = new Set(['VALUE_FIX', 'SIGN_FIX', 'TEXT_CHANGE'])

// 数值 token：可带负号与小数位（不做浮点转换）。
//
// R13/P1-2：负号只有**独立**出现时才算符号——前一个字符不是字母/数字/下划线/点/连字符。
// 旧 `/-?\d+(?:\.\d+)?/g` 会把 runId `rsi-20261020060710-1` 切成 `-20261020060710` 与 `-1`，
// 于是三次真实 run 的 `contrast.reason` 逐字输出
//   `numeric token count changed (1 -> 5): [0] -> [2, -20261020060710, -1, -20261020060909, -1]`
// （A8/Practice-1/T1；只污染证据文本，不影响 fixed/decision）。修复后同一行的数值 token 只有 `[2]`。
// 真实负数不受影响：`Total: -0.00` / `0.75 vs -2.75` 的负号前是空白/括号/等号，仍按符号解析；
// 标识符内的数字（`t05`、`v1.7`、`sha256`）不再被当作数值 token（它们不是观测量）。
const NUMBER_TOKEN_RE = /(?<![\w.-])-?\d+(?:\.\d+)?/g

/**
 * 提取数值 token 并做**精确十进制**归一（去前导零、去小数尾零），保留符号位。
 * `-0.00` → { magnitude:'0', negative:true, negativeZero:true }；`0.00` → { magnitude:'0', negative:false }。
 */
function extractNumberTokens(text) {
  const out = []
  const matches = String(text == null ? '' : text).match(NUMBER_TOKEN_RE) || []
  for (const raw of matches) {
    const negative = raw.startsWith('-')
    const magnitudeRaw = negative ? raw.slice(1) : raw
    const dot = magnitudeRaw.indexOf('.')
    const intRaw = dot >= 0 ? magnitudeRaw.slice(0, dot) : magnitudeRaw
    const fracRaw = dot >= 0 ? magnitudeRaw.slice(dot + 1) : ''
    const intPart = intRaw.replace(/^0+(?=\d)/, '') || '0'
    const fracPart = fracRaw.replace(/0+$/, '')
    const magnitude = fracPart ? `${intPart}.${fracPart}` : intPart
    out.push({
      raw,
      magnitude,
      negative,
      negativeZero: negative && magnitude === '0',
      hasFraction: dot >= 0,
      fractionDigits: fracRaw.length,
    })
  }
  return out
}

/** 文本形状：把所有数值 token 换成 `#`，压缩空白 —— 用来判断"差异是否只在数值格式"。 */
function numberShape(text) {
  return String(text == null ? '' : text).replace(NUMBER_TOKEN_RE, '#').replace(/\s+/g, ' ').trim()
}

function formatNumbers(raws) {
  return `[${raws.join(', ')}]`
}

function buildSummary({ baseRounds, baseLabel, candidates, perCand, fixed, regressions, denials, deltas, changed }) {
  const lines = []
  lines.push(`base rounds: ${baseRounds.length} (label=${baseLabel}); candidates: ${candidates.length}`)

  // 每候选 round 概览 + 关键字（如 'Total: 85.15'）
  for (const { label, rounds } of perCand) {
    const sampleSucc = rounds.filter((r) => r.kind === 'success').slice(-2).map((r) => truncate(r.lastLine, 80))
    const sampleErr = rounds.filter((r) => r.kind === 'error').slice(-2).map((r) => truncate(r.lastLine, 80))
    lines.push(`candidate '${label}': rounds=${rounds.length}; last success lines: ${formatList(sampleSucc)}; errors: ${formatList(sampleErr)}`)
  }

  if (fixed.length > 0) {
    lines.push(`fixed (${fixed.length}):`)
    for (const f of fixed.slice(0, 5)) {
      if (f.kind === 'error-resolved') {
        lines.push(`  step ${f.step} [${f.label}]: base ERROR "${f.baseError}" -> candidate OBSERVATION "${f.candidateObservation}"`)
      } else if (f.kind === 'value-fix') {
        const cls = f.changeClass ? `/value-fix:${f.changeClass}` : '/value-fix'
        lines.push(`  step ${f.step} [${f.label}${cls}]: base OBSERVATION "${f.baseObservation}" -> candidate OBSERVATION "${f.candidateObservation}"`)
      }
    }
    if (fixed.length > 5) lines.push(`  ... +${fixed.length - 5} more`)
  } else {
    lines.push('fixed: (none — base did not show ERROR at any matched round and no observation value/sign changed)')
  }

  // R8/P0-1：把"匹配上了但没计 fix"的 delta 也写出来（FORMAT_ONLY 等），避免"看起来没比较过"。
  const nonFixDeltas = (Array.isArray(deltas) ? deltas : []).filter((d) => !d.isFix)
  if (nonFixDeltas.length > 0) {
    lines.push(`observation deltas without fix (${nonFixDeltas.length}):`)
    for (const d of nonFixDeltas.slice(0, 5)) {
      lines.push(`  step ${d.step} [${d.label}, ${d.changeClass}]: base OBSERVATION "${d.baseObservation}" -> candidate OBSERVATION "${d.candidateObservation}" (${d.reason})`)
    }
    if (nonFixDeltas.length > 5) lines.push(`  ... +${nonFixDeltas.length - 5} more`)
  }

  if (regressions.length > 0) {
    lines.push(`regressions (${regressions.length}):`)
    for (const r of regressions.slice(0, 5)) {
      lines.push(`  step ${r.step} [${r.label}, ${r.kind}]: candidate ERROR "${r.candidateError}" (base had "${r.baseObservation}")`)
    }
  } else {
    lines.push('regressions: (none)')
  }

  // R9/P1-1：沙箱策略拒绝单独成段（不是行为回归，不参与 regressions 计数）。
  if (Array.isArray(denials) && denials.length > 0) {
    lines.push(`sandbox denials (${denials.length}, NOT behavior regressions):`)
    for (const d of denials.slice(0, 5)) {
      lines.push(`  step ${d.step} [${d.label}, ${d.kind}]: "${d.error}"`)
    }
  }

  if (changed.length > 0) {
    lines.push(`other changes: ${formatList(changed)}`)
  }

  return lines.join('\n')
}

function truncate(s, n) {
  const str = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return str.length > n ? str.slice(0, n - 1) + '…' : str
}

function formatList(arr) {
  if (!arr || arr.length === 0) return '(none)'
  return arr.map((s) => `"${s}"`).join('; ')
}