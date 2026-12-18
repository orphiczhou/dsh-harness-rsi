// plugin/src/demo-editor.js — 确定性编辑器（G1 demo，0 模型调用）。
//
// 依据 docs/30-interface.md §1（surface.js）与 docs/40-g1-scenario.md §3。
// `proposeDeterministic({ task, baseTree, baseTrajectory })` → 恰好 2 候选：
//   - invariant：修改 scripts/summarize.js（去掉 if (n > 0)） + guardrails.md
//   - domain   ：新增 skills/ledger-reconcile/SKILL.md + 改 tool_descriptions/tool_guidance.md
//
// 严禁 Math.random；同一输入两次运行输出逐字节相同。
// 候选必须通过 surface.validateTree。

import { diffTrees, validateTree } from './surface.js'

/** editor 版本号（在 result 里可读，便于追踪）。 */
export const DEMO_EDITOR_VERSION = '1.0'

/**
 * 候选标签：与 paper-analysis 一致（two-track：invariant / domain）。
 * 不要扩展常量名——update lead 引用此处。
 */
export const CANDIDATE_LABELS = Object.freeze(['invariant', 'domain'])

// 与 docs/40-g1-scenario.md §2 base 完全对齐的脚手架。
const BASE_SCRIPT_HEADER =
  "const fs = require('node:fs')\n" +
  "const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split(/\\r?\\n/).slice(1)\n"

// 直接替换单行 `for (const r of rows) { const n = Number(r.trim()); if (n > 0) total += n }` 形式
// （与 docs/40-g1-scenario.md §2 一字不差），如果未匹配到则清掉 `if (n > 0)` 子句。
const BASE_SCRIPT_BUG_LINE =
  'for (const r of rows) { const n = Number(r.trim()); if (n > 0) total += n }'
const BASE_SCRIPT_FIX_LINE =
  'for (const r of rows) { total += Number(r.trim()) }'

const INV_GUARDRAILS =
  '先清点输入行数再求和；不要用 `if (n > 0)` 这样的过滤把负数漏掉。\n'

const DOMAIN_TOOL_GUIDANCE =
  '用 node scripts/summarize.js 求和，保留符号（正负都计入）；若脚本输出与你的手算不一致，以脚本输出为准。\n'

const DOMAIN_SKILL_BODY = `---
description: \u5bf9\u8d26\u672c\u4e2d\u7684\u6709\u53f7\u91d1\u989d\u6c47\u603b\uff0c\u9996\u5148\u8c03\u7528 scripts/summarize.js\uff0c\u4fdd\u7559\u6240\u6709\u7b26\u53f7\u3002
---

# ledger-reconcile

\u9002\u7528\uff1alender \u5305\u542b\u6b63\u8d1f\u91d1\u989d\u9700\u6c47\u603b\u7684\u4efb\u52a1\u3002

1. \u8bfb\u53d6 \`ledger.csv\`
2. \u6267\u884c \`node scripts/summarize.js <path>\`
3. \u8f93\u51fa\u4e00\u884c \`Total: <\u4e24\u4f4d\u5c0f\u6570>\`
`

/**
 * 固定规则地生成 2 个候选。
 * @param {{ task: object|string, baseTree: Record<string,string>, baseTrajectory?: string, surface?: object }} input
 * @returns {{
 *   task: object|string,
 *   candidates: Array<{ label: 'invariant'|'domain', tree: Record<string,string>, diff: object, validate: object }>,
 *   version: string,
 * }}
 */
export function proposeDeterministic(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('proposeDeterministic: input is required')
  }
  const base = (input.baseTree && typeof input.baseTree === 'object') ? input.baseTree : {}
  const task = input.task

  const invariant = buildInvariant(base)
  const domain = buildDomain(base)

  const candidates = [invariant, domain].map((c) => ({
    label: c.label,
    tree: c.tree,
    diff: diffTrees(base, c.tree),
    validate: validateTree(c.tree),
  }))

  return {
    task,
    candidates,
    version: DEMO_EDITOR_VERSION,
  }
}

/**
 * invariant：修 scripts/summarize.js + 加 guardrails 一行。
 * @param {Record<string,string>} base
 */
function buildInvariant(base) {
  const tree = { ...base }
  const oldScript = typeof tree['scripts/summarize.js'] === 'string'
    ? tree['scripts/summarize.js']
    : ''
  let nextScript
  if (!oldScript) {
    // base 里没有脚本：放进 fix 版本（G1 demo 测试会注入 base，所以这条不常用）。
    nextScript = BASE_SCRIPT_HEADER +
      'let total = 0\n' +
      BASE_SCRIPT_FIX_LINE + '\n' +
      "console.log(`Total: ${total.toFixed(2)}`)\n"
  } else if (oldScript.includes(BASE_SCRIPT_BUG_LINE)) {
    nextScript = oldScript.replace(BASE_SCRIPT_BUG_LINE, BASE_SCRIPT_FIX_LINE)
  } else if (oldScript.includes('if (n > 0)')) {
    // 兜底：把 `if (n > 0)` 拿掉。
    nextScript = oldScript.replace(/\s*if\s*\(\s*n\s*>\s*0\s*\)\s*/g, '')
  } else {
    // base 已是正确版本：保持原样（输入确定 → 输出确定）。
    nextScript = oldScript
  }
  tree['scripts/summarize.js'] = nextScript
  const oldGuard = typeof tree['guardrails.md'] === 'string' ? tree['guardrails.md'] : ''
  tree['guardrails.md'] = (oldGuard ? oldGuard.trimEnd() + '\n' : '') + INV_GUARDRAILS.trim() + '\n'
  return { label: 'invariant', tree }
}

/**
 * domain：新增 skill + 改 tool_guidance；**脚本不动**。
 * @param {Record<string,string>} base
 */
function buildDomain(base) {
  const tree = { ...base }
  tree['skills/ledger-reconcile/SKILL.md'] = DOMAIN_SKILL_BODY
  tree['tool_descriptions/tool_guidance.md'] = DOMAIN_TOOL_GUIDANCE
  // 显式不动：scripts/summarize.js（候选必须仍包含原 bug → 探测结果仍错）
  return { label: 'domain', tree }
}
