# dsh-harness-rsi —— Harness² 风格递归自改进（DSH bundle 插件，POC）

> 本文档写于开发现场：文中出现的 `docs/…`、`spike/…`、`loop/…`、`tasks/t01..t20` 指开发工作区的审计
> 材料与验收脚本，**未随本仓库发布**；本仓库只发布 `plugin/`（插件本体）与 `tasks-real/`（单测夹具）。

对给定任务跑「Propose → Probe → Compose」改进环：提候选 harness → 一候选一会话并行探测 →
行为对比（diff + 证据）→ **人工确认后**写入项目本地经验库（`EXPERIENCE.md` + `INDEX.md`）。
纯 JS 外置 bundle，无构建步骤，只用 node 内置模块（外置 bundle 不能 import `@deepseek-ai/*`，
宿主能力一律走工具注入的端口，见下「安全面」）。

## 安装

插件包在本仓库的 `plugin/` 子目录（`tasks-real/` 是单测夹具，见根 README）。

```text
# 1) DSH 市场（已上架后）：搜 "harness-rsi" 点安装

# 2) 命令行（子目录安装，与市场条目生成的命令同源）
dsh plugin --profile <profile> add github:orphiczhou/dsh-harness-rsi#path:/plugin

# 3) 本地开发：link 工作副本
dsh plugin --profile <profile> link D:\path\to\dsh-harness-rsi\plugin
```

安装后在 `cordis.patch.yml` 的配置段里按需调预算与开关（键名与默认值见下「配置」），重启 Desktop
生效。插件名保持 `@local/dsh-harness-rsi`（bundle id `harness-rsi`）——改包名会让已安装的 profile
依赖与 `cordis.patch.yml` 的 `name` 脱钩，故发布时不改。

## 工具面（模型可见，共 6 个）

| 工具 | 入参 | 行为 |
|---|---|---|
| `rsi_improve` | `{task, k?, mode?, taskRef?, taskSpec?, baseHarnessRef?, baseHarnessDir?}` | 跑完整改进环（runner.js）；返回 runId + 证据摘要（contrast.summary 前 500 字）+ adopted 状态。**不写经验库**：候选经验留 `runs/<runId>/experience.md`，入库须走 `rsi_accept`。R10 起可显式选择 base 树/任务声明（见下节）；**都不传时** real 模式取经验库**最近采纳**条目（R13/P1-1，见下节）。 |
| `rsi_status` | `{runId?}` | 读 `runs/<runId>/result.json` 详情；无参列最近 5 条（runId/task/adopted） |
| `rsi_library_list` | `{}` | 读 `<workspace>/<libraryRoot>/INDEX.md` |
| `rsi_library_query` | `{cue}` | 按 cue/lesson/evidence 关键词检索经验库 |
| `rsi_ab` | `{tasksDir?, limit?, offset?, timeoutMs?}` | G4 A/B：同一批任务上跑 base harness vs 采纳后 harness（一臂一会话），输出完成率/重做率/耗时/成本/回归报告到 `runs/<abId>/` |
| `rsi_accept` | `{runId, label?}` | **人工采纳唯一入口（经验库唯一写入口）**：guard 校验 → 快照 → library.add → 失败自动回滚，返回 diff 摘要 |

工具内错误一律返回 `ERROR <tool>: ...` 结构化文本，不抛未捕获异常。

## 经验库语义：候选经验 vs 采纳入库（2026-10-22 修正）

- **候选经验**：`rsi_improve` 只把本次改进环的候选经验写到 `runs/<runId>/experience.md`，**不写经验库**。
- **入库 = 采纳**：唯一入口是 `rsi_accept`（人工）。它把候选树 `runs/<runId>/harness-<label>.json` 与 run 记录里的 `record.experience` 写成 `<workspace>/<libraryRoot>/harnesses/<taskId>/{harness/,EXPERIENCE.md}`，并重建 `INDEX.md`、留采纳前快照。

`EXPERIENCE.md` 采纳字段（2026-10-22 起，由 `rsi_accept` 写入）：

```text
# <taskId>

- adopted: true
- adopted_by: rsi_accept
- adopted_at: 2026-10-22T10:30:00.000Z
- label: invariant
- run: rsi-20261021132156-1
- cue: ...
- lesson: ...
- evidence: ...
- confidence: medium
```

