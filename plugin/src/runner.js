// plugin/src/runner.js — RSI 环的 orchestrator。
//
// 依据 docs/30-interface.md §0/§5/§6 / docs/40-g1-scenario.md §5（10 条判据）。
//
// 移植自 Harness² 论文 `core/run.py` 的整体编排语义（Apache-2.0, Google 2026）。
//
// 流程：preflight(可选) → base 探测 → propose → probe 候选 → contrast → compose → reflect →（run 目录留 experience.md，不入库）
// 入库=采纳，只走 rsi_accept 人工闸门（2026-10-22 语义修正；审计 CONTRADICTED #34/#39）。
// 任何一步失败都要写 `runs/<runId>/result.json` 并保留证据；不得半成品静默退出。
//
// 失败语义（R5/P0-1，loop 红线）：base 探测失败 / 编辑器失败或超时 / 0 候选 / reflect 抛错
// 一律 `status=failed`（或 budget-exceeded）并带 `error` + `failure`；**绝不** status=done。
// 编辑器超时前已产出的正文/候选仍会落盘（editor-partial.txt / harness-*.json / candidates.json）。
// 0 候选时不再二次探测 base（R5/P1-1：省掉白烧的 base 会话）。
//
// 写目录（相对工作区）：
//   runs/<runId>/
//   ├─ TASK.md
//   ├─ base-trajectory.md
//   ├─ trajectory-<label>.md
//   ├─ harness-<label>.json    （候选树 dump；base 也有）
//   ├─ candidates.json         （propose 输出）
//   ├─ contrast.json           （contrast 输出）
//   ├─ decision.json           （compose 输出）
//   ├─ experience.md           （reflect 输出）
//   └─ result.json             （RunRecord；§0）

import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { propose } from './proposer.js'
import { runProbe, BudgetExceededError } from './probe.js'
import { contrast } from './contrast.js'
import { compose } from './compose.js'
import { reflect } from './reflect.js'
// R13/P1-4：结构化 judge（默认 disabled；enabled 才新增一个会话并计入 budget）。
import { judge, JUDGE_VERSION } from './judge.js'
import { normalizeTaskPaths, taskPathsChanged } from './paths.js'
import { describeProbeSpec } from './task-spec.js'
import { readCodeVersion } from './provenance.js'
// R13/P1-3（A4 证据可复现）：工件哈希 manifest + provider 请求级账本（纯增量文件，不改运行语义）。
import { writeManifest, MANIFEST_FILENAME } from './manifest.js'
import { buildProviderLedger, PROVIDER_LEDGER_FILENAME } from './provider-ledger.js'

/**
 * runner 版本号（2.2 = R13/P1-5 compose/reflect 消费 judge verdict（advisory evidence：引用判词 +
 *                   两端 OBSERVATION；未 probe 的 verdict 忽略，不改选；judge 缺省时逐字不变）；
 *                  2.1 = R13/P1-4 结构化 judge：`cfg.judge.enabled=true` 时新增一个 judge 子会话
 *                   （结构化 verdicts，失败 degraded 不阻塞，usage 计入 budget）；**默认 disabled**，
 *                   默认路径与 2.0 逐字一致（无 judge 调用/无 judge.json）；
 *                  2.0 = R13/P1-3 证据可复现：run 目录新增 `manifest.json`（sha256 工件清单 + digest）
 *                   与 `provider-requests.json`（逐会话/逐调用 provider 账本，totals == result.budget）；
 *                   result.json 增 evidenceManifest/providerRequests 引用；不改 status/failure 语义。
 *                   **2.0 而非 1.10**：版本号同时被数值与字符串比较（`>=1.7`），1.10 在字典序下
 *                   小于 1.7 会被误判 stale；2.0 两种比较都单调。
 *                  1.9 = R13/P1-2 contrast 数值 token 掩码：`rsi-<digits>-<n>` 不再被读成负数，
 *                   证据文本不再出现 `-20261020060710`；真实负数/-0.00 分类不变）；
 *                  1.8 = R13/P1-1 默认 base 选择语义：real 模式按 adopted_at 选"最近采纳"条目
 *                   （不再取字典序末位），选择依据写入 result.baseSource.selection + CLI base-selection
 *                   告警；引用 runs/ 的真实任务缺显式 base → fail-fast）；
 *                  1.7 = R11/P0 沙箱读集归一化：`--allow-fs-read` 去重/去嵌套/父先子后，
 *                   修复「harnessDir ⊂ 声明读根」时父授权丢失（真实 run rsi-20261022144129-1）；
 *                   1.6 = R10 任务声明制：`rsi_improve` 可选 base 树来源（baseHarnessDir/Ref/taskRef）、
 *                   探测面按任务声明（参数/读集/输出契约），legacy 路径逐字不变；baseSource/taskSpecSource
 *                   写入 result.json；
 *                   1.5 = R9 合成层：compose 只在**已 probe** 候选上决策 + 有 fix 必选并引 OBSERVATION；
 *                   reflect 与 fixed 一致（不再输出 "did not fix"）；contrast 把 sandbox denial 单列；
 *                   1.4 = R8 contrast value-fix 判据：精确十进制 + 符号位/负零单列 + FORMAT_ONLY 不计 fix；
 *                   1.3 = R7 编辑器工具面降级/partial + 候选同源）。
 * 宿主进程可能仍加载旧模块——A 侧用 result.runnerVersion 复核加载态（README 真实性规则）：
 * 看到 2.1 及以下 = 本项修复之前的模块（judge 未接线 / 无 manifest / 默认 base 语义旧），
 * 必须重启/重载后重跑，不得据此判 R13 修复失败。
 */
