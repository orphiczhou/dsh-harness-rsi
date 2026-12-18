# rt01 — 真实维护任务：统计 `runs/` 中预算硬停的 run（docs/33 条件 3）

> 任务来自本仓库的真实维护工作：审计 A2「预算硬停」是否真有触发记录。数据是
> `runs/rsi-*/result.json`（真实运行证据），**不是** `tasks/` 的 3–5 行合成 CSV。

## 1 任务与做完标准

- `prompt.txt`：任务原文（真跑时**逐字**传给 `rsi_improve.task`；不要改写、不要把 expected 读进任务）。
- `expected.txt`（**既有期望值，不得改**）：
  `Count: 2 runIds=rsi-20261020060710-1,rsi-20261020060909-1`
- 做完标准：输出一行 `Count: <n> runIds=<id1>,<id2>`，与 `expected.txt` 逐字一致。

## 2 独立 expected 的统计窗口（防"自己坏掉"）

`runs/` 只增不改；如果不钉窗口，将来出现新的 `budget-exceeded` run，`expected.txt` 就会与独立
重算不一致而被误判为"任务坏"。`source.json#measurementWindow` 显式钉住：

```json
{ "field": "startedAt", "until": "2026-10-22T00:00:00.000Z" }
```

即只统计 `startedAt <= until` 的 `rsi-*` run；窗口外的新 run 永不计入。`expected.txt` 本身
**不含窗口字段、不改值**；窗口只写在 `source.json`，并由 base 脚本与验收脚本各自实现同一过滤。

## 3 匹配的 base harness 树（放在哪 / 如何被 real 模式选中）

`base-tree/` 是 rt01 的 base harness（**有缺陷但可运行**，改进环从这里出发）：

| 文件 | 作用 |
|---|---|
| `base-tree/systemprompt.md` | base 人格：只调用探针脚本、原样报告一行（C1） |
| `base-tree/guardrails.md` | 只读、禁读 `expected.txt`、不重跑模型（C2） |
| `base-tree/tool_descriptions/tool_guidance.md` | `rsi_demo_run` 的用法（C4） |
| `base-tree/scripts/count_budget_exceeded.js` | 读 `runs/rsi-*/result.json`、按窗口过滤、`status==='budget-exceeded'`、输出 `Count: <n> runIds=...` |

**缺陷（真实、可运行）**：脚本把 `status` 写成 `budget_exceeded`（下划线），而 `result.json` 用
kebab-case `budget-exceeded` → base 输出 `Count: 0 runIds=`（格式合法但答案错）。
`source.json#baseTree.defect` 显式记录了这处"一处替代"（`budget_exceeded` → `budget-exceeded`），
`spike/dry-run-real-task.mjs` 用它做 0 模型修复模拟。

**real 模式如何选中它**（R10 产品决策 A1 = 可选参数，默认行为不变）：

| 调用方式 | base 树来源 |
|---|---|
| `rsi_improve {task, mode:"real", k:1, taskRef:"rt01"}`（推荐） | `tasks-real/rt01/source.json#baseTree.dir` → `base-tree/` |
| `baseHarnessRef:"rt01"` | `tasks-real/rt01/base-tree/` |
| `baseHarnessDir:"tasks-real/rt01/base-tree"` | 该目录 |
| 都不传 | **旧行为不变**：经验库最新条目（ledger-1 CSV 求和），与 rt01 不匹配；对 `tasks-real/` 任务会 **fail-fast** 拒绝而不是空跑 |

## 4 探针面（声明制，R10）

`source.json#probe` 声明了探针工具面，避免把 CSV 对账的 `csv`/`Total:` 协议套到本任务上：

- `args: {}` → 探针**不需要参数**（可选 `script`）；
- `sandboxReads: ["runs"]` → 沙箱只允许读 `runs/`（+ 落盘的 harness 目录），**读不到** `tasks-real/rt01/expected.txt`；
- `outputContract`：一行、匹配 `^Count: \d+ runIds=[A-Za-z0-9._-]*(?:,[A-Za-z0-9._-]+)*$`；
- 探测协议由声明生成（`Count: <n> runIds=...`），不再要求 `Total: <两位小数>`。

## 5 验收（0 模型，可随时重跑）

```powershell
node spike/dry-run-real-task.mjs           # DRY-RUN PASS (11/11)：materialize/参数/契约/缺陷修复==expected/禁读/0 会话
node spike/dry-run-declared-layout.mjs     # LAYOUT PASS (8/8)：运行布局等价（harness 在 runs/ 子孙；旧顺序 DENIED）
node spike/verify-real-task.mjs            # REAL-TASK PASS (8/8)：含 base 树 + dry-run + 运行布局；末行三态真跑
```

## 6 状态（如实）

- **装置已就绪**：匹配 base 树 + 声明制探针 + 0 模型 dry-run（base 输出 `Count: 0 runIds=`；
  修复模拟 `Count: 2 runIds=...` == `expected.txt`）+ 运行布局等价回归（R11/P0）。
- **真跑已发生一次但失败**：A7 唯一一次真模 `runs/rsi-20261022144129-1` `status=failed`
  （`stage=base-probe`、`ERR_ACCESS_DENIED`）——根因是运行期 `harnessDir`（`runs/_sessions/<sid>/harness`）
  是声明读根 `runs/` 的**子孙**却被排在 `--allow-fs-read` 列表前面，Node 24 丢失父授权。
  **R11 已修**（去重/去嵌套/父先子后，声明外路径仍不可读；`RUNNER_VERSION=1.7`）。失败 run 原样保留。
- **待 A8**：用**新 run**（不是对同一条件重试）复验：`rsi_improve {mode:"real", k:1, taskRef:"rt01"}`；
  期望 `base.ok=true` + base 观测 `Count: 0 runIds=` + 候选 `Count: 2 runIds=...`。**再失败即停**（无第三次）。
- `done + outcome=no-signal` 也如实记录、**不重跑**（行为观测，不是失败）。