| 字段 | 含义 |
|---|---|
| `adopted` | 布尔；入库即已采纳，采纳条目恒 `true`（不再把候选标签写进这一行） |
| `adopted_by` | 采纳动作入口；当前固定 `rsi_accept`（人工闸门体现为工具入口，不写 `human`） |
| `adopted_at` | 采纳时间（`new Date().toISOString()`） |
| `label` | 采纳的候选标签（对应 `runs/<runId>/harness-<label>.json`） |
| `run` | 来源 run id |
| `cue` / `lesson` / `evidence` / `confidence` | 经验正文（reflect 产出） |

旧条目（2026-10-22 之前写入，如 `.dsh/harness-library/harnesses/ledger-1/EXPERIENCE.md`）是旧格式 `- adopted: \`<label>\` (run \`<id>\`)`：仍可解析，但不会把旧 label 当作布尔采纳（`legacy_format: true`、`legacy_adopted_label: '<label>'`、`adopted: null`）；解析结果字段名为 camelCase `adoptedBy / adoptedAt / label / run`。

## 配置（`cordis.patch.yml` → `apply(ctx, config)`）

```yaml
k: 1                      # 并行候选数 1..2
autoAdopt: false          # 红线：默认必须人工确认（rsi_accept）
libraryRoot: '.dsh/harness-library'
runsDir: 'runs'           # 运行记录（runsRoot 为同义别名）
budget: { modelCalls: 8, tokens: 300000, wallMs: 900000 }   # 硬上限，超限即停
probe: { timeoutMs: 300000 }   # 探测会话 AND 编辑器会话（proposer）的超时；R5 起编辑器不再硬编码 90s
judge: { enabled: false, provider: null, model: null, timeoutMs: 120000 }   # R13/P1-4；默认 disabled
demo: { enabled: true }   # G1 确定性演示面；生产应关
```

## 任务声明制与 base 树来源（R10，2026-10-22）

真实维护任务（`tasks-real/rt01`）与 `tasks/t01..t20` 的 CSV 对账任务口径不同，R10 把三处
"写死"改成**任务声明**，同时保持旧路径逐字节不变：

| 可选参数 | 作用 | 不传时 |
|---|---|---|
| `taskRef: "rt01"` / `"task:rt01"` | 读 `tasks-real/rt01/source.json`（任务声明） | legacy 探针面：`csv` 必填、`Total: <两位小数>` 协议（t01–t20 不变） |
| `taskSpec: "<path>"` | 同上，显式给声明文件路径 | 同上 |
| `baseHarnessRef: "rt01"` | base 树 = `tasks-real/rt01/base-tree/` | real 模式取经验库最新条目（空库回退 G1 夹具）；对 `tasks-real/` 任务会 fail-fast 拒绝 |
| `baseHarnessDir: "<path>"` | base 树 = 该目录（绝对或工作区相对） | 同上 |

`source.json` 的声明形状（详见 `docs/30-interface.md` §5.1 与 `tasks-real/rt01/README.md`）：

```json
{
  "measurementWindow": { "field": "startedAt", "until": "2026-10-22T00:00:00.000Z" },
  "baseTree": { "dir": "base-tree", "defect": { "file": "scripts/x.js", "find": "a", "replace": "b" } },
  "probe": {
    "args": {},
    "sandboxReads": ["runs"],
    "outputContract": { "lineRegex": "^Count: \\d+ runIds=...$", "requireSingleLine": true, "instruction": "..." }
  }
}
```

- 探针工具参数 schema、沙箱读集、探测协议文案全部由 `probe` 派生（`plugin/src/task-spec.js`）；
- `sandboxReads` 只能指向工作区内，且**不得覆盖任务目录/工作区根**（`expected.txt` 静态禁读）；
  运行时再由 Node permission sandbox 拒绝越界读取（第二道闸）；
- **R11/P0 读集归一化**：`--allow-fs-read` 列表先做**去重 → 剔除被其它条目覆盖的子孙 → 父先子后**
  （`normalizeSandboxReads`/`permissionArgs`）。运行期 harness 目录是声明读根 `runs/` 的**子孙**
  （`runs/_sessions/<sid>/harness`），若排在父前，Node 24 会丢失父授权（A7 真跑 `ERR_ACCESS_DENIED`）。
  归一化**只调整顺序/覆盖，不新增条目**——声明外路径仍不可读；legacy `[harnessDir, csv]` 语义不变；
