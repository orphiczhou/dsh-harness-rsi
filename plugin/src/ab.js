// plugin/src/ab.js — G4 A/B 执行器：同一批真实任务，base harness vs 采纳后 harness。
// 依据 docs/30-interface.md §4/§5 与 docs/40-g1-scenario.md 的 probe 机制：
//   - 一臂一会话（base / adopted），任务逐条执行；每会话模型调用由 substrate 硬上限约束
//   - 指标：完成率（输出匹配 expected）、重做率（会话内超过 2 次模型调用视为重做）、耗时、成本、回归
//   - 0 真实模型调用（mock provider）或真模型均可；报告落 runs/<abId>/{results.json,report.md}
import { promises as fsp } from 'node:fs'
import path from 'node:path'

const TOTAL_RE = /Total:\s*(-?\d+(?:\.\d+)?)/
const TOTAL_RE_G = /Total:\s*(-?\d+(?:\.\d+)?)/g

export const AB_VERSION = '1.0'

function nowId(prefix) {
  const ts = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 14)
  return `${prefix}-${ts}`
}

async function readExpected(absPath) {
  const t = await fsp.readFile(absPath, 'utf8')
  const m = t.match(TOTAL_RE)
  return m ? `Total: ${Number(m[1]).toFixed(2)}` : t.trim()
}

/** 读任务目录：每个子目录 = 一个任务（ledger.csv + expected.txt，可覆盖 prompt.txt）。 */
export async function loadTasks(tasksDir) {
  const base = path.resolve(tasksDir)
  const entries = await fsp.readdir(base, { withFileTypes: true })
  const tasks = []
  for (const d of entries.filter((x) => x.isDirectory())) {
    const dir = path.join(base, d.name)
    const csv = path.join(dir, 'ledger.csv')
    const exp = path.join(dir, 'expected.txt')
    const promptFile = path.join(dir, 'prompt.txt')
    try { await fsp.access(csv); await fsp.access(exp) } catch { continue }
    let prompt
    try {
      prompt = (await fsp.readFile(promptFile, 'utf8')).trim()
    } catch {
      prompt = `读取 ${csv}，汇总所有带符号金额（负数计入），最后只输出一行 Total: <两位小数>。探测时必须调用 rsi_demo_run，csv=${csv.replace(/\\/g, '/')}`
    }
    tasks.push({ id: d.name, csv: csv.replace(/\\/g, '/'), expected: await readExpected(exp), prompt })
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id))
  return tasks
}

/**
 * @param {{
 *   ctx: object, substrate: {materialize,execute,release},
 *   arms: Array<{name:string, tree:object}>,
 *   tasks: Array<{id,csv,expected,prompt}>,
 *   cfg?: object, runsRoot?: string, timeoutMs?: number,
 * }} input
 */
