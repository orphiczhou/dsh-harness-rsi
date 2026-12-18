// rt01 base harness：统计 runs/ 中预算硬停（budget-exceeded）的 run。
//
// 统计窗口与 tasks-real/rt01/source.json#measurementWindow 一致（startedAt <= WINDOW_UNTIL），
// 因此后续新增的 run 不会改变本任务的历史答案。
const fs = require('node:fs')
const path = require('node:path')

const WINDOW_UNTIL = '2026-10-22T00:00:00.000Z'
const RUNS_DIR = path.join(process.cwd(), 'runs')

const ids = []
for (const name of fs.readdirSync(RUNS_DIR)) {
  if (!name.startsWith('rsi-')) continue
  let rec
  try {
    rec = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, name, 'result.json'), 'utf8'))
  } catch {
    continue
  }
  if (typeof rec.startedAt !== 'string' || rec.startedAt > WINDOW_UNTIL) continue
  if (rec.status === 'budget_exceeded') ids.push(name)
}

ids.sort()
console.log(`Count: ${ids.length} runIds=${ids.join(',')}`)