- `result.json` 新增 `baseSource`（`explicit-dir|explicit-ref|task-spec|library-latest|demo-fixture`）、
  `taskSpecSource`、`probeSpec` 三个来源字段；候选 `deliverable.outputContract` 记录输出契约判定
  （只作证据，不改变 `ok` 语义）；
- 真实任务的 base 树必须有 `systemprompt.md` / `guardrails.md` / `tool_descriptions/tool_guidance.md`
  + 至少一个 `scripts/<name>.js`（`readBaseTreeDir` 校验）；0 模型 dry-run 见
  `node spike/dry-run-real-task.mjs`。

## 默认 base 选择（R13/P1-1，2026-10-23）

`real` 模式**不传** `taskRef`/`taskSpec`/`baseHarnessRef`/`baseHarnessDir` 时：

- base = 经验库中**最近采纳**的条目（按 `EXPERIENCE.md` 的 `- adopted_at:`；旧格式无 adopted_at 时回退
  EXPERIENCE.md 的文件 mtime 并标注 `basis=mtime-fallback`）。**不再取 `entries()` 的字典序末位**——
  后者与任务无关、换名就漂移（round-9 T2 D2/D3）。
- 选择依据是**可见的**：`result.baseSource.selection = {basis, adoptedAt, adoptedBy, considered[], explicit:false, warning}`，
  CLI 另打印一行 `base-selection: basis=adopted_at … WARNING: … not task-matched`。
- **引用 `runs/` 的真实任务**（以及 `tasks-real/`/`rt01` 字样）缺显式 base → **fail-fast**
  （`ERROR rsi_improve: … no matching base harness was selected`，不建 run、不烧真模）。
  这类任务是审计 run 记录，与库里的 CSV/归一化 harness 族不同源；显式 opt-in 是唯一正确姿势。
- **不变**：`taskRef:"rt01"` → `baseSource.kind=task-spec`；显式目录/ref → `explicit-dir|explicit-ref`
  （opt-in，不带 selection）；`tasks/t01..t20` 的 CSV 任务文本不引用 `runs/` → legacy 路径与探针面逐字不变。
- 0 模型验收：`node spike/verify-base-selection.mjs`（10 判据）；单测 `plugin/test/base-selection.test.js`。

## 证据可复现与结构化 judge（R13/P1-3/P1-4/P1-5）

run 目录新增两个**纯增量**文件（`runs/` 仍 gitignore，不改变 status/failure 语义）：

| 文件 | 内容 | 用途 |
|---|---|---|
| `manifest.json` | `algorithm:'sha256'`、`artifacts:[{path,bytes,sha256}]`（含 result.json 自身，不含 manifest）、`digest`（排序 `path\0sha256\n` 的 sha256）、runId/status/runnerVersion/commit/budget | 单次 run 的工件哈希清单；`spike/verify-provenance.mjs` 可重算并做篡改/缺文件负控 |
| `provider-requests.json` | 逐会话（base/候选/编辑器）usage + 每调用 tokens（宿主暴露时 `perCall`）、`totals`、`budget`、`consistent` | provider 请求级账本；`totals` 必须 == `result.budget`，不等则 `consistent:false`（不伪造） |

- `result.json` 增 `providerRequests` / `evidenceManifest` 引用；`node spike/verify-g1.mjs` 首行并列打印
  `manifest=sha256:…`（pre-R13 工件如实 `manifest=absent`）。
- `node spike/verify-provenance.mjs [--run <id|path>]`：0 模型，重算全部工件哈希 == manifest digest；
  在 **tmp 副本**上篡改 1 字节/删文件/删 manifest 必须 FAIL（真实 `runs/` 不被修改）。

**judge（默认 disabled）**：`plugin/src/judge.js`，`cfg.judge.enabled=true` 时才新增**一个**结构化 judge
子会话（`{verdicts:[{label,better,why,evidence}]}`），其 usage **计入 budget**（越线 → `budget-exceeded`，
`failure.stage='judge'`）。结构化失败（无宿主会话 API/超时/非 JSON/未知 label）→ `{verdicts:[],degraded:true}`
且**不阻塞**（status 仍 `done`）。disabled 时返回与历史 stub **逐字相同**的对象且 runner 根本不调用 →
默认路径零新增模型调用。