export const RUNNER_VERSION = '2.2'

/**
 * 一次 RSI 改进（顶层入口）。
 *
 * @param {object} ctx - DSH ctx（保留给未来 wiring）
 * @param {{
 *   task: object|string,
 *   taskId?: string,                                   // 入库用 taskId；缺省 = stable slug of task
 *   k?: number,                                        // 1..2
 *   mode?: 'deterministic'|'real',
 *   cfg?: {
 *     autoAdopt?: boolean,
 *     libraryRoot?: string,                            // 默认 '.dsh/harness-library'
 *     runsDir?: string,                                // 默认 'runs'
 *     budget?: { modelCalls?: number, tokens?: number, wallMs?: number, timeoutMs?: number },
 *   },
 *   library?: { add?: Function, rebuildIndex?: Function } | null,
 *   surface?: { validateTree?: Function, filterGraderVerdicts?: Function },
 *   substrate?: object,                                // 见 probe.js 文档
 *   propose?: Function,                                // 测试可注入的 propose 桩（默认 src/proposer.js）
 *   baseTree?: Record<string,string>,
 *   baseSource?: object,                               // R10：base 树来源记录（explicit-dir/ref/task-spec/library-latest/...）
 *   taskSpecSource?: object,                           // R10：任务声明来源记录（rsi_improve 的 taskSpec/taskRef）
 *   probeSpec?: object,                                // R10：探针声明（缺省 = legacy，t01–t20 行为不变）
 *   baseTrajectory?: string,
 *   runId?: string,                                    // 测试/外部可注入
 * }} args
 * @returns {Promise<object>} RunRecord
 */
