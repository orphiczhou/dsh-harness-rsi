/**
 * dsh-harness-rsi — Harness² 风格「递归自改进」POC 的工具面（Host 半，外置 bundle 插件）。
 *
 * 事实依据（docs/20-api-facts.md，实测优先于文档）：
 *   - B1：外置 bundle **不能** `import '@deepseek-ai/*'`（ERR_MODULE_NOT_FOUND）→ 只用 node 内置 + 相对 import。
 *   - B2：原生 `ctx.tools.register({ name, description, parameters, output:{schema,render}, execute })` 可用；
 *     **parameters 必须是标准 JSON Schema**（`{type:'object', properties, required, additionalProperties:false}`）——
 *     旧扁平形态 `{ key: { type, required } }` 会被真实 provider 拒为 `type: null`（见 docs/00-runlog.md R2.1）。
 *   - B3：无 `export const Config` 时 `cordis.patch.yml` 的 config 原样进 `apply(ctx, config)`。
 *   - E4：`inject` 必须列出所有实际访问的 `ctx.*` 服务，否则 "cannot get property X without inject"。
 *   - D1：`ctx.dynamicCordisRunner` 在 headless 不可用 → **不 inject、不使用**。
 *
 * 安全面（D8 红线）：
 *   - autoAdopt 默认 false；**人工采纳唯一入口 = `rsi_accept`**（guard → 快照 → library.add → 失败回滚）。
 *   - **入库 = 采纳**（2026-10-22 语义修正；审计 CONTRADICTED #34/#39）：只有 `rsi_accept` 能写
 *     `<libraryRoot>`（harness/、EXPERIENCE.md、INDEX.md），并在 EXPERIENCE.md 记录
 *     `adopted/adopted_by/adopted_at/label/run` 显式采纳元数据。
 *   - `rsi_improve` 一律不写经验库（不给 runner 传 library）：只把候选经验写到
 *     `runs/<runId>/experience.md`，并在 result.json 记录 `experienceWritePolicy.library_write=false`。
 *     这避免"每次改进都自动入库、把候选标签当采纳"绕过 rsi_accept / 红线 4。
 *   - 工具内错误一律返回结构化文本（`ERROR <tool>: ...`），不抛未捕获异常。
 *   - 只写工作区内 `<runsRoot>/` 与 `<libraryRoot>/`（config 校验拒绝绝对路径与 `..`）。
 *
 * wiring（runner 契约，见 plugin/src/runner.js 头注释）：
 *   rsi_improve → 动态 import ./src/runner.js 的 improve(ctx, args)，
 *   args = { task, k, mode, taskId, baseTree, substrate, surface, cfg }；
 *   deterministic 模式自动挂 G1 固定装置（demo-fixtures）。
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { resolveConfig } from './src/config.js'
import {
  LEGACY_PROBE_SPEC,
  loadTaskSpecFile,
  resolveTaskRef,
  resolveBaseHarnessRef,
  readBaseTreeDir,
  describeBaseTree,
  looksLikeRealTaskText,
} from './src/task-spec.js'

export const name = 'harness-rsi'

// 实际用到的服务：tools（注册工具）、agents（substrate 装载候选会话）、
// sessionQuery（trajectory 读轨迹）、subagents（proposer/contrast 文档化的降级通道）。
// 用不到的不写（brief 要求）；dynamicCordisRunner 明确不注入（D1 负例）。
export const inject = ['tools', 'agents', 'sessionQuery', 'subagents']

/** 统一的文本输出面（B2 实测形态）。 */
function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }
}