`compose`/`reflect` 只在 judge 有结构化 verdict 时把其作为 **advisory evidence** 追加：
`judge verdict [label]: better=… — "why"; base OBSERVATION "…" -> label OBSERVATION "…"`。
**不改选**：只接受已 probe 候选的 verdict，未 probe 的写 `ignored (candidate not probed, R9)`；
judge 偏好别的已 probe 候选也只记 `advisory only`（确定性选择器仍是权威）。judge 缺省时
decision/evidence/experience 逐字不变（三回放负控）。0 模型验收：`plugin/test/judge.test.js`、
`plugin/test/judge-consumption.test.js`。

## 运行状态语义（R5/R6，2026-10-22）

`rsi_improve` 的 `status` 只有三种，且失败必须显式：

| status | 何时 | 证据 |
|---|---|---|
| `done` | 全链路跑完；`candidates.length >= 1`；`base.ok` 由轨迹重算为真；reflect 正常（不一定产出经验：`outcome` 见下） | `result.json` + `candidates.json` + `harness-*.json` |
| `failed` | base 探测失败（无 `[OBSERVATION]` / ENOENT / 工具错误）、编辑器失败/超时、0 候选、reflect 抛错、其它阶段异常 | `result.json` 带 `error` + `failure:{stage,kind,detail}` |
| `budget-exceeded` | 预算硬停（会话前剩余额度 / 会话后记账 / 会话内 cap） | `error` 带 used/limits |

`status=done` 时 `outcome` 显式三值（R6/P1-1；两因不得混同，任何门禁不得把 no-signal 计成功）：

| outcome | 含义 | 证据 |
|---|---|---|
| `experience` | contrast 有 fixed/regressions 且有可用经验 → `runs/<runId>/experience.md` | `outcomeReason=null` |
| `no-signal` | 对比无 fixed/regressions（真·无信号）→ 不写 experience | `outcomeReason='no-evidence'` |
| `no-signal-filtered` | 经验文本命中 grader 软过滤 → 不写 experience | `outcomeReason='grader-keyword'` + `outcomeDetail.keywords/fields` |

面板/CLI 都打印 `outcome:` 行；`verify-g2` 判据 1 要求 done 且 **不是** no-signal 才算成功。

`partial`（R7，布尔字段，不是 status）：编辑器会话被**本插件自己的 tool guard** 拒绝（例如模型尝试
`list_agents`）但已产出可解析候选时，substrate 把这类 `sandbox-denial` 降级为 evidence（不判 fatal），
proposer 返回 partial success（无 `error`），runner 继续候选 probe → 最终 `status=done` + `partial=true` +
`partialReason='editor-sandbox-denial'`，并保留 `editor.toolErrors / sandboxDenials / fatalToolErrors`。
**边界不变**：真实工具失败（ENOENT / Error: / 非零退出）与超时仍是 fatal；base 探测的任何工具错误仍是
fatal；只有"无可恢复候选"才 `failed`。

`candidates.json.candidates` 与 `result.candidates` 同源（R7/P0-2）：run 未进入候选 probe（propose 失败/
partial 提前收口）时两边是**同一数组**；进入 probe 后 `result.candidates` 换成 RunRef（含 sessionId/usage），
`result.proposalCandidates` 保留与 `candidates.json` 一致的视图，`result.candidatesSource` 区分
`propose|probe`。

任务里的 Windows 反斜杠路径会在进入会话前转正斜杠（`plugin/src/paths.js`）；探针工具入口对
**legacy 的 `csv` 参数**（以及声明制里 `path: true` 的参数）做校验：控制字符（TAB/LF/CR…）→ 显式
`probe error`，反斜杠 → 规范化，文件不存在 → `existsSync` 快失败并给 `didYouMean`（不把 ENOENT
留给脚本子进程）。每次检查落 `runs/_sessions/<sid>/probe-path.json`。

`rsi_improve` 的 `accept-hint.json` 只在 `status=done` 写（failed run 无候选经验，写 hint 会误导）。
`result.json` 记录 `commit`/`commitShort`（`plugin/src/provenance.js` 直读 `.git/HEAD`，不 spawn 子进程）
与 `runnerVersion`，用于核对宿主实际加载的代码版本（**R13 当前 = 2.2**；≤2.1 = R13 前/中段模块，
须重启/重载。版本号按**数值或字符串**比较都单调：R13 在 P1-3 用 2.0 而非 1.10，避免 `"1.10" < "1.7"` 误判 stale）。