export async function improve(ctx, args) {
  const startedAt = new Date().toISOString()
  const cfg = (args && args.cfg) || {}
  // R6/P0-1：任务文本里的 Windows 反斜杠绝对路径在**进入任何会话前**统一转正斜杠。
  // 真模观测（3/3）：模型把 `tasks\t01` 写进 JSON 工具参数时丢掉 `t`（`\t` 被当转义）→ ENOENT。
  // 规范化是幂等的；原任务保留在 result.json.taskOriginal 以便审计。
  const rawTask = args && args.task
  const task = normalizeTaskPaths(rawTask)
  const taskNormalized = taskPathsChanged(rawTask, task)
  const mode = (args && args.mode === 'real') ? 'real' : 'deterministic'
  const k = Number.isFinite(args && args.k) ? Math.max(1, Math.min(2, args.k | 0)) : 1

  const runId = (args && args.runId) || makeRunId('rsi', startedAt)
  const libraryRoot = path.resolve(process.cwd(), cfg.libraryRoot || '.dsh/harness-library')
  const runsRoot = path.resolve(process.cwd(), cfg.runsDir || 'runs')
  const runDir = path.join(runsRoot, runId)
  // R6/P2-3：代码版本溯源（commit 写进 result.json；宿主加载态用 runnerVersion 复核）。
  const code = readCodeVersion(cfg.workspaceRoot || process.cwd())

  /** @type {object} */
  const record = {
    runId,
    task,
    domain: deriveDomain(task),
    startedAt,
    k,
    mode,
    base: { runId, label: 'base', sessionId: '', ok: false, trajectory: '', error: 'not-started' },
    candidates: [],
    contrast: null,
    decision: null,
    experience: null,
    budget: { modelCalls: 0, tokens: 0, elapsedMs: 0 },
    status: 'in-progress',
    error: null,
    runnerVersion: RUNNER_VERSION,
    // R6/P2-3：result.json 记录代码 commit（与 runnerVersion 一起定位"宿主加载了哪版代码"）。
    commit: code.commit,
    commitShort: code.commitShort,
    commitSource: code.source,
    // R10：base 树/任务声明的来源（"这一轮用的 base 是哪棵树、任务声明从哪来"）。
    // 缺省（未显式选择）时由 index.js 填 library-latest / demo-fixture；不改变旧 run 语义。
    baseSource: args && args.baseSource ? args.baseSource : null,
    taskSpecSource: args && args.taskSpecSource ? args.taskSpecSource : null,
    probeSpec: args && args.probeSpec ? describeProbeSpec(args.probeSpec) : null,
    dropped: [],
    // 失败语义（R5/P0-1）：失败必须显式（status=failed + error + failure），不得 done。
    failure: null,
    outcome: null,
    outcomeReason: null,
    editor: null,
    // R7/P0：编辑器被沙箱拒绝但候选已恢复 → 环继续跑完（status=done + partial=true）。
    // partial ≠ failed：它不是失败，而是"编辑器会话降级、候选已接续"的显式证据。
    partial: false,
    partialReason: null,
    candidatesSource: null,
    proposalCandidates: [],
    // R9/P0-1：proposal 里**未进 probe** 的候选（k < 候选数）——只作未评估记录，不参与 decision。
    unprobedCandidates: [],
    // R6/P0-1：任务路径若被规范化，保留原文（审计："模型看到的路径" vs "调用方给的路径"）。
    ...(taskNormalized ? { taskOriginal: rawTask, taskPathNormalization: 'windows-backslash-to-forward-slash' } : {}),
    // 入库 = 采纳：improve 永不写库（与是否成功无关）；成功时才可能有候选经验文件。
    experienceWritePolicy: {
      library_write: false,
      reason: 'adoption-only-via-rsi_accept',
      candidate_experience_path: null,
    },
    libraryAdd: null,
  }

  // candidates.json 在 finalize 时用**同一个** record.dropped 落盘（R5/P2-2：单一来源，
  // 避免 candidates.json 与 result.json 的 dropped 分叉）。null = 本 run 尚未进入 propose。
  let pendingCandidatesDoc = null

  // 1) 落 TASK.md + 建 run 目录（任何后续失败都不能让 run 目录缺失）
  try {
    await ensureDir(runDir)
    await writeText(path.join(runDir, 'TASK.md'), renderTaskMd(task))
  } catch (e) {
    return finalize(record, runDir, 'failed', `cannot create run dir: ${stringifyErr(e)}`)
  }

  // 2) preflight（可选；本轮不实现 preflight.js，预留给 Wrk3）
  // if (substrate.preflight) ...

  try {
    // 3) probe base
    let probeOut
    try {
      probeOut = await runProbe(ctx, {
        baseTree: args.baseTree || {},
        candidateTrees: {}, // 先只跑 base
        task,
        k,
        cfg,
        substrate: args.substrate,
        budget: cfg.budget,
        // 跨阶段累计：把本 run 已用额度传进去，剩余额度 = 上限 - 已用（会话前硬闸）
        spent: {
          modelCalls: record.budget.modelCalls,
          tokens: record.budget.tokens,
          elapsedMs: record.budget.elapsedMs,
        },
        labels: ['base'],
        probeSpec: args.probeSpec,
      })
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e
      return finalize(record, runDir, 'failed', `probe-base threw: ${stringifyErr(e)}`)
    }

    record.base = probeOut.base
    record.budget.modelCalls += probeOut.budget.modelCalls
    record.budget.tokens += probeOut.budget.tokens
    record.budget.elapsedMs += probeOut.budget.elapsedMs
    await writeText(path.join(runDir, 'base-trajectory.md'), probeOut.base.trajectory || '')

    // 关键：base 探测失败 → 没有可比参考 → 标 'failed'（但不中断其它候选跑完，留证据）
    if (probeOut.base.ok === false) {
      record.failure = {
        stage: 'base-probe',
        kind: 'base-not-ok',
        detail: probeOut.base.error || 'unknown',
        toolErrors: Array.isArray(probeOut.base.toolErrors) ? probeOut.base.toolErrors : [],
      }
      return finalize(record, runDir, 'failed',
        `base probe failed: ${probeOut.base.error || 'unknown'}`, pendingCandidatesDoc)
    }

    // 4) propose
    // 允许测试/外部注入 propose（桩），默认用真实 proposer。
    const proposeFn = typeof args.propose === 'function' ? args.propose : propose
    let proposalOut
    try {
      proposalOut = await proposeFn({
        ctx,
        task,
        baseTree: args.baseTree || {},
        baseTrajectory: probeOut.base.trajectory,
        libraryIndex: null,
        surface: args.surface,
        budget: cfg.budget,
        spent: {
          modelCalls: record.budget.modelCalls,
          tokens: record.budget.tokens,
          elapsedMs: record.budget.elapsedMs,
        },
        mode,
        // R5/P0-2：编辑器会话超时可配置（缺省取 cfg.probe.timeoutMs），不再硬编码 90s。
        editorTimeoutMs: cfg.probe && Number.isFinite(cfg.probe.timeoutMs) ? cfg.probe.timeoutMs : undefined,
        probe: cfg.probe,
      })
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        record.failure = { stage: 'propose', kind: 'budget-exceeded', detail: stringifyErr(e) }
        return finalize(record, runDir, 'budget-exceeded', `propose: ${stringifyErr(e)}`, pendingCandidatesDoc)
      }
      record.failure = { stage: 'propose', kind: 'threw', detail: stringifyErr(e) }
      return finalize(record, runDir, 'failed', `propose threw: ${stringifyErr(e)}`, pendingCandidatesDoc)
    }

    const candidatesList = Array.isArray(proposalOut.candidates) ? proposalOut.candidates : []
    // dropped 单一来源（R5/P2-2）：record.dropped 是本 run 唯一的 dropped 账本，
    // candidates.json 与 result.json 都从它落盘（finalize 时写）。
    record.dropped = Array.isArray(proposalOut.dropped) ? proposalOut.dropped.slice() : []

    // propose 记账（real 模式编辑器会话会烧模型调用；deterministic 为 0）
    const pu = proposalOut.usage || {}
    record.budget.modelCalls += Number.isFinite(pu.modelCalls) ? pu.modelCalls : 0
    record.budget.tokens += Number.isFinite(pu.tokens) ? pu.tokens : 0
    record.budget.elapsedMs += Number.isFinite(pu.elapsedMs) ? pu.elapsedMs : 0
    if (proposalOut.error) record.dropped.push({ label: '<proposer>', reason: String(proposalOut.error) })
    if (cfg.budget && Number.isFinite(cfg.budget.modelCalls) && record.budget.modelCalls > cfg.budget.modelCalls) {
      record.failure = { stage: 'propose', kind: 'budget-exceeded', detail: `modelCalls ${record.budget.modelCalls} > ${cfg.budget.modelCalls}` }
      return finalize(record, runDir, 'budget-exceeded',
        `propose pushed modelCalls to ${record.budget.modelCalls} > ${cfg.budget.modelCalls}`, pendingCandidatesDoc)
    }

    // 编辑器会话元信息 + 已产出正文证据（R5/P0-2）：超时/失败的正文不丢，落 editor-partial.txt。
    if (proposalOut.editor && typeof proposalOut.editor === 'object') {
      const { partialText, ...editorMeta } = proposalOut.editor
      record.editor = editorMeta
      if (typeof partialText === 'string' && partialText.length > 0) {
        await writeText(path.join(runDir, 'editor-partial.txt'), partialText)
        record.editor.partial_text_path = 'editor-partial.txt'
        record.editor.partial_text_chars = partialText.length
      }
    }
    // R13/P1-3：编辑器会话的 usage/sessionId 必须进 record —— provider 账本要能逐会话对账
    // （此前只把 usage 加进 record.budget，没有会话级记录；失败路径也记，因为请求确实发生过）。
    if (proposalOut.usage && typeof proposalOut.usage === 'object') {
      record.editor = record.editor || {}
      record.editor.usage = { ...proposalOut.usage }
    }
    if (proposalOut.editor && typeof proposalOut.editor.sessionId === 'string') {
      record.editor = record.editor || {}
      record.editor.sessionId = proposalOut.editor.sessionId
    }

    // 5) 把候选树写到 harness-<label>.json（便于审计 / replay；部分恢复的候选也保留）
    const candidateTrees = {}
    for (const c of candidatesList) {
      candidateTrees[c.label] = c.tree
      await writeText(path.join(runDir, `harness-${c.label}.json`), JSON.stringify(c.tree, null, 2))
    }

    // candidates.json 的待写内容：与 result.json 共用 record.dropped（finalize 时落盘）。
    // R7/P0-2：candidates.json 与 result.candidates **同源**——proposalCandidates 是唯一候选视图：
    //   - run 未进入候选 probe（propose 失败/partial 提前收口）→ result.candidates === 同一数组；
    //   - run 进入 probe → result.candidates 换成 probe RunRef（含 sessionId/usage），
    //     result.proposalCandidates 仍保留这份同源视图供 `candidates.json` 对照。
    const candidateDocs = candidatesList.map((c) => ({
      label: c.label,
      diff: c.diff,
      validate: c.validate,
      notes: c.notes,
    }))
    record.proposalCandidates = candidateDocs
    pendingCandidatesDoc = {
      version: proposalOut.version,
      mode: proposalOut.mode,
      candidates: candidateDocs,
    }

    // R7/P0：编辑器工具面降级（沙箱拒绝类）但候选已恢复 → 继续跑；只记 partial 证据，不算失败。
    if (proposalOut.partial === true && !proposalOut.error) {
      record.partial = true
      record.partialReason = proposalOut.partialReason || 'editor-sandbox-denial'
    }

    // —— 失败语义（R5/P0-1，loop 红线）——
    // 编辑器失败/超时、0 候选 都不得 status=done；证据（候选/正文/dropped）先落盘再失败。
    if (proposalOut.error) {
      record.failure = {
        stage: 'propose',
        kind: proposalOut.editor && proposalOut.editor.timedOut ? 'editor-timeout' : 'editor-failed',
        detail: String(proposalOut.error),
        recoveredCandidates: candidateDocs.length,
        candidatesEnteredProbe: false,
      }
      // R7/P0-2：失败 run 的 result.candidates 与 candidates.json 一致（同数组、同过滤）。
      record.candidates = candidateDocs
      record.candidatesSource = 'propose'
      return finalize(record, runDir, 'failed', `propose failed: ${proposalOut.error}`, pendingCandidatesDoc)
    }
    if (candidateDocs.length === 0) {
      record.failure = {
        stage: 'propose',
        kind: 'no-candidates',
        detail: `propose produced 0 candidates (dropped=${record.dropped.length})`,
        candidatesEnteredProbe: false,
      }
      record.candidates = candidateDocs
      record.candidatesSource = 'propose'
      return finalize(record, runDir, 'failed',
        `no candidates produced by propose (dropped=${record.dropped.length})`, pendingCandidatesDoc)
    }

    // 6) probe 候选（k 路）
    let probeCandidatesOut
    try {
      // 探测顺序优先"实际改脚本"的候选：k=1 时若编辑器只给出提示词候选，行为对比必然空转，
      // 真实模型场景下优先探测能改变行为的候选（见 docs/00-runlog.md R2.2）。
      const touchesScript = (c) => {
        const d = c.diff || {}
        return [...(d.added || []), ...(d.modified || []), ...(d.removed || [])].some((rel) => /^scripts\//.test(rel))
      }
      const probeOrder = candidatesList.slice().sort((a, b) => Number(touchesScript(b)) - Number(touchesScript(a)))
      probeCandidatesOut = await runProbe(ctx, {
        baseTree: args.baseTree || {},
        candidateTrees,
        task,
        k,
        cfg,
        substrate: args.substrate,
        budget: cfg.budget,
        spent: {
          modelCalls: record.budget.modelCalls,
          tokens: record.budget.tokens,
          elapsedMs: record.budget.elapsedMs,
        },
        labels: probeOrder.slice(0, k).map((c) => c.label),
        // R5/P1-1：base 已在第 3 步探过，本阶段只探候选（不再白白重跑 base）。
        skipBase: true,
        probeSpec: args.probeSpec,
      })
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        record.failure = { stage: 'probe-candidates', kind: 'budget-exceeded', detail: stringifyErr(e) }
        return finalize(record, runDir, 'budget-exceeded', `probe-candidates: ${stringifyErr(e)}`, pendingCandidatesDoc)
      }
      record.failure = { stage: 'probe-candidates', kind: 'threw', detail: stringifyErr(e) }
      return finalize(record, runDir, 'failed', `probe-candidates threw: ${stringifyErr(e)}`, pendingCandidatesDoc)
    }

    record.candidates = probeCandidatesOut.candidates
    // R7/P0-2：进入 probe 后 result.candidates 是 RunRef（含 sessionId/usage）；propose 侧
    // 同源视图仍在 record.proposalCandidates（与 candidates.json 一致），二者用 candidatesSource 区分。
    record.candidatesSource = 'probe'
    record.budget.modelCalls += probeCandidatesOut.budget.modelCalls
    record.budget.tokens += probeCandidatesOut.budget.tokens
    record.budget.elapsedMs += probeCandidatesOut.budget.elapsedMs

    // 7) 写每候选的轨迹
    for (const ref of probeCandidatesOut.candidates) {
      await writeText(path.join(runDir, `trajectory-${ref.label}.md`), ref.trajectory || '')
    }

    // 8) contrast
    let contrastOut
    try {
      contrastOut = contrast({
        base: probeOut.base,
        candidates: probeCandidatesOut.candidates,
      })
    } catch (e) {
      record.failure = { stage: 'contrast', kind: 'threw', detail: stringifyErr(e) }
      return finalize(record, runDir, 'failed', `contrast threw: ${stringifyErr(e)}`, pendingCandidatesDoc)
    }
    record.contrast = contrastOut
    await writeText(path.join(runDir, 'contrast.json'), JSON.stringify(contrastOut, null, 2))

    // 8.5) judge（R13/P1-4）——**默认 disabled**：cfg.judge.enabled !== true 时完全不调用（零新增模型调用，
    //      contrast/decision/experience 逐字不变）。enabled 时新增一个结构化 judge 会话，**必须计入 budget**；
    //      结构化失败（degraded）只作证据，不阻塞主流程；只有预算越线才 hard-stop。
    let judgeOut = null
    if (cfg.judge && cfg.judge.enabled === true) {
      try {
        judgeOut = await judge(ctx, {
          base: probeOut.base,
          candidates: probeCandidatesOut.candidates,
          task,
          cfg,
        })
      } catch (e) {
        // judge 自身已保证不抛；这里只是最后一道防线（不得因 judge 失败而 failed）。
        judgeOut = {
          verdicts: [], degraded: true, reason: `judge threw: ${stringifyErr(e)}`,
          enabled: true, version: JUDGE_VERSION, usage: { modelCalls: 0, tokens: 0, elapsedMs: 0 },
        }
      }
      const ju = judgeOut.usage || {}
      record.budget.modelCalls += Number.isFinite(ju.modelCalls) ? ju.modelCalls : 0
      record.budget.tokens += Number.isFinite(ju.tokens) ? ju.tokens : 0
      record.budget.elapsedMs += Number.isFinite(ju.elapsedMs) ? ju.elapsedMs : 0
      record.judge = {
        enabled: true,
        version: judgeOut.version || JUDGE_VERSION,
        degraded: judgeOut.degraded === true,
        reason: judgeOut.reason || null,
        outputSchemaOk: judgeOut.outputSchemaOk !== false,
        sessionId: judgeOut.sessionId || null,
        verdicts: Array.isArray(judgeOut.verdicts) ? judgeOut.verdicts : [],
        rejected: Array.isArray(judgeOut.rejected) ? judgeOut.rejected : [],
        usage: { modelCalls: ju.modelCalls || 0, tokens: ju.tokens || 0, elapsedMs: ju.elapsedMs || 0 },
      }
      try { await writeText(path.join(runDir, 'judge.json'), JSON.stringify(record.judge, null, 2)) } catch { /* best-effort */ }
      if (cfg.budget && Number.isFinite(cfg.budget.modelCalls) && record.budget.modelCalls > cfg.budget.modelCalls) {
        record.failure = { stage: 'judge', kind: 'budget-exceeded', detail: `modelCalls ${record.budget.modelCalls} > ${cfg.budget.modelCalls}` }
        return finalize(record, runDir, 'budget-exceeded',
          `judge pushed modelCalls to ${record.budget.modelCalls} > ${cfg.budget.modelCalls}`, pendingCandidatesDoc)
      }
    }
    // judge 结果只作 **证据** 交给合成层（compose/reflect 都有 fallback；见 P1-5）。
    const judgeEvidence = judgeOut
      ? { verdicts: record.judge.verdicts, degraded: record.judge.degraded, reason: record.judge.reason }
      : undefined

    // 9) compose —— R9/P0-1：**只把实际进过 probe 的候选**交给 compose；从未 probe 的 proposal
    //    没有任何行为证据，只能作为未评估记录（result.unprobedCandidates / decision.excluded），
    //    不得被选中（R8 真模环曾选中未探测的 `domain`，导致判据 6 FAIL）。
    let composeOut
    try {
      const probedLabels = (probeCandidatesOut.candidates || []).map((c) => c.label)
      const probedSet = new Set(probedLabels)
      record.unprobedCandidates = candidatesList
        .filter((c) => !probedSet.has(c.label))
        .map((c) => ({ label: c.label, reason: 'not-probed' }))
      composeOut = await compose(ctx, {
        baseTree: args.baseTree || {},
        candidates: candidatesList
          .filter((c) => probedSet.has(c.label))
          .map((c) => ({ label: c.label, tree: c.tree, diff: c.diff })),
        probedLabels,
        unprobedCandidates: record.unprobedCandidates,
        contrast: contrastOut,
        judge: judgeEvidence,
        cfg,
        surface: args.surface,
      })
    } catch (e) {
      record.failure = { stage: 'compose', kind: 'threw', detail: stringifyErr(e) }
      return finalize(record, runDir, 'failed', `compose threw: ${stringifyErr(e)}`, pendingCandidatesDoc)
    }
    record.decision = composeOut.decision
    record.adopted = composeOut.adopted
    record.pendingApproval = composeOut.pendingApproval
    await writeText(path.join(runDir, 'decision.json'), JSON.stringify({
      decision: composeOut.decision,
      adopted: composeOut.adopted,
      pendingApproval: composeOut.pendingApproval,
      autoAdoptRequested: composeOut.autoAdoptRequested,
      successorKeys: composeOut.successor ? Object.keys(composeOut.successor).sort() : [],
    }, null, 2))

    // 10) reflect
    let reflectOut
    let reflectError = null
    try {
      reflectOut = await reflect({
        task,
        decision: composeOut.decision,
        contrast: contrastOut,
        judge: judgeEvidence,
        cfg,
        mode,
      })
    } catch (e) {
      reflectOut = null
      reflectError = stringifyErr(e)
      record.dropped.push({ label: '<reflect>', reason: `reflect threw: ${reflectError}` })
    }
    // 空经验有三种情况（R5/P0-1 + R6/P1-1）：
    //   - reflect 抛错 → 阶段失败，不得 status=done；
    //   - reflect 正常返回 status='no-signal'（contrast 无 fixed/regressions）→ 完整跑完的合法结果，
    //     status=done + outcome='no-signal' + outcomeReason='no-evidence'（不伪造经验、不被门禁计成功）；
    //   - reflect 正常返回 status='filtered'（经验文本命中 grader 软过滤）→ status=done +
    //     outcome='no-signal-filtered' + outcomeReason='grader-keyword'（两因可区分，detail 可复核）。
    if (reflectError) {
      record.failure = { stage: 'reflect', kind: 'threw', detail: reflectError }
      return finalize(record, runDir, 'failed', `reflect threw: ${reflectError}`, pendingCandidatesDoc)
    }
    if (reflectOut && reflectOut.experience) {
      record.experience = reflectOut.experience
      await writeText(path.join(runDir, 'experience.md'), reflectOut.text)
    }
    record.outcome = reflectOut && reflectOut.experience
      ? 'experience'
      : (reflectOut && reflectOut.status === 'filtered' ? 'no-signal-filtered' : 'no-signal')
    record.outcomeReason = reflectOut && reflectOut.experience
      ? null
      : ((reflectOut && reflectOut.reason) || 'no-evidence')
    record.outcomeDetail = reflectOut && !reflectOut.experience && reflectOut.detail
      ? reflectOut.detail
      : null

    // 11) 经验写入策略（2026-10-22 采纳语义修正）：
    //     入库（写 <libraryRoot>）= 采纳，**只走 rsi_accept 人工闸门**；本环只在 run 目录留
    //     `experience.md`（候选经验，供 rsi_accept 读取）。improve 不再调用 library.add，
    //     避免"未采纳的候选污染经验库"（审计 CONTRADICTED #34/#39）。
    record.experienceWritePolicy = {
      library_write: false,
      reason: 'adoption-only-via-rsi_accept',
      candidate_experience_path: reflectOut && reflectOut.experience ? 'experience.md' : null,
    }
    // 兼容字段：明确记录本环未写库（旧记录里有 libraryAdd 表示旧语义）
    record.libraryAdd = null

    return finalize(record, runDir, 'done', null, pendingCandidatesDoc)
  } catch (e) {
    if (e instanceof BudgetExceededError) {
      record.failure = { stage: 'internal', kind: 'budget-exceeded', detail: stringifyErr(e) }
      return finalize(record, runDir, 'budget-exceeded', stringifyErr(e), pendingCandidatesDoc)
    }
    record.failure = { stage: 'internal', kind: 'threw', detail: stringifyErr(e) }
    return finalize(record, runDir, 'failed', stringifyErr(e), pendingCandidatesDoc)
  }
}

