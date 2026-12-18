// plugin/src/config.js — 插件配置（docs/30-interface.md §7）。纯函数，无 IO。
//
// 契约：
//   - `DEFAULT_CONFIG` 是 POC 默认值（红线 4/5：autoAdopt=false、预算硬上限）。
//   - `resolveConfig(raw)` 合并 patch config 与默认值；**非法值一律抛 Error，
//     且消息必须带字段名**（fail-closed，方便定位是哪个配置项写错）。
//   - 无 `export const Config`（B3 实测：cordis.patch.yml 的 config 原样进 apply）。

export const CONFIG_VERSION = '1.1'

export const DEFAULT_CONFIG = Object.freeze({
  // D3：k 默认 1、上限 2
  k: 1,
  // 红线 4：默认必须人工确认
  autoAdopt: false,
  // D7：经验库（相对工作区根）
  libraryRoot: '.dsh/harness-library',
  // 运行记录目录（相对工作区根）。runsRoot 为规范名；runsDir 是 runner/substrate
  // 侧在用的别名，resolveConfig 会把两者同步成同一个值。
  runsRoot: 'runs',
  runsDir: 'runs',
  // 工作区根：缺省 null = process.cwd()；嵌入方/测试可覆盖（绝对路径允许）。
  workspaceRoot: null,
  // 红线 5：单任务预算硬上限
  budget: Object.freeze({ modelCalls: 8, tokens: 300000, wallMs: 900000 }),
  probe: Object.freeze({ timeoutMs: 300000 }),
  judge: Object.freeze({ enabled: false, provider: null, model: null, timeoutMs: 120000 }),
  // G1 确定性演示面（docs/40-g1-scenario.md）；POC 期默认开，生产应关。
  demo: Object.freeze({
    enabled: true,
    probeToolName: 'rsi_demo_run',
    timeoutMs: 15000,
    mockProvider: null,
  }),
  // 传给 ctx.agents.create 的额外 agentOptions（null = 不传）
  agentOptions: null,
})

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function fail(field, message, got) {
  const suffix = got === undefined ? '' : `, got ${JSON.stringify(got)}`
  throw new Error(`config.${field}: ${message}${suffix}`)
}

function checkBool(v, field) {
  if (typeof v !== 'boolean') fail(field, 'boolean required', v)
}

function checkNonEmptyString(v, field) {
  if (typeof v !== 'string' || v.trim() === '') fail(field, 'non-empty string required', v)
  if (v.includes('\u0000')) fail(field, 'must not contain NUL', v)
}

/** 写域约束：libraryRoot / runsRoot 必须是工作区内的相对路径（红线：不写工作区外）。 */
function checkWorkspaceRelative(v, field) {
  checkNonEmptyString(v, field)
  const norm = v.replace(/\\/g, '/')
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    fail(field, 'must be relative to the workspace (absolute paths are rejected)', v)
  }
  if (norm.split('/').includes('..')) {
    fail(field, 'must not contain ".." segments', v)
  }
}

function checkNullOrString(v, field) {
  if (v === null || v === undefined) return
  checkNonEmptyString(v, field)
}

/**
 * 合并 patch config 与默认值，校验后返回。
 * 非法值抛 Error，消息形如 `config.k: integer in [1,2] required, got 3`。
 * @param {object} [raw]
 */
export function resolveConfig(raw = {}) {
  if (raw == null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config: object required (got ' + JSON.stringify(raw) + ')')
  }

  const cfg = {
    ...DEFAULT_CONFIG,
    ...raw,
    budget: { ...DEFAULT_CONFIG.budget, ...(raw.budget || {}) },
    probe: { ...DEFAULT_CONFIG.probe, ...(raw.probe || {}) },
    judge: { ...DEFAULT_CONFIG.judge, ...(raw.judge || {}) },
    demo: { ...DEFAULT_CONFIG.demo, ...(raw.demo || {}) },
  }

  // —— 标量 ——
  if (!Number.isInteger(cfg.k) || cfg.k < 1 || cfg.k > 2) {
    fail('k', 'integer in [1,2] required', cfg.k)
  }
  checkBool(cfg.autoAdopt, 'autoAdopt')

  // —— 路径（写域内相对路径） ——
  checkWorkspaceRelative(cfg.libraryRoot, 'libraryRoot')
  checkWorkspaceRelative(cfg.runsRoot, 'runsRoot')
  checkWorkspaceRelative(cfg.runsDir, 'runsDir')

  // runsRoot ↔ runsDir 别名同步（runner/substrate 读 runsDir）
  const rawRunsRoot = raw.runsRoot
  const rawRunsDir = raw.runsDir
  if (rawRunsRoot !== undefined && rawRunsDir !== undefined && cfg.runsRoot !== cfg.runsDir) {
    fail('runsRoot/runsDir', 'aliases must match each other', { runsRoot: cfg.runsRoot, runsDir: cfg.runsDir })
  }
  if (rawRunsRoot !== undefined && rawRunsDir === undefined) cfg.runsDir = cfg.runsRoot
  if (rawRunsDir !== undefined && rawRunsRoot === undefined) cfg.runsRoot = cfg.runsDir

  // workspaceRoot：null 或非空字符串（允许绝对路径，属于显式覆盖）
  if (cfg.workspaceRoot !== null && cfg.workspaceRoot !== undefined) {
    checkNonEmptyString(cfg.workspaceRoot, 'workspaceRoot')
  } else {
    cfg.workspaceRoot = null
  }

  // —— 预算（红线 5） ——
  for (const key of ['modelCalls', 'tokens', 'wallMs']) {
    const v = cfg.budget[key]
    if (!isFiniteNumber(v) || v < 0) {
      fail(`budget.${key}`, 'non-negative finite number required', v)
    }
  }

  // —— probe / judge / demo ——
  if (!isFiniteNumber(cfg.probe.timeoutMs) || cfg.probe.timeoutMs <= 0) {
    fail('probe.timeoutMs', 'positive number required', cfg.probe.timeoutMs)
  }
  checkBool(cfg.judge.enabled, 'judge.enabled')
  checkNullOrString(cfg.judge.provider, 'judge.provider')
  checkNullOrString(cfg.judge.model, 'judge.model')
  if (!isFiniteNumber(cfg.judge.timeoutMs) || cfg.judge.timeoutMs <= 0) {
    fail('judge.timeoutMs', 'positive number required', cfg.judge.timeoutMs)
  }
  checkBool(cfg.demo.enabled, 'demo.enabled')
  checkNonEmptyString(cfg.demo.probeToolName, 'demo.probeToolName')
  if (!isFiniteNumber(cfg.demo.timeoutMs) || cfg.demo.timeoutMs <= 0) {
    fail('demo.timeoutMs', 'positive number required', cfg.demo.timeoutMs)
  }
  checkNullOrString(cfg.demo.mockProvider, 'demo.mockProvider')

  // —— agentOptions ——
  if (cfg.agentOptions !== null && cfg.agentOptions !== undefined) {
    if (typeof cfg.agentOptions !== 'object' || Array.isArray(cfg.agentOptions)) {
      fail('agentOptions', 'object or null required', cfg.agentOptions)
    }
  } else {
    cfg.agentOptions = null
  }

  return cfg
}

/** 给日志/结果用的可序列化快照。 */
export function configSnapshot(cfg) {
  return JSON.parse(JSON.stringify(cfg))
}