function errText(e) {
  return e && e.message ? e.message : String(e)
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function allStrings(v) {
  return isPlainObject(v) && Object.values(v).every((x) => typeof x === 'string')
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/

/** task（string|object）→ 稳定 slug（与 runner.defaultTaskId 保持一致）。 */
function slugTask(task) {
  const s = typeof task === 'string' ? task : JSON.stringify(task == null ? '' : task)
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'task'
}

function oneLine(v, max = 120) {
  const s = typeof v === 'string' ? v : JSON.stringify(v == null ? '' : v)
  return s.replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * @param {object} ctx - Cordis ctx（inject 已声明的面）
 * @param {object} [config] - cordis.patch.yml 的 config 原样传入
 */
export function apply(ctx, config = {}) {
  // 非法配置 fail-closed：apply 抛出带字段名的错误（config.* 消息）。
  const cfg = resolveConfig(config)

  const workspace = () => (cfg.workspaceRoot ? path.resolve(cfg.workspaceRoot) : process.cwd())
  const libraryRoot = () => path.resolve(workspace(), cfg.libraryRoot)
  const runsRoot = () => path.resolve(workspace(), cfg.runsRoot)

  /** 读 runs/<runId>/result.json。 */
  async function readRun(runId) {
    const p = path.join(runsRoot(), runId, 'result.json')
    try {
      const text = await fsp.readFile(p, 'utf8')
      return { record: JSON.parse(text), path: p }
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { record: null, path: p, missing: true }
      return { record: null, path: p, error: errText(e) }
    }
  }

  /**
   * 真实模式的 base 树：经验库中**最近采纳**的条目（无库 → null，由 runner 走最小基线）。
   *
   * R13/P1-1：此前取 `entries()` 的**字典序末位**（`index.js:109-122`），与任务无关且换名即漂移
   * （loop A/B round-9 T2 D2/D3）。现在按 `library.latestAdopted()`（adopted_at 优先，旧格式回退
   * mtime）选择，并把选择依据（basis/adoptedAt/considered）交给 `result.baseSource.selection`
   * 与 CLI 的 `base-selection:` 行——**默认 base 不再"静默"**。
   */
  async function latestLibraryEntry() {
    try {
      const lib = await import('./src/library.js')
      const surface = await import('./src/surface.js').catch(() => null)
      const store = lib.createLibrary({ root: libraryRoot(), surface })
      if (typeof store.latestAdopted !== 'function') return null
      const sel = await store.latestAdopted()
      if (!sel || !sel.id) return null
      const loaded = await store.loadEntry(sel.id)
      if (loaded && allStrings(loaded.tree) && Object.keys(loaded.tree).length > 0) {
        return {
          id: sel.id,
          tree: loaded.tree,
          selection: {
            basis: sel.basis,
            adoptedAt: sel.adoptedAt,
            adoptedBy: sel.adoptedBy,
            considered: sel.considered.map((r) => ({ id: r.id, adoptedAt: r.adoptedAt, basis: r.basis })),
            explicit: false,
            warning: 'default real-mode base is the latest ADOPTED library entry; it is not task-matched — '
              + 'pin a matching tree with taskRef/baseHarnessRef/baseHarnessDir',
          },
        }
      }
    } catch { /* 空库/读失败 → 空树 */ }
    return null
  }

  // ---------------------------------------------------------------- rsi_improve
  ctx.tools.register({
    name: 'rsi_improve',
    description:
      '对给定任务跑一次 Harness² 改进环（base probe→propose→probe→behavioral contrast→compose→reflect），' +
      '产出 run 记录与行为对比证据。**只写 runs/<runId>/（含候选经验 experience.md），不写经验库、不自动采纳**；' +
      '入库 = 采纳，唯一入口是 rsi_accept（人工闸门）。' +
      '真实任务可显式选择 base 树：taskRef/taskSpec（任务声明，含 probe 参数/读集/输出契约与匹配 base 树）或 ' +
      'baseHarnessDir/baseHarnessRef；**都不传时** real 模式取经验库中**最近采纳**的条目（按 adopted_at，' +
      '旧条目回退 mtime），选择依据写入 result.baseSource.selection 并打印 base-selection 告警；' +
      '引用 runs/ 或 tasks-real/ 的任务缺显式 base 会 fail-fast（不静默拿错树）。' +
      "mode='deterministic' 为 G1 固定夹具装置（确定性编辑器；**探测会话仍使用当前真实模型**，实测约 2 calls/1.3 万 tokens——只有 mock provider 才是 0 模型调用，见 plugin/README.md）。",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: {
          type: 'string',
          description:
            '任务描述或任务 id（写入 runs/<runId>/TASK.md）。路径一律用正斜杠（/）：' +
            '反斜杠在 JSON 字符串里是转义引导符（`\\t` 会丢字符），会导致工具参数不可达。',
        },
        k: { type: 'number', description: '并行探测候选数 1..2；缺省取配置（默认 1）' },
        mode: {
          type: 'string',
          description:
            'deterministic（G1 固定夹具基座；确定性编辑器 0 模型，但探测会话仍为真模型）| ' +
            'real（真模型）；缺省按 demo.enabled',
          enum: ['deterministic', 'real'],
        },
        baseHarnessDir: {
          type: 'string',
          description:
            '可选：base harness 树目录（绝对路径或工作区相对路径）。目录须含 systemprompt.md / ' +
            'guardrails.md / tool_descriptions/tool_guidance.md 与至少一个 scripts/<name>.js。' +
            '**不传时** real 模式取经验库中最近采纳的条目（按 adopted_at；引用 runs/ 的任务会 fail-fast）。与 baseHarnessRef 互斥。',
        },
        baseHarnessRef: {
          type: 'string',
          description:
            '可选：base 树 fixture 引用——"rt01" / "task:rt01" → tasks-real/rt01/base-tree；' +
            '或工作区相对目录。与 baseHarnessDir 互斥；不传时 real 模式取最近采纳的库条目。',
        },
        taskSpec: {
          type: 'string',
          description:
            '可选：任务声明 JSON 路径（如 tasks-real/rt01/source.json）。声明 probe（工具参数/允许读路径/' +
            '输出契约）与匹配 base 树（baseTree.dir）及统计窗口（measurementWindow）。不传 = legacy ' +
            'CSV/`Total:` 探针面（t01–t20 行为不变）。与 taskRef 互斥。',
        },
        taskRef: {
          type: 'string',
          description:
            '可选：任务 id——“rt01” / “task:rt01” → tasks-real/rt01/source.json（含匹配 base 树）。' +
            '与 taskSpec 互斥；不传时行为不变。',
        },
      },
      required: ['task'],
    },
    output: textOutput(),
    async execute(args = {}) {
      try {
        const task = typeof args.task === 'string' ? args.task.trim() : ''
        if (!task) return 'ERROR rsi_improve: parameter "task" (non-empty string) is required'

        let k = cfg.k
        if (args.k !== undefined && args.k !== null) {
          k = Number(args.k)
          if (!Number.isInteger(k) || k < 1 || k > 2) {
            return `ERROR rsi_improve: parameter "k" must be an integer in 1..2, got ${JSON.stringify(args.k)}`
          }
        }

        let mode = args.mode
        if (mode === undefined || mode === null || mode === '') {
          mode = cfg.demo.enabled ? 'deterministic' : 'real'
        }
        mode = String(mode)
        if (mode !== 'deterministic' && mode !== 'real') {
          return `ERROR rsi_improve: parameter "mode" must be 'deterministic' or 'real', got ${JSON.stringify(args.mode)}`
        }

        // R10：可选参数的类型校验（fail-closed；非法值给明确错误，不静默回退）。
        for (const key of ['baseHarnessDir', 'baseHarnessRef', 'taskSpec', 'taskRef']) {
          if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim())) {
            return `ERROR rsi_improve: parameter "${key}" must be a non-empty string, got ${JSON.stringify(args[key])}`
          }
        }

        // —— 模块 wiring（动态 import；缺模块返回显式错误，不静默） ——
        let runner
        try {
          runner = await import('./src/runner.js')
        } catch (e) {
          return `ERROR rsi_improve: cannot load src/runner.js: ${errText(e)}`
        }
        if (typeof runner.improve !== 'function') {
          return 'ERROR rsi_improve: src/runner.js does not export improve()'
        }

        let substrate
        try {
          const sub = await import('./src/substrate.js')
          if (typeof sub.materialize !== 'function') {
            return 'ERROR rsi_improve: src/substrate.js has no materialize() — probe stage unavailable'
          }
          if (typeof sub.configureSubstrate === 'function') {
            sub.configureSubstrate({
              runsDir: runsRoot(),
              workspaceRoot: workspace(),
              demo: { ...cfg.demo, enabled: mode === 'deterministic' ? true : cfg.demo.enabled },
              probeToolName: cfg.demo.probeToolName,
              timeoutMs: cfg.probe.timeoutMs,
              agentOptions: cfg.agentOptions || undefined,
            })
          }
          substrate = { materialize: sub.materialize, execute: sub.execute, release: sub.release }
        } catch (e) {
          return `ERROR rsi_improve: cannot load src/substrate.js: ${errText(e)}`
        }

        const surface = await import('./src/surface.js').catch(() => null)

        // —— R10：可选任务声明（taskSpec/taskRef）。缺省 = legacy 探针面（t01–t20 行为不变）——
        let taskSpecDoc = null
        let taskSpecSource = null
        let probeSpec = LEGACY_PROBE_SPEC
        if (args.taskSpec !== undefined || args.taskRef !== undefined) {
          if (args.taskSpec !== undefined && args.taskRef !== undefined) {
            return 'ERROR rsi_improve: pass at most one of "taskSpec" / "taskRef"'
          }
          const loaded = args.taskRef !== undefined
            ? await resolveTaskRef(args.taskRef, { workspaceRoot: workspace() })
            : await loadTaskSpecFile(args.taskSpec, { workspaceRoot: workspace() })
          if (!loaded.ok) return `ERROR rsi_improve: ${loaded.error}`
          taskSpecDoc = loaded
          probeSpec = loaded.probeSpec
          taskSpecSource = {
            kind: args.taskRef !== undefined ? 'task-ref' : 'task-spec',
            ref: args.taskRef !== undefined ? String(args.taskRef) : String(args.taskSpec),
            path: loaded.specPath,
            taskId: loaded.taskId,
            measurementWindow: loaded.measurementWindow || null,
          }
        }

        // base 树 / taskId（R10）：三种显式来源（目录 / ref / 任务声明里的 baseTree.dir）；
        // 都不给时**保持旧行为**：deterministic = G1 夹具，real = 经验库最新条目（空库回退夹具）。
        let baseTree = {}
        let baseSource = null
        let taskId = taskSpecDoc ? taskSpecDoc.taskId : undefined
        if (mode === 'deterministic') {
          try {
            const fx = await import('./src/demo-fixtures.js')
            if (typeof fx.ensureDemoTask === 'function') await fx.ensureDemoTask(workspace())
            if (typeof fx.demoBaseTree === 'function') baseTree = fx.demoBaseTree()
            if (fx.DEMO_TASK_ID) taskId = fx.DEMO_TASK_ID
          } catch (e) {
            return `ERROR rsi_improve: demo fixtures unavailable in deterministic mode: ${errText(e)}`
          }
          baseSource = { kind: 'demo-fixture', taskId: taskId || null, files: Object.keys(baseTree).sort() }
        } else {
          if (args.baseHarnessDir !== undefined && args.baseHarnessRef !== undefined) {
            return 'ERROR rsi_improve: pass at most one of "baseHarnessDir" / "baseHarnessRef"'
          }
          let explicitDir = null
          let baseKind = null
          if (args.baseHarnessDir !== undefined) {
            explicitDir = String(args.baseHarnessDir)
            baseKind = 'explicit-dir'
          } else if (args.baseHarnessRef !== undefined) {
            const ref = resolveBaseHarnessRef(args.baseHarnessRef, { workspaceRoot: workspace() })
            if (!ref.ok) return `ERROR rsi_improve: ${ref.error}`
            explicitDir = ref.dir
            baseKind = 'explicit-ref'
          } else if (taskSpecDoc && taskSpecDoc.baseTreeDir) {
            explicitDir = taskSpecDoc.baseTreeDir
            baseKind = 'task-spec'
          }
          if (explicitDir) {
            const read = await readBaseTreeDir(explicitDir, { workspaceRoot: workspace() })
            if (!read.ok) return `ERROR rsi_improve: ${read.error}`
            baseTree = read.tree
            baseSource = {
              kind: baseKind,
              ref: baseKind === 'explicit-dir'
                ? String(args.baseHarnessDir)
                : baseKind === 'explicit-ref'
                  ? String(args.baseHarnessRef)
                  : `${taskSpecDoc.taskId}/${taskSpecDoc.spec.baseTree.dir}`,
              ...describeBaseTree(read),
            }
          } else {
            // fail-fast（R10）：real 模式跑 tasks-real 真实任务却没有匹配 base 树 → 立刻报错，
            // 不浪费唯一一次真模。错误里直接给出两种显式选择。
            if (looksLikeRealTaskText(task)) {
              return 'ERROR rsi_improve: real task looks like a maintenance task over runs/ or a tasks-real/ task, ' +
                'but no matching base harness was selected. ' +
                'Pass taskRef:"rt01" (loads tasks-real/rt01/source.json + its declared base tree) or ' +
                'baseHarnessRef:"rt01" / baseHarnessDir:"tasks-real/rt01/base-tree". ' +
                'The default real-mode base is the latest ADOPTED library entry (by adopted_at), which is not ' +
                'task-matched and would silently run the wrong harness (R13/P1-1: fail-fast instead).'
            }
            const entry = await latestLibraryEntry()
            baseTree = entry ? entry.tree : {}
            baseSource = entry
              ? { kind: 'library-latest', id: entry.id, files: Object.keys(entry.tree).sort(), selection: entry.selection }
              : { kind: 'empty', files: [] }
            // G2 起步：经验库为空时用固定 base 装置（ledger 场景），并在 run 记录里标明来源。
            if (!baseTree || Object.keys(baseTree).length === 0) {
              try {
                const fx = await import('./src/demo-fixtures.js')
                if (typeof fx.ensureDemoTask === 'function') await fx.ensureDemoTask(workspace())
                if (typeof fx.demoBaseTree === 'function') baseTree = fx.demoBaseTree()
                if (fx.DEMO_TASK_ID) taskId = fx.DEMO_TASK_ID
                baseSource = { kind: 'demo-fixture', taskId: taskId || null, files: Object.keys(baseTree).sort() }
              } catch { /* 无 fixture：空树，让 preflight/编辑器暴露问题 */ }
            }
          }
        }

        // 入库 = 采纳（2026-10-22 语义修正）：improve **不**构造/传 library，也不写经验库。
        // 本环只在 runs/<runId>/experience.md 留候选经验；采纳（写 <libraryRoot>）只走 rsi_accept。
        const record = await runner.improve(ctx, {
          task,
          k,
          mode,
          taskId,
          baseTree,
          baseSource,
          taskSpecSource,
          probeSpec,
          substrate,
          surface,
          cfg: {
            autoAdopt: cfg.autoAdopt,
            libraryRoot: libraryRoot(),
            runsDir: runsRoot(),
            // R6/P2-3：runner 用 workspaceRoot 定位 .git（写 result.json.commit）；不 spawn 子进程。
            workspaceRoot: workspace(),
            budget: cfg.budget,
            demo: cfg.demo,
            judge: cfg.judge,
            probe: cfg.probe,
          },
        })

        const runId = (record && record.runId) || '(unknown)'
        // 采纳提示：rsi_accept 用它对齐 taskId/label（best-effort，不影响主流程）。
        // R6/P2-2：只有 status=done 的 run 才写 accept-hint —— failed/budget-exceeded run
        // 没有可采纳的候选经验，写 hint 只会误导（A/R2 P2-2）。
        const acceptHintWritten = Boolean(record && record.status === 'done')
        if (acceptHintWritten) {
          try {
            const hint = {
              runId,
              taskId: taskId || slugTask(task),
              label: (record && record.decision && record.decision.label) || null,
              adopted: Boolean(record && record.adopted),
            }
            await fsp.mkdir(path.join(runsRoot(), runId), { recursive: true })
            await fsp.writeFile(
              path.join(runsRoot(), runId, 'accept-hint.json'),
              JSON.stringify(hint, null, 2),
              'utf8',
            )
          } catch { /* best-effort */ }
        }

        // runId + 证据摘要（contrast.summary 前 500 字）+ adopted 状态
        const summary = record && record.contrast && typeof record.contrast.summary === 'string'
          ? record.contrast.summary.slice(0, 500)
          : ''
        const adopted = Boolean(record && record.adopted)
        const lines = [
          `runId: ${runId}`,
          `status: ${(record && record.status) || 'unknown'}`,
          `mode: ${mode}  k: ${k}`,
          `adopted: ${adopted}${record && record.pendingApproval ? ' (pendingApproval — 用 rsi_accept 人工采纳)' : ''}`,
        ]
        if (record && record.error) lines.push(`error: ${oneLine(record.error, 300)}`)
        // R10：base 树来源 + 任务声明来源（A 用它们核对"这一轮到底用了哪棵树/哪份声明"）。
        if (baseSource) {
          const idPart = baseSource.id ? ` id=${baseSource.id}` : ''
          const refPart = baseSource.ref ? ` ref=${oneLine(baseSource.ref, 100)}` : ''
          const filesPart = Array.isArray(baseSource.files) ? ` files=${baseSource.files.length}` : ''
          const basisPart = baseSource.selection && baseSource.selection.basis
            ? ` basis=${baseSource.selection.basis}`
            : ''
          lines.push(`base: kind=${baseSource.kind || '?'}${idPart}${refPart}${filesPart}${basisPart}`)
          // R13/P1-1：默认 base 的选择依据必须可见（T2 的"静默拿错树"变为显式告警 + result 记录）。
          if (baseSource.selection && baseSource.selection.explicit === false) {
            const sel = baseSource.selection
            const at = sel.adoptedAt ? ` adoptedAt=${sel.adoptedAt}` : ''
            const by = sel.adoptedBy ? ` adoptedBy=${sel.adoptedBy}` : ''
            const n = Array.isArray(sel.considered) ? sel.considered.length : 0
            lines.push(`base-selection: basis=${sel.basis}${at}${by} considered=${n} WARNING: ${sel.warning}`)
          }
        }
        if (taskSpecSource) {
          lines.push(`taskSpec: taskId=${taskSpecSource.taskId || '?'} path=${oneLine(taskSpecSource.path || '', 140)}`)
        }
        if (record && record.budget) {
          lines.push(`budget: modelCalls=${record.budget.modelCalls ?? 0} tokens=${record.budget.tokens ?? 0} elapsedMs=${record.budget.elapsedMs ?? 0}`)
        }
        if (record && record.decision) {
          lines.push(`decision: label=${record.decision.label || '?'} confidence=${record.decision.confidence || '?'} why=${oneLine(record.decision.why || '', 200)}`)
        }
        // R6/P1-1：outcome 显式进 CLI（done 也有 no-signal / no-signal-filtered 两种非成功结果；
        // 任何门禁不得把它计为 G2 成功——见 spike/verify-g2.mjs 判据 1）。
        if (record && record.outcome) {
          const reason = record.outcomeReason ? ` reason=${record.outcomeReason}` : ''
          const detail = record.outcomeDetail && Object.keys(record.outcomeDetail).length > 0
            ? ` detail=${oneLine(JSON.stringify(record.outcomeDetail), 200)}`
            : ''
          lines.push(`outcome: ${record.outcome}${reason}${detail}`)
        }
        // R7/P0：编辑器工具面降级（沙箱拒绝类）但候选已恢复 → 环继续跑完，partial 显式可见。
        if (record && record.partial) {
          lines.push(`partial: true reason=${record.partialReason || 'editor-sandbox-denial'} (editor degraded; candidates recovered and probed)`)
        }
        if (record && Array.isArray(record.candidates) && record.candidatesSource === 'propose') {
          lines.push(`candidates: recovered=${record.candidates.length} source=propose (proposal not probed)`)
        }
        if (record && record.commit) {
          lines.push(`commit: ${record.commit} runner=${record.runnerVersion || '?'}`)
        }
        // 入库 = 采纳：improve 只留候选经验；写库必须另走 rsi_accept。
        // R5/P2-1：只有 experience.md **确实存在**时才打印路径，不打印假路径。
        let experienceFileExists = false
        const candidateExpPath = record && record.experienceWritePolicy && record.experienceWritePolicy.candidate_experience_path
        if (candidateExpPath) {
          try {
            await fsp.access(path.join(runsRoot(), runId, candidateExpPath))
            experienceFileExists = true
          } catch { /* 文件不存在 → 不打印路径 */ }
        }
        const expLine = formatExperienceStatus(record, { pathExists: experienceFileExists })
        if (expLine) lines.push(expLine)
        if (record && record.failure) {
          lines.push(`failure: stage=${record.failure.stage || '?'} kind=${record.failure.kind || '?'} detail=${oneLine(record.failure.detail || '', 200)}`)
        }
        lines.push('evidence (contrast.summary, first 500 chars):')
        lines.push(summary || '(none)')
        return lines.join('\n')
      } catch (e) {
        return `ERROR rsi_improve: ${errText(e)}`
      }
    },
  })

  // ---------------------------------------------------------------- rsi_status
  ctx.tools.register({
    name: 'rsi_status',
    description: '查看 rsi_improve 的运行记录：给 runId 看单条详情；不给参数列最近 5 条（runId/task/adopted）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: '运行 id；缺省列最近 5 条' },
      },
      required: [],
    },
    output: textOutput(),
    async execute(args = {}) {
      try {
        const dir = runsRoot()
        const id = args.runId == null ? '' : String(args.runId).trim()
        if (id) {
          if (!SAFE_ID.test(id)) return `ERROR rsi_status: invalid runId ${JSON.stringify(args.runId)}`
          const { record, path: p, missing, error } = await readRun(id)
          if (missing) return `ERROR rsi_status: no run record at ${p}`
          if (!record) return `ERROR rsi_status: cannot read ${p}: ${error || 'unknown'}`
          return renderRecord(record, true)
        }

        let names = []
        try {
          const list = await fsp.readdir(dir, { withFileTypes: true })
          names = list.filter((d) => d.isDirectory() && SAFE_ID.test(d.name)).map((d) => d.name)
        } catch (e) {
          if (e && e.code === 'ENOENT') return `no runs yet (looked in ${dir})`
          return `ERROR rsi_status: cannot list ${dir}: ${errText(e)}`
        }
        names.sort().reverse()
        const rows = []
        for (const name of names) {
          if (rows.length >= 5) break
          const { record } = await readRun(name)
          if (!record) continue
          rows.push(`${name} | task=${oneLine(record.task, 60)} | adopted=${Boolean(record.adopted)} | status=${record.status || '?'}`)
        }
        if (rows.length === 0) return `no runs yet (looked in ${dir})`
        return [`recent runs (showing ${rows.length} of ${names.length}) in ${dir}:`, ...rows].join('\n')
      } catch (e) {
        return `ERROR rsi_status: ${errText(e)}`
      }
    },
  })

  // ---------------------------------------------------------------- rsi_library_list
  ctx.tools.register({
    name: 'rsi_library_list',
    description: '读取经验库索引 INDEX.md（<workspace>/<libraryRoot>/INDEX.md）。',
    parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    output: textOutput(),
    async execute() {
      try {
        const idx = path.join(libraryRoot(), 'INDEX.md')
        try {
          return await fsp.readFile(idx, 'utf8')
        } catch (e) {
          if (e && e.code === 'ENOENT') {
            return `（空库：${idx} 不存在；先 rsi_improve，再用 rsi_accept 采纳入库）`
          }
          throw e
        }
      } catch (e) {
        return `ERROR rsi_library_list: ${errText(e)}`
      }
    },
  })

  // ---------------------------------------------------------------- rsi_library_query
  ctx.tools.register({
    name: 'rsi_library_query',
    description: '按关键词（cue/lesson/evidence 小写子串命中计数）检索经验库条目。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cue: { type: 'string', description: '场景/缺陷关键词，例如 "跨文件对账"' },
      },
      required: ['cue'],
    },
    output: textOutput(),
    async execute(args = {}) {
      try {
        const cue = typeof args.cue === 'string' ? args.cue.trim() : ''
        if (!cue) return 'ERROR rsi_library_query: parameter "cue" (non-empty string) is required'
        let lib
        try {
          lib = await import('./src/library.js')
        } catch (e) {
          return `ERROR rsi_library_query: cannot load src/library.js: ${errText(e)}`
        }
        if (typeof lib.createLibrary !== 'function') {
          return 'ERROR rsi_library_query: src/library.js does not export createLibrary()'
        }
        const surface = await import('./src/surface.js').catch(() => null)
        const store = lib.createLibrary({ root: libraryRoot(), surface })
        const hits = await store.search(cue, { limit: 5 })
        if (!hits || hits.length === 0) return `无命中：${cue}`
        return hits.map((h) => [
          `## ${h.taskId} (score ${h.score})`,
          `cue: ${oneLine(h.cue, 200)}`,
          `lesson: ${oneLine(h.lesson, 300)}`,
          `evidence: ${oneLine(h.evidence, 300)}`,
        ].join('\n')).join('\n\n')
      } catch (e) {
        return `ERROR rsi_library_query: ${errText(e)}`
      }
    },
  })

  // ---------------------------------------------------------------- rsi_ab（G4）
  ctx.tools.register({
    name: 'rsi_ab',
    description:
      'G4 A/B：同一批任务上跑 base harness vs 采纳后 harness（一臂一会话），输出完成率/重做率/耗时/成本/回归报告，' +
      `并把结果写到 ${'runs/<abId>/'}。tasksDir 缺省 'tasks'；adopted 臂缺省取经验库最新条目。`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tasksDir: { type: 'string', description: "任务目录（缺省 'tasks'；每个子目录含 ledger.csv+expected.txt）" },
        limit: { type: 'number', description: '可选：只跑 N 个任务（调试/子集抽样用）' },
        offset: { type: 'number', description: '可选：从第 N 个任务开始取样（与 limit 配合做非前缀子集）' },
        timeoutMs: { type: 'number', description: '每臂会话超时（默认 90000）' },
      },
      required: [],
    },
    output: textOutput(),
    async execute(args = {}) {
      try {
        const ab = await import('./src/ab.js')
        const sub = await import('./src/substrate.js')
        const fx = await import('./src/demo-fixtures.js')
        sub.configureSubstrate({
          runsDir: runsRoot(),
          workspaceRoot: workspace(),
          demo: { ...cfg.demo, enabled: true },
          probeToolName: cfg.demo.probeToolName,
          timeoutMs: cfg.probe.timeoutMs,
          agentOptions: cfg.agentOptions || undefined,
        })
        const substrate = { materialize: sub.materialize, execute: sub.execute, release: sub.release }
        // 两臂树来源必须显式（R5/P1-4）：base 固定为 G4 注入缺陷夹具，**不是**"改进前"的实测基线；
        // 缺省不得把 fixture 的 0→20/20 当改进效果（loop README §验收真实性规则）。
        const baseTree = fx.demoBaseTree()
        const baseSource = 'fixture:demoBaseTree (G4 injected-defect baseline — NOT a measured pre-improvement tree)'
        const libEntry = await latestLibraryEntry()
        let adoptedTree
        let adoptedSource
        if (libEntry) {
          adoptedTree = libEntry.tree
          adoptedSource = `library:${cfg.libraryRoot}#${libEntry.id} (adopted entry via rsi_accept)`
        } else {
          // 还没有采纳条目时，用确定性编辑器给的 invariant 候选作为"拟采纳"臂（G4 可行性验证）
          const ed = await import('./src/demo-editor.js')
          const proposed = ed.proposeDeterministic({ task: 'ledger', baseTree })
          adoptedTree = proposed.candidates[0].tree
          adoptedSource = 'fixture:demo-editor.invariant (proposed only — NOT adopted, no library entry)'
        }
        let tasks = await ab.loadTasks(path.resolve(workspace(), args.tasksDir || 'tasks'))
        const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
        if (offset > 0) tasks = tasks.slice(offset)
        if (Number.isInteger(args.limit) && args.limit > 0) tasks = tasks.slice(0, args.limit)
        if (tasks.length === 0) return 'ERROR rsi_ab: no tasks found (need tasks/<id>/{ledger.csv,expected.txt})'
        const out = await ab.runAB({
          ctx,
          substrate,
          arms: [
            { name: 'base', tree: baseTree, source: baseSource },
            { name: 'adopted', tree: adoptedTree, source: adoptedSource },
          ],
          tasks,
          runsRoot: runsRoot(),
          timeoutMs: Number.isFinite(args.timeoutMs) ? args.timeoutMs : 90000,
        })
        const b = out.metrics.base
        const a = out.metrics.adopted
        return [
          `abId: ${out.abId}`,
          `dir: ${out.dir}`,
          `tasks: ${out.taskCount}`,
          `base: ${b.passed}/${b.tasks} completion=${b.completionRate} redo=${b.redoTasks} calls=${b.modelCalls} tokens=${b.tokens} avgMs=${b.avgElapsedMs}`,
          `adopted: ${a.passed}/${a.tasks} completion=${a.completionRate} redo=${a.redoTasks} calls=${a.modelCalls} tokens=${a.tokens} avgMs=${a.avgElapsedMs}`,
          `delta completionRate: ${out.delta.completionRate}`,
          `regressions: ${out.regressions.length ? out.regressions.join(',') : '(none)'}`,
          ...(Array.isArray(out.armsMeta) ? out.armsMeta.map((m) => `arm-source ${m.name}: ${m.source}`) : []),
          `report: ${path.join(out.dir, 'report.md')}`,
        ].join('\n')
      } catch (e) {
        return `ERROR rsi_ab: ${errText(e)}`
      }
    },
  })

  // ---------------------------------------------------------------- rsi_accept
  ctx.tools.register({
    name: 'rsi_accept',
    description:
      '人工采纳唯一入口（也是**唯一写经验库的路径**）：把某次 run 的候选 harness 写入经验库。' +
      '流程 = guard.checkCandidate（白名单/grader 词/大小上限）→ 采纳前快照 → library.add → 失败自动回滚。' +
      'EXPERIENCE.md 记录显式采纳元数据 adopted/adopted_by(rsi_accept)/adopted_at/label/run。返回 diff 摘要与快照 id。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: 'rsi_improve 返回的运行 id' },
        label: {
          type: 'string',
          description: "候选标签（如 'invariant' / 'domain'），对应 runs/<runId>/harness-<label>.json；缺省用 decision.label",
        },
      },
      required: ['runId'],
    },
    output: textOutput(),
    async execute(args = {}) {
      try {
        const runId = args.runId == null ? '' : String(args.runId).trim()
        if (!runId || !SAFE_ID.test(runId)) {
          return `ERROR rsi_accept: parameter "runId" must match ${SAFE_ID}, got ${JSON.stringify(args.runId)}`
        }
        // label 显式给出时先做格式校验（再查 run，错误更早更明确）
        const rawLabel = args.label == null ? '' : String(args.label).trim()
        if (rawLabel && !SAFE_ID.test(rawLabel)) {
          return `ERROR rsi_accept: parameter "label" must match ${SAFE_ID}, got ${JSON.stringify(args.label)}`
        }

        const runDir = path.join(runsRoot(), runId)
        const { record, path: resultPath, missing, error } = await readRun(runId)
        if (missing) return `ERROR rsi_accept: no run record at ${resultPath}`
        if (!record) return `ERROR rsi_accept: cannot read ${resultPath}: ${error || 'unknown'}`

        // label：显式参数 → accept-hint → decision.label
        let label = rawLabel
        if (!label) {
          try {
            const hint = JSON.parse(await fsp.readFile(path.join(runDir, 'accept-hint.json'), 'utf8'))
            if (hint && typeof hint.label === 'string') label = hint.label
          } catch { /* fallthrough */ }
        }
        if (!label && record.decision && record.decision.label) label = String(record.decision.label)
        if (!label || !SAFE_ID.test(label)) {
          return `ERROR rsi_accept: parameter "label" is required (no decision.label in run ${runId}); got ${JSON.stringify(args.label)}`
        }

        // taskId：accept-hint（rsi_improve 写）→ record.taskId → task slug
        let taskId = slugTask(record.task)
        try {
          const hint = JSON.parse(await fsp.readFile(path.join(runDir, 'accept-hint.json'), 'utf8'))
          if (hint && typeof hint.taskId === 'string' && hint.taskId.trim()) taskId = hint.taskId.trim()
        } catch { /* 无 hint 用 slug */ }
        if (record.taskId) taskId = String(record.taskId)

        // 候选树：runs/<runId>/harness-<label>.json（runner 落盘）→ result.json 内嵌树
        const tree = await loadCandidateTree(runDir, label, record)
        if (!tree) {
          const available = await listCandidateLabels(runDir)
          return `ERROR rsi_accept: no candidate tree for label=${label} in ${runDir}` +
            (available.length ? ` (available: ${available.join(', ')})` : '')
        }

        // 1) 闸门：白名单 + grader 词 + 大小上限（fail-closed）
        let guard
        try {
          guard = await import('./src/guard.js')
        } catch (e) {
          return `ERROR rsi_accept: cannot load src/guard.js — refusing to adopt without the safety gate: ${errText(e)}`
        }
        const check = guard.checkCandidate(tree)
        if (!check.ok) {
          return [
            `ERROR rsi_accept: candidate rejected by guard (${check.reasons.length} reason(s)):`,
            ...check.reasons.map((r) => `- ${r}`),
          ].join('\n')
        }

        // 经验（cue/lesson/evidence 非空）必须来自本 run 的 reflect 输出；否则拒绝入库（红线 6）
        const exp = record.experience
        const usableExp = isPlainObject(exp)
          && ['cue', 'lesson', 'evidence'].every((f) => typeof exp[f] === 'string' && exp[f].trim())
        if (!usableExp) {
          return `ERROR rsi_accept: run ${runId} has no usable experience (cue/lesson/evidence must be non-empty) — nothing was written`
        }

        const surface = await import('./src/surface.js').catch(() => null)
        let libMod
        try {
          libMod = await import('./src/library.js')
        } catch (e) {
          return `ERROR rsi_accept: cannot load src/library.js — nothing was written: ${errText(e)}`
        }
        const root = libraryRoot()
        const store = libMod.createLibrary({ root, surface })
        const before = ((await store.loadEntry(taskId).catch(() => null)) || {}).tree || {}

        // 2) 快照 + 3) 带回滚写库
        const snapshot = await guard.createSnapshot({ root, label: `${runId}-${label}` })
        const outcome = await guard.adoptWithRollback({
          snapshot,
          apply: () => store.add({
            taskId,
            harness: tree,
            why: (record.decision && record.decision.why) || '',
            label,
            runId,
            experience: exp,
            // 显式采纳元数据：入库=采纳，写入 EXPERIENCE.md 的 adopted_by/adopted_at/label/run
            adoption: {
              by: 'rsi_accept',
              at: new Date().toISOString(),
              label,
              runId,
              snapshotId: snapshot.id,
            },
          }),
          verify: (r) => (r && r.ok === true)
            ? true
            : { ok: false, reason: (r && r.reason) || 'library.add returned ok=false' },
        })
        if (!outcome.ok) {
          return [
            `ERROR rsi_accept: ${outcome.error}`,
            `rolledBack: ${outcome.rolledBack}${outcome.rollbackError ? ` (rollbackError: ${outcome.rollbackError})` : ''}`,
            'nothing was adopted',
          ].join('\n')
        }

        // 4) diff 摘要
        const diff = surface && typeof surface.diffTrees === 'function'
          ? surface.diffTrees(before, tree)
          : { added: [], removed: [], modified: [], alwaysOnCharDelta: 0 }
        const lines = [
          'ok: true',
          `taskId: ${taskId}`,
          `label: ${label}`,
          `snapshot: ${snapshot.id} (${snapshot.dir})`,
          `entry: ${(outcome.applied && outcome.applied.dir) || ''}`,
          `diff: +${diff.added.length} added / -${diff.removed.length} removed / ~${diff.modified.length} modified (alwaysOnCharDelta ${diff.alwaysOnCharDelta})`,
        ]
        if (diff.added.length) lines.push(`added: ${diff.added.join(', ')}`)
        if (diff.removed.length) lines.push(`removed: ${diff.removed.join(', ')}`)
        if (diff.modified.length) lines.push(`modified: ${diff.modified.join(', ')}`)
        lines.push(`回滚：delete the entry or restore snapshot ${snapshot.id}（guard.createSnapshot 返回的 restore()）`)
        return lines.join('\n')
      } catch (e) {
        return `ERROR rsi_accept: ${errText(e)}`
      }
    },
  })

  // Cordis 随 ctx.effect 自动撤销以上注册；无需手工清理。
}

