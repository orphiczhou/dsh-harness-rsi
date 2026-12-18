// plugin/test/support/mock-llm-server.js — OpenAI 兼容的确定性 mock LLM provider。
//
// 用途：G1 确定性闭环 + spike e2e 的 0 真实模型调用验证。
//   - `POST /v1/chat/completions`（pi-ai openai-completions 协议，SSE 流式返回）。
//   - 按 docs/40-g1-scenario.md §4 的 4 条规则做确定性路由。
//   - 记录每个请求到 jsonl（provider/model/system 摘要 + 判定 + 是否真实 provider）。
//
// 运行：node plugin/test/support/mock-llm-server.js --port 23190 --log spike/tmp/mock-requests.jsonl
// 也导出 decide / sseChunksFor 供单测。

import { createServer } from 'node:http'
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MOCK_UNHANDLED = 'MOCK_UNHANDLED'

/** 从 messages 里取最后一条。 */
function lastMessage(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  return msgs[msgs.length - 1]
}

/** 提取所有 system 消息文本（规则 2 用）。 */
function systemText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  return msgs
    .filter((m) => m?.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('') : '')))
    .join('\n')
}

/** 提取一条消息的文本（规则 3 用）。 */
function messageText(m) {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) return m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('')
  return ''
}

/** 请求 tools 里是否含某个名字。 */
function toolsContain(body, name) {
  const tools = Array.isArray(body?.tools) ? body.tools : []
  return tools.some((t) => t?.function?.name === name || t?.name === name)
}

/**
 * 确定性路由（docs/40 §4，按顺序匹配）。
 * @returns {{ kind: 'tool'|'text', name?: string, args?: object, text?: string }}
 */
export function decide(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const last = lastMessage(body)

  // 规则 1：tools 含 rsi_improve 且最后一条是 user
  if (toolsContain(body, 'rsi_improve') && last?.role === 'user') {
    return { kind: 'tool', name: 'rsi_improve', args: { task: 'ledger-1', mode: 'deterministic' } }
  }

  // 规则 2：system 文本含 [[HARNESS=（插件创建的探测会话）→ pwsh 工具调用
  const sys = systemText(body)
  if (sys.includes('[[HARNESS=')) {
    const runMatch = /\[\[RUN=([^\]]+)\]\]/.exec(sys)
    const runDir = runMatch ? runMatch[1] : 'runs/demo'
    return { kind: 'tool', name: 'pwsh', args: { command: `node ${runDir}/harness/scripts/summarize.js ${runDir}/../ledger.csv` } }
  }

  // 规则 3：上一条是 tool 结果 → 回显 Total: <值>
  if (last?.role === 'tool') {
    const text = messageText(last)
    const m = /Total:\s*[0-9]+\.[0-9]{2}/i.exec(text)
    return { kind: 'text', text: m ? m[0] : 'Total: 0.00' }
  }

  // 规则 4：其它 → MOCK_UNHANDLED（G1 断言该计数为 0）
  return { kind: 'text', text: MOCK_UNHANDLED }
}

/** 把判定渲染成 SSE chunk 序列（pi-ai openai-completions 期望的形状）。 */
export function sseChunksFor(decision, model) {
  const base = {
    id: `chatcmpl-mock-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
  }
  if (decision.kind === 'tool') {
    const argsJson = JSON.stringify(decision.args ?? {})
    return [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_mock', type: 'function', function: { name: decision.name, arguments: '' } }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argsJson } }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
    ]
  }
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { content: decision.text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
  ]
}

/** 判定一个 model 名是否属于真实 provider（非 mock）。用于 e2e 断言真实调用=0。 */
export function isRealProviderModel(model) {
  const m = String(model || '').toLowerCase()
  if (!m) return false
  if (m.startsWith('mock') || m.includes('mock')) return false
  return /deepseek|anthropic|openai|moonshot|zai|minimax|glm|qwen|kimi|doubao|ernie|gemini/.test(m)
}

export function makeServer({ log } = {}) {
  let counter = 0
  return createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(405, { 'content-type': 'text/plain' }); res.end('method not allowed'); return }
    let body = ''
    req.on('data', (c) => { body += c.toString('utf8') })
    req.on('end', () => {
      let parsed = {}
      try { parsed = JSON.parse(body || '{}') } catch { /* keep {} */ }
      const decision = decide(parsed)
      const model = parsed.model ?? 'unknown'
      const rec = {
        ts: new Date().toISOString(),
        counter: ++counter,
        model,
        lastRole: lastMessage(parsed)?.role ?? null,
        systemSummary: systemText(parsed).slice(0, 200),
        decision: decision.kind,
        toolName: decision.kind === 'tool' ? decision.name : null,
        realProvider: isRealProviderModel(model),
      }
      if (log) {
        try {
          mkdirSync(path.dirname(log), { recursive: true })
          appendFileSync(log, JSON.stringify(rec) + '\n', 'utf8')
        } catch { /* best effort */ }
      }
      const chunks = sseChunksFor(decision, model)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
}

/** CLI 入口。 */
function main() {
  const argv = process.argv.slice(2)
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') args.port = Number(argv[++i])
    else if (argv[i] === '--log') args.log = argv[++i]
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true
  }
  if (args.help) {
    console.log('usage: node mock-llm-server.js [--port 23190] [--log <jsonl path>]')
    return
  }
  const port = args.port || 23190
  const server = makeServer({ log: args.log })
  server.listen(port, '127.0.0.1', () => {
    console.log(`[mock-llm] listening on http://127.0.0.1:${port}/v1/chat/completions${args.log ? ` (log=${args.log})` : ''}`)
  })
}

// 仅当作为主脚本运行时启动（被 import 时不启动）。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
