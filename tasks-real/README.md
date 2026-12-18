# tasks-real — 真实任务集（docs/33 条件 3）

与 `tasks/` 的区别：`tasks/t01..t20` 是 G4 的可复现夹具（3–5 行合成 CSV + 注入缺陷），
只用于 A/B 执行器可行性；**不是**真实工作。本目录放"任务来自真实工作、写完做完标准"的任务。

| 任务 | 来源 | 做完标准 | 匹配 base 树 | 独立验收 |
|---|---|---|---|---|
| `rt01/` | 本仓库维护工作：统计 `runs/` 中 `status=budget-exceeded` 的真实 run | 输出 `Count: <n> runIds=...`，与 `expected.txt` 逐字一致 | `rt01/base-tree/`（有缺陷但可运行；real 由 `taskRef:"rt01"` / `baseHarnessRef` / `baseHarnessDir` 选中） | `node spike/verify-real-task.mjs`（含 base 树 + 0 模型 dry-run） |

状态（2026-10-22，R10）：
- 任务 + 独立 expected（含 `source.json#measurementWindow` 显式统计窗口）+ 匹配 base 树 + 声明制探针面已落盘；
- 0 模型 dry-run **PASS 11/11**（`node spike/dry-run-real-task.mjs`：materialize → 探针参数 →
  输出契约 → 缺陷修复模拟 == expected → expected 禁读 → 0 会话），`verify-real-task` **PASS 7/7**；
- **尚未**在真实任务上跑过 `rsi_improve`。待 A（宿主加载 R10 代码后）用
  `rsi_improve {task: <rt01 prompt 原文>, mode:"real", k:1, taskRef:"rt01"}` 跑**唯一一次**，
  把 runId 记到 `docs/33` 条件 3 与 `HANDOFF.md` §6；
- 详见 `rt01/README.md`（base 树内容/缺陷/如何被选中/验收命令）。