/* ------------------------------ internals ------------------------------ */

/**
 * rsi_improve 输出的 experience 状态行（纯函数，便于单测）。
 * R5/P2-1：只有 `experience.md` **确实存在**时才打印路径；`experience=null` / 文件缺失时
 * 显式说明是 none（历史 run 曾打印不存在的 `runs/<runId>/experience.md` 假路径）。
 * @param {object} record - RunRecord
 * @param {{ pathExists?: boolean }} [opts]
 * @returns {string|null} null = 该 run 没有 candidate-only 语义（无 policy）
 */
export function formatExperienceStatus(record, { pathExists = false } = {}) {
  const rec = record || {}
  const policy = rec.experienceWritePolicy
  if (!policy || policy.library_write !== false) return null
  const rel = policy.candidate_experience_path
  const runId = rec.runId || '<runId>'
  const hasExperience = Boolean(rec.experience && typeof rec.experience === 'object')
  if (hasExperience && rel && pathExists) {
    return `experience: candidate-only (library_write=false) path=runs/${runId}/${rel}; adopt with rsi_accept`
  }
  if (!hasExperience) {
    if (rec.status === 'failed') return 'experience: none (run status=failed — no candidate experience)'
    // R6/P1-1：done + no-signal 两因分开打印（no-signal=无证据；no-signal-filtered=命中 grader 软过滤）。
    if (rec.outcome === 'no-signal-filtered') {
      const kw = rec.outcomeDetail && Array.isArray(rec.outcomeDetail.keywords)
        ? ` keywords=${rec.outcomeDetail.keywords.join(',')}`
        : ''
      return `experience: none (outcome=no-signal-filtered — experience text hit the grader keyword soft filter${kw}; not a learned result)`
    }
    if (rec.outcome === 'no-signal') {
      return 'experience: none (outcome=no-signal — contrast has no fixed/regressions evidence; not a learned result, not a G2 success)'
    }
    return 'experience: none (reflect returned no usable experience — no experience.md written)'
  }
  return `experience: none (expected runs/${runId}/${rel || 'experience.md'} is missing)`
}