红线（loop/README.md「验收与真实性规则」）：**0 候选 / 超时 / ENOENT 一律不得 `status=done`**。
编辑器会话超时前已产出的正文不丢：候选能解析则落 `harness-*.json` + `candidates.json`（run 仍记 failed），
原始正文落 `editor-partial.txt`（`result.json.editor.partial_text_path`）。
候选为 0 时不再二次探测 base（省掉一次白烧的模型会话）。

`candidates.json.dropped` 与 `result.json.dropped` 同源（single source of truth，R5）。
`rsi_ab` 的 A/B 报告（`runs/<abId>/report.md`）首部记录两臂树来源（`armsMeta`：`fixture:` vs `library:#id`），
并显式警示"固定夹具基线 ≠ 改进效果"。

**`mode='deterministic'` 不是"0 真实模型调用"**（R7 更正）：该模式只换 base 树（G1 固定夹具）与
taskId，探测会话仍用当前真实模型（A3 实测 `usage={modelCalls:2,tokens:13469}`）。真正的 0 模型路径是
G1 的 mock provider（`spike/make-g1-fixture.mjs` 的桩 substrate）。要零成本跑环请用 G1 夹具，不要用
`rsi_improve{deterministic}`。

verifier 首行会区分 `(clean worktree)` / `(dirty worktree: known-untracked .archify/)` /
`(dirty worktree)`：`.archify/` 是已知的用户未跟踪目录，**不伪装 clean**，也不与未提交代码混同。

非法配置值会让 `apply` 抛出带字段名的错误（如 `config.k: integer in [1,2] required`），fail-closed。
写域被限制在工作区内：`libraryRoot`/`runsDir` 拒绝绝对路径与 `..`。

## 安全面（D8）

- **白名单**：候选树只允许 8 组件路径（`surface.js` 校验）。
- **评分词过滤**：候选/库内容含 `grader`/`rubric`/`评分`/`判分`… 一律拒收（红线 6）。
- **大小上限**：C1–C4 单文件与 15k 合计、单文件 20k、整树 60k。
- **快照 + 回滚**：`rsi_accept` 采纳前把库复制到 `<libraryRoot>/.snapshots/<ts>-<label>/`；
  写库失败自动 `restore()`（restore 前校验快照 id 与目录存在）。
- **预算**：`budget.modelCalls/tokens/wallMs` 硬上限，超限抛 `BudgetExceededError` 并保留已用/上限证据。

## 回滚 / 卸载

```text
# 工具层回滚：rsi_accept 失败已自动回滚；事后可手动恢复快照
#   <workspace>/<libraryRoot>/.snapshots/<ts>-<label>/（manifest.json 记录 id）
# 插件卸载：
plugin_manager action=remove_bundle target=@local/dsh-harness-rsi
# 或 dsh plugin --profile <profile> remove @local/dsh-harness-rsi
# 装坏了：删 profile package.json 里的 dependency + bundle 行，重启 Desktop
```

## 测试

```powershell
node --check index.js
node --check src/config.js ; node --check src/budget.js ; node --check src/guard.js
node --test "test/*.test.js"    # 全部纯单测，0 模型调用，临时目录用 os.tmpdir()
```

注意：Node 24 的 `node --test <dir>` 会把目录当 glob 条目报 `MODULE_NOT_FOUND`；裸 `node --test`
又会把 `test/support/mock-llm-server.js` 当测试文件拉起（它会起 HTTP 服务，挂住进程）。
请统一用 `npm test`（即 `node --test "test/*.test.js"`）。

## 发布范围

仓库布局与本插件的关系：

```text
plugin/            ← 插件本体（bundle 入口、src/、cordis.patch.yml、locale/、test/）
tasks-real/rt01/   ← 单测夹具：真实维护任务的声明 + 故意留缺陷的 base 树
                     （base-selection / task-spec / index-base-source 三个用例读它，
                      所以它必须与 plugin/ 同级）
```

发布内容刻意**不包含**开发过程材料，理由如下：

- `runs/`：改进环的真实运行产物，含真实工作区路径与会话轨迹，属个人数据；插件运行时会自建。
- `.dsh/harness-library/`：本机经验库（采纳后的 harness 组件 + 快照），同理。
- `docs/`、`spike/`、`report/`、`loop/`、`tasks/`：设计文档、验收脚本与合成夹具，写于开发过程，
  含开发现场的绝对路径与内部评审记录；本 README 已覆盖它们面向使用者的结论。