/* ---------------------------- internals ---------------------------- */

/**
 * 收口：provider 账本 → candidates.json（若已进入 propose；与 result.json 共用 record.dropped）
 * → result.json → manifest.json（哈希全部工件，含 result.json 自身）。
 * 写失败不抛（record.error 追加说明）。
 *
 * R13/P1-3：manifest/账本是**纯增量文件**（`runs/` 仍 gitignore），不改变 status/failure 语义；
 * 账本在写 result.json 之前构造（其摘要随 result 落盘），manifest 最后写（避免自指哈希循环）。
 */
function finalize(record, runDir, status, errorMsg, pendingCandidatesDoc = null) {
  record.status = status
  if (errorMsg) record.error = errorMsg
  record.finishedAt = new Date().toISOString()

  // provider 请求级账本：用 runner 已记账的逐会话 usage 摊平；totals 必须 == record.budget。
  let ledger = null
  try {
    ledger = buildProviderLedger(record)
    record.providerRequests = {
      path: PROVIDER_LEDGER_FILENAME,
      requestCount: ledger.requestCount,
      modelCalls: ledger.totals.modelCalls,
      tokens: ledger.totals.tokens,
      consistent: ledger.consistent,
    }
  } catch (e) {
    record.providerRequests = { path: null, error: `provider ledger build failed: ${stringifyErr(e)}` }
  }
  // 工件哈希 manifest：路径/算法写进 result.json；digest 只存在 manifest 自身（避免自指）。
  record.evidenceManifest = { path: MANIFEST_FILENAME, algorithm: 'sha256' }

  const writes = []
  if (pendingCandidatesDoc) {
    writes.push(writeText(
      path.join(runDir, 'candidates.json'),
      JSON.stringify({ ...pendingCandidatesDoc, dropped: record.dropped }, null, 2),
    ))
  }
  if (ledger) {
    writes.push(writeText(path.join(runDir, PROVIDER_LEDGER_FILENAME), JSON.stringify(ledger, null, 2)))
  }
  const resultPath = path.join(runDir, 'result.json')
  writes.push(writeText(resultPath, JSON.stringify(record, null, 2)))
  return Promise.all(writes)
    .then(async () => {
      // 所有工件定稿后才写 manifest（它包含 result.json 的哈希）。
      try {
        await writeManifest(runDir, {
          runId: record.runId,
          status: record.status,
          runnerVersion: record.runnerVersion,
          commit: record.commit || null,
          budget: record.budget,
          providerRequests: record.providerRequests,
        })
      } catch (e) {
        // 显式失败：把错误写回 result.json（manifest 缺失时也据此可诊断），不静默。
        record.error = (record.error ? record.error + ' | ' : '') + `manifest write failed: ${stringifyErr(e)}`
        try { await writeText(resultPath, JSON.stringify(record, null, 2)) } catch { /* noop */ }
      }
      return record
    })
    .catch((e) => {
      // 仍返回 record（带 error 字段），不抛
      record.error = (record.error ? record.error + ' | ' : '') + `run evidence write failed: ${stringifyErr(e)}`
      return record
    })
}

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true })
}