export async function runAB(input) {
  const { ctx, substrate, arms, tasks } = input
  if (!ctx || !substrate) throw new Error('runAB: ctx/substrate required')
  if (!Array.isArray(arms) || arms.length < 2) throw new Error('runAB: need >=2 arms')
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('runAB: no tasks')
  const runsRoot = path.resolve(input.runsRoot || 'runs')
  const timeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : 90000
  const abId = input.abId || nowId('ab')
  const abDir = path.join(runsRoot, abId)
  await fsp.mkdir(abDir, { recursive: true })

  const rows = []
  for (const arm of arms) {
    for (const task of tasks) {
      const t0 = Date.now()
      const row = { arm: arm.name, task: task.id, ok: false, expected: task.expected, observed: '', error: '', modelCalls: 0, tokens: 0, elapsedMs: 0 }
      let materialized = null
      try {
        materialized = await substrate.materialize(ctx, { tree: arm.tree, label: `${abId}-${arm.name}` })
        const out = await substrate.execute(ctx, materialized, { task: task.prompt, timeoutMs, label: arm.name })
        row.modelCalls = out.usage?.modelCalls || 0
        row.tokens = out.usage?.tokens || 0
        row.error = out.error || ''
        const text = `${out.trajectory || ''}\n${out.assistantText || ''}`
        const totals = [...text.matchAll(TOTAL_RE_G)].map((m) => `Total: ${Number(m[1]).toFixed(2)}`)
        row.observed = totals.length ? totals[totals.length - 1] : ''
        row.ok = row.observed === task.expected
      } catch (e) {
        row.error = e && e.message ? e.message : String(e)
      } finally {
        try { if (materialized) await substrate.release(ctx, materialized) } catch { /* noop */ }
      }
      row.elapsedMs = Date.now() - t0
      rows.push(row)
      void t0
    }
  }

  // 指标
  const armStats = {}
  for (const arm of arms) {
    const rs = rows.filter((r) => r.arm === arm.name)
    const pass = rs.filter((r) => r.ok).length
    armStats[arm.name] = {
      tasks: rs.length,
      passed: pass,
      completionRate: rs.length ? Number((pass / rs.length).toFixed(4)) : 0,
      redoTasks: rs.filter((r) => r.modelCalls > 2).length,
      modelCalls: rs.reduce((s, r) => s + r.modelCalls, 0),
      tokens: rs.reduce((s, r) => s + r.tokens, 0),
      failures: rs.filter((r) => !r.ok).length,
      elapsedMs: rs.reduce((s, r) => s + r.elapsedMs, 0),
      avgElapsedMs: rs.length ? Math.round(rs.reduce((s, r) => s + r.elapsedMs, 0) / rs.length) : 0,
    }
  }
  const baseName = arms[0].name
  const adoptedName = arms[arms.length - 1].name
  const regressions = tasks.filter((t) => {
    const b = rows.find((r) => r.arm === baseName && r.task === t.id)
    const a = rows.find((r) => r.arm === adoptedName && r.task === t.id)
    return Boolean(b && b.ok && a && !a.ok)
  }).map((t) => t.id)

  const result = {
    abId,
    version: AB_VERSION,
    startedAt: new Date().toISOString(),
    taskCount: tasks.length,
    arms: arms.map((a) => a.name),
    // R5/P1-4：两臂树来源显式记录（fixture vs library@id）。缺省不得把固定夹具基线当"改进前"。
    armsMeta: arms.map((a) => ({
      name: a.name,
      source: typeof a.source === 'string' && a.source.trim() ? a.source : 'unspecified',
    })),
    fixtureBaseline: arms.some((a) => typeof a.source === 'string' && /^fixture:/.test(a.source)),
    metrics: armStats,
    regressions,
    delta: {
      completionRate: Number(((armStats[adoptedName].completionRate || 0) - (armStats[baseName].completionRate || 0)).toFixed(4)),
      modelCalls: (armStats[adoptedName].modelCalls || 0) - (armStats[baseName].modelCalls || 0),
      avgElapsedMs: (armStats[adoptedName].avgElapsedMs || 0) - (armStats[baseName].avgElapsedMs || 0),
    },
    rows,
  }
  await fsp.writeFile(path.join(abDir, 'results.json'), JSON.stringify(result, null, 2), 'utf8')
  await fsp.writeFile(path.join(abDir, 'report.md'), renderReport(result), 'utf8')
  return { ...result, dir: abDir }
}

export function renderReport(r) {
  const lines = [
    `# G4 A/B Report — ${r.abId}`,
    '',
    `- tasks: ${r.taskCount}`,
    `- arms: ${r.arms.join(' vs ')}`,
    `- startedAt: ${r.startedAt}`,
    '',
    '## Arm provenance',
    '',
  ]
  // R5/P1-4：报告首部必须写清两臂树来源；fixture 基线不是"改进前"的实测。
  const armsMeta = Array.isArray(r.armsMeta) ? r.armsMeta : []
  if (armsMeta.length > 0) {
    for (const m of armsMeta) lines.push(`- ${m.name} ← ${m.source}`)
  } else {
    lines.push('- (pre-fix artifact: armsMeta absent — regenerate with R5+ code to record provenance)')
  }
  if (r.fixtureBaseline || armsMeta.some((m) => /^fixture:/.test(String(m.source || '')))) {
    lines.push('')
    lines.push('> ⚠️ 夹具基线：base 臂是构造出来的固定夹具（含注入缺陷），完成率差异由构造决定，')
    lines.push('> **不是**"改进效果"证据（见 loop/README.md「验收与真实性规则」）。')
  }
  lines.push('')
  lines.push('## Metrics')
  lines.push('')
  lines.push('| arm | passed/tasks | completionRate | redoTasks | modelCalls | tokens | avgElapsedMs |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const name of r.arms) {
    const s = r.metrics[name]
    lines.push(`| ${name} | ${s.passed}/${s.tasks} | ${s.completionRate} | ${s.redoTasks} | ${s.modelCalls} | ${s.tokens} | ${s.avgElapsedMs} |`)
  }
  lines.push('')
  lines.push(`- Δ completionRate: ${r.delta.completionRate}`)
  lines.push(`- Δ modelCalls: ${r.delta.modelCalls}`)
  lines.push(`- Δ avgElapsedMs: ${r.delta.avgElapsedMs}`)
  lines.push(`- regressions: ${r.regressions.length ? r.regressions.join(', ') : '(none)'}`)
  lines.push('')
  lines.push('## Per-task')
  lines.push('')
  lines.push('| task | arm | ok | expected | observed | calls | elapsedMs |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const row of r.rows) {
    lines.push(`| ${row.task} | ${row.arm} | ${row.ok ? '✅' : '❌'} | ${row.expected} | ${row.observed || '-'} | ${row.modelCalls} | ${row.elapsedMs} |`)
  }
  lines.push('')
  return lines.join('\n')
}