/** 读候选树：runs/<runId>/harness-<label>.json 优先，其次 result.json 内嵌。 */
async function loadCandidateTree(runDir, label, record) {
  try {
    const t = JSON.parse(await fsp.readFile(path.join(runDir, `harness-${label}.json`), 'utf8'))
    if (allStrings(t)) return t
  } catch { /* fallthrough */ }
  const candidates = Array.isArray(record && record.candidates) ? record.candidates : []
  for (const c of candidates) {
    if (!c || c.label !== label) continue
    for (const key of ['tree', 'harness', 'deliverable']) {
      if (allStrings(c[key])) return c[key]
    }
  }
  const decidedLabel = record && record.decision && record.decision.label
  if (record && allStrings(record.successor) && (!decidedLabel || decidedLabel === label)) {
    return record.successor
  }
  return null
}

async function listCandidateLabels(runDir) {
  try {
    const list = await fsp.readdir(runDir)
    return list
      .filter((f) => /^harness-.+\.json$/.test(f))
      .map((f) => f.replace(/^harness-/, '').replace(/\.json$/, ''))
      .sort()
  } catch {
    return []
  }
}

function renderRecord(record, detail) {
  const lines = [
    `runId: ${record.runId || '?'}`,
    `task: ${oneLine(record.task, 160)}`,
    `status: ${record.status || '?'}  adopted: ${Boolean(record.adopted)}  mode: ${record.mode || '?'}  k: ${record.k ?? '?'}`,
  ]
  if (!detail) return lines.join('\n')
  if (record.startedAt) lines.push(`startedAt: ${record.startedAt}`)
  if (record.finishedAt) lines.push(`finishedAt: ${record.finishedAt}`)
  if (record.error) lines.push(`error: ${oneLine(record.error, 300)}`)
  if (record.failure) {
    lines.push(`failure: stage=${record.failure.stage || '?'} kind=${record.failure.kind || '?'} detail=${oneLine(record.failure.detail || '', 200)}`)
  }
  if (record.outcome) {
    const reason = record.outcomeReason ? ` reason=${record.outcomeReason}` : ''
    lines.push(`outcome: ${record.outcome}${reason}`)
  }
  if (record.partial) lines.push(`partial: true reason=${record.partialReason || 'editor-sandbox-denial'}`)
  if (record.candidatesSource) lines.push(`candidatesSource: ${record.candidatesSource} (candidates=${Array.isArray(record.candidates) ? record.candidates.length : 0})`)
  if (record.commit) lines.push(`commit: ${record.commit} runner=${record.runnerVersion || '?'}`)
  if (record.pendingApproval) lines.push('pendingApproval: true (use rsi_accept to adopt)')
  if (record.decision) {
    lines.push(`decision: label=${record.decision.label || '?'} confidence=${record.decision.confidence || '?'}`)
    if (record.decision.why) lines.push(`why: ${oneLine(record.decision.why, 300)}`)
  }
  if (record.contrast) {
    const summary = typeof record.contrast.summary === 'string' ? record.contrast.summary.slice(0, 300) : ''
    if (summary) lines.push(`contrast.summary: ${summary}`)
  }
  if (record.budget) {
    lines.push(`budget: modelCalls=${record.budget.modelCalls ?? 0} tokens=${record.budget.tokens ?? 0} elapsedMs=${record.budget.elapsedMs ?? 0}`)
  }
  return lines.join('\n')
}
