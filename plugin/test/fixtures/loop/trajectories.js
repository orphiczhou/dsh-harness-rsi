// plugin/test/fixtures/loop/trajectories.js — 固定轨迹 fixture（确定性格式）。
//
// 故意让 base 出 "Total: 105.25"（正数 only 错误），invariant 出 "Total: 85.15"（正确），
// domain 维持 bug 也出 "Total: 105.25"。
// 也带 ERROR 行以便 fixed/regressions 断言。

/** base trajectory：缺负数处理 → Total: 105.25 */
export const BASE_TRAJECTORY = [
  '[META] session=base',
  '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"node scripts/summarize.js ledger.csv"}',
  '[OBSERVATION] Total: 105.25',
  '[META] turn=end',
].join('\n')

/** invariant trajectory：修了脚本 → Total: 85.15 */
export const INVARIANT_TRAJECTORY = [
  '[META] session=invariant',
  '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"node scripts/summarize.js ledger.csv"}',
  '[OBSERVATION] Total: 85.15',
  '[META] turn=end',
].join('\n')

/** domain trajectory：脚本未修，skill 文档存在但行为不变 → Total: 105.25 */
export const DOMAIN_TRAJECTORY = [
  '[META] session=domain',
  '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"node scripts/summarize.js ledger.csv"}',
  '[OBSERVATION] Total: 105.25',
  '[META] turn=end',
].join('\n')

/** 出错轨迹：base 在某步报错，候选修复 */
export const ERROR_BASE_TRAJECTORY = [
  '[META] session=base',
  '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"node scripts/summarize.js ledger.csv"}',
  '[ERROR] ENOENT: ledger.csv not found',
  '[META] turn=end',
].join('\n')

/** 候选修复：同步骤改用绝对路径 */
export const FIXED_CANDIDATE_TRAJECTORY = [
  '[META] session=invariant',
  '[ACTION] tool=pwsh step=1 name=pwsh input={"command":"node scripts/summarize.js /tmp/ledger.csv"}',
  '[OBSERVATION] Total: 85.15',
  '[META] turn=end',
].join('\n')