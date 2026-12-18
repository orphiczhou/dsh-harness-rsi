// plugin/src/demo-fixtures.js — G1 确定性场景的固定装置（docs/40-g1-scenario.md §1/§2）。
// 这些内容**不是模型产出**，是 POC 的回归夹具：base harness 自带一个"只加正数"的缺陷，
// 候选由 demo-editor 确定性生成。G1 的对比证据必须在这些固定装置上可复现。
import { promises as fsp } from 'node:fs'
import path from 'node:path'

export const DEMO_TASK_ID = 'ledger-1'

export const DEMO_TASK_PROMPT =
  'Sum every signed amount in ledger.csv. Print exactly one line: Total: <value with two decimals>'

export const DEMO_CSV = ['amount', '100.25', '-20.10', '5.00'].join('\n') + '\n'

// 注意：这一行必须是 docs/40-g1-scenario.md §2 的原文（demo-editor 按它做确定性替换）。
export const DEMO_BASE_SCRIPT = [
  "const fs = require('node:fs')",
  "const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split(/\\r?\\n/).slice(1)",
  'let total = 0',
  'for (const r of rows) { const n = Number(r.trim()); if (n > 0) total += n }',
  'console.log(`Total: ${total.toFixed(2)}`)',
  '',
].join('\n')

export const DEMO_BASE_TREE = Object.freeze({
  'systemprompt.md':
    '你是记账执行器。必须通过运行工作区脚本得到答案；不要自己心算金额。[[HARNESS=base]]\n',
  'guardrails.md': '',
  'LongTermMEMORY.md': '',
  'tool_descriptions/tool_guidance.md': '核对金额时运行 scripts/summarize.js，不要心算。\n',
  'scripts/summarize.js': DEMO_BASE_SCRIPT,
})

export function demoBaseTree() {
  return { ...DEMO_BASE_TREE }
}

export function demoTask() {
  return { id: DEMO_TASK_ID, prompt: DEMO_TASK_PROMPT, csvPath: demoTaskCsvRel() }
}

export function demoTaskCsvRel() {
  return path.join('runs', 'demo', DEMO_TASK_ID, 'ledger.csv')
}

/** 确保 G1 任务文件存在（幂等；只在 workspace 的 runs/ 下写）。 */
export async function ensureDemoTask(cwd = process.cwd()) {
  const dir = path.resolve(cwd, 'runs', 'demo', DEMO_TASK_ID)
  await fsp.mkdir(dir, { recursive: true })
  const csvPath = path.join(dir, 'ledger.csv')
  try {
    await fsp.access(csvPath)
  } catch {
    await fsp.writeFile(csvPath, DEMO_CSV, 'utf8')
  }
  return { dir, csvPath }
}

/** G1 的期望值（用于断言/报告）：正确 85.15，base 缺陷版 105.25。 */
export const DEMO_EXPECT = Object.freeze({ correct: 'Total: 85.15', baseBug: 'Total: 105.25' })