async function writeText(p, content) {
  await ensureDir(path.dirname(p))
  await fsp.writeFile(p, content, 'utf8')
}

function renderTaskMd(task) {
  if (task == null) return '# task\n\n_(no task specified)_\n'
  if (typeof task === 'string') return `# task\n\n${task}\n`
  return `# task\n\n\`\`\`json\n${JSON.stringify(task, null, 2)}\n\`\`\`\n`
}

function deriveDomain(task) {
  if (task == null) return 'unknown'
  const s = typeof task === 'string' ? task : JSON.stringify(task)
  // 简单领域启发：取第一个字母前的词
  const m = s.match(/\b([a-zA-Z][a-zA-Z0-9_-]{1,30})\b/)
  return m ? m[1].toLowerCase() : 'task'
}

function defaultTaskId(task) {
  if (task == null) return 'unknown'
  const s = typeof task === 'string' ? task : JSON.stringify(task)
  const slug = s.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return slug || 'task'
}

/** Process-local monotonic counter for run IDs (no Math.random; see constraint §约束). */
let _runSeq = 0
function makeRunId(prefix, iso) {
  const ts = (iso || new Date().toISOString()).replace(/[:.]/g, '-').replace(/[TZ-]/g, '').slice(0, 14)
  _runSeq = (_runSeq + 1) & 0xffff
  return `${prefix || 'r'}-${ts}-${_runSeq.toString(36)}`
}

function stringifyErr(e) {
  if (!e) return 'unknown'
  if (typeof e === 'string') return e
  return `${e.name || 'Error'}: ${e.message || String(e)}`
}