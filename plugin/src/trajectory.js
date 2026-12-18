// plugin/src/trajectory.js — DSH 会话轨迹 → 统一 [ACTION]/[OBSERVATION]/[ERROR] 文法
// 依据 docs/30-interface.md §3。纯函数优先；readTrajectory 对 ctx.sessionQuery 形状做多候选兼容，
// 并保留 session JSONL 直读兜底（zstd 多帧）。不发起模型调用。
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

export const GRAMMAR_VERSION = '1.0'

const TRUNC = (s, n) => {
  const t = String(s == null ? '' : s)
  return t.length > n ? `${t.slice(0, n)}…[truncated ${t.length - n} chars]` : t
}

/**
 * 把任意会话事件数组渲染成统一文法。
 * @param {any[]} events
 * @param {{ obsTrunc?: number, maxBlocks?: number }} [opts]
 * @returns {{ text: string, stats: { blocks: number, actions: number, observations: number, errors: number, dropped: number } }}
 */
export function renderTrajectory(events, opts = {}) {
  const obsTrunc = Number.isFinite(opts.obsTrunc) ? opts.obsTrunc : 2000
  const maxBlocks = Number.isFinite(opts.maxBlocks) ? opts.maxBlocks : 200
  const lines = []
  const stats = { blocks: 0, actions: 0, observations: 0, errors: 0, dropped: 0 }
  const list = Array.isArray(events) ? events : []

  const push = (line) => {
    if (stats.blocks >= maxBlocks) return false
    lines.push(line)
    stats.blocks += 1
    return true
  }

  for (const ev of list) {
    const norm = normalizeEvent(ev)
    if (!norm) { stats.dropped += 1; continue }
    const kind = norm.kind
    if (kind === 'tool-call') {
      stats.actions += 1
      if (!push(`[ACTION] tool=${norm.toolName || '?'} step=${norm.step ?? '?'} name=${norm.toolName || '?'} input=${TRUNC(norm.args, 400)}`)) continue
    } else if (kind === 'tool-result') {
      const text = norm.text || ''
      if (norm.isError) {
        stats.errors += 1
        if (!push(`[ERROR] tool=${norm.toolName || '?'} ${TRUNC(text, obsTrunc)}`)) continue
      } else {
        stats.observations += 1
        if (!push(`[OBSERVATION] ${TRUNC(text, obsTrunc)}`)) continue
      }
    } else if (kind === 'assistant-text') {
      if (!push(`[META] assistant=${TRUNC(norm.text, 400)}`)) continue
    } else if (kind === 'user-text') {
      if (!push(`[META] user=${TRUNC(norm.text, 400)}`)) continue
    } else {
      stats.dropped += 1
    }
  }
  return { text: lines.join('\n') + (lines.length ? '\n' : ''), stats }
}

/**
 * 事件归一化：兼容 DSH 常见形状。
 * 返回 { kind, toolName?, args?, text?, isError?, step? } 或 null。
 */
export function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null
  // 已归一化形状（{kind, toolName, ...}）直接透传
  if (ev.kind === 'tool-call' || ev.kind === 'tool-result' || ev.kind === 'assistant-text' || ev.kind === 'user-text') {
    return ev
  }
  const type = ev.type || ev.event || ev.kind || ''
  const data = ev.data || ev.payload || ev

  if (type === 'tool/call') {
    const name = data.name || data.toolName || data.tool || ''
    const args = data.arguments ?? data.args ?? data.input ?? ''
    return { kind: 'tool-call', toolName: name, args: typeof args === 'string' ? args : JSON.stringify(args), step: data.step }
  }
  if (type === 'tool/result') {
    const message = data.message || data.result || data
    const name = data.name || message.name || message.toolName || ''
    const text = contentText(message)
    const isError = Boolean(data.isError || message.isError || (message.error))
    return { kind: 'tool-result', toolName: name, text: isError && message.error ? `${text} ${JSON.stringify(message.error)}` : text, isError }
  }
  if (type === 'assistant/message' || type === 'assistant') {
    const message = data.message || data
    return { kind: 'assistant-text', text: contentText(message) }
  }
  if (type === 'user/message' || type === 'user') {
    const message = data.message || data
    const text = contentText(message)
    if (isRuntimeNoise(text)) return null
    return { kind: 'user-text', text }
  }
  if (type === 'agent/inbox/spliced') {
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    const texts = inserted.map((x) => (typeof x === 'string' ? x : contentText(x))).filter(Boolean)
    if (!texts.length) return null
    const text = texts.join('\n')
    if (isRuntimeNoise(text)) return null
    return { kind: 'user-text', text }
  }
  if (type === 'turn/end') {
    const reason = data.reason || {}
    if (reason.kind === 'error') {
      const msg = reason.error && (reason.error.message || reason.error.code) ? (reason.error.message || reason.error.code) : JSON.stringify(reason.error)
      return { kind: 'tool-result', toolName: 'turn', text: `turn error: ${msg}`, isError: true }
    }
    return null
  }
  if (type === 'turn/start') return null
  return null
}

/** 过滤注入型运行时噪音（不改变行为的上下文块），保持轨迹聚焦在任务动作上。 */
function isRuntimeNoise(text) {
  const t = String(text || '')
  return t.startsWith('Current runtime context')
    || t.includes('<system-reminder>')
    || t.includes('<available_skills>')
}

function eventKind(ev) {
  const n = normalizeEvent(ev)
  return n ? n.kind : null
}

function contentText(message) {
  if (!message || typeof message !== 'object') return typeof message === 'string' ? message : ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  // 只取最终可见文本：reasoning/tool-call 块不进轨迹正文（否则编辑器 JSON 会被思维链污染，
  // 见 docs/00-runlog.md R2.2：从首个 '{' 到末个 '}' 的解析会跨过思维链而失败）。
  return message.content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
}

/**
 * 从 ctx.sessionQuery 读取会话事件；对方法名/返回形状做多候选尝试。
 * @returns {Promise<any[]>}
 */
export async function eventsFromSessionQuery(ctx, sessionId) {
  const sq = ctx && ctx.sessionQuery
  if (!sq) throw new Error('sessionQuery unavailable')
  const calls = [
    ['readSession', () => sq.readSession(sessionId)],
    ['readSession', () => sq.readSession({ sessionId })],
    ['listEvents', () => sq.listEvents(sessionId)],
    ['readEvents', () => sq.readEvents(sessionId)],
    ['readSurface', () => sq.readSurface(sessionId)],
  ]
  const errors = []
  for (const [name, fn] of calls) {
    if (typeof sq[name] !== 'function') continue
    try {
      const out = await fn()
      const arr = extractEvents(out)
      if (arr) return arr
      errors.push(`${name}: unrecognized shape (${Object.keys(out || {}).slice(0, 8).join(',')})`)
    } catch (e) {
      errors.push(`${name}: ${e && e.message ? e.message : String(e)}`)
    }
  }
  throw new Error(`sessionQuery shapes failed: ${errors.join(' | ')}`)
}

/** 从各种返回形状里挖出事件数组；失败返回 null。 */
export function extractEvents(out) {
  if (!out) return null
  if (Array.isArray(out)) return out
  if (Array.isArray(out.events)) return out.events
  if (Array.isArray(out.entries)) return out.entries
  if (Array.isArray(out.records)) return out.records
  if (Array.isArray(out.items)) return out.items
  if (Array.isArray(out.snapshot?.events)) return out.snapshot.events
  if (Array.isArray(out.session?.events)) return out.session.events
  if (Array.isArray(out.data?.events)) return out.data.events
  if (out.session) return extractEvents(out.session)
  if (out.data) return extractEvents(out.data)
  if (out.snapshot) return extractEvents(out.snapshot)
  return null
}

/**
 * 兜底：直接读 DSH session JSONL（zstd 多帧）。路径 `~/.dsh/sessions/<proj>/<sessionId>/session.v*.jsonl*`。
 * @returns {Promise<any[]>}
 */
export async function eventsFromSessionFile(sessionId, homeDir = os.homedir()) {
  const sessionsRoot = path.join(homeDir, '.dsh', 'sessions')
  let projDirs = []
  try {
    projDirs = await fsp.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    throw new Error(`session dir not found: ${sessionsRoot}`)
  }
  for (const d of projDirs) {
    if (!d.isDirectory()) continue
    const dir = path.join(sessionsRoot, d.name, sessionId)
    let files = []
    try {
      files = await fsp.readdir(dir)
    } catch {
      continue
    }
    const target = files.find((f) => f.startsWith('session.v') && f.endsWith('.jsonl.zstd')) ||
      files.find((f) => f.startsWith('session.v') && f.endsWith('.jsonl'))
    if (!target) continue
    const buf = await fsp.readFile(path.join(dir, target))
    const text = target.endsWith('.zstd') ? decodeMultiFrameZstd(buf) : buf.toString('utf8')
    return text.split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  }
  throw new Error(`session file not found for ${sessionId}`)
}

/** 解压串联的多个 zstd frame（DSH 分帧追加写）。 */
export function decodeMultiFrameZstd(buf) {
  const MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
  const starts = []
  for (let i = 0; i < buf.length - 3; i += 1) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) starts.push(i)
  }
  if (starts.length === 0) return zstdDecompressSync(buf).toString('utf8')
  let out = ''
  for (let k = 0; k < starts.length; k += 1) {
    const a = starts[k]
    const b = k + 1 < starts.length ? starts[k + 1] : buf.length
    try {
      out += zstdDecompressSync(buf.subarray(a, b)).toString('utf8')
    } catch { /* skip corrupted frame */ }
  }
  return out
}

/**
 * 读轨迹：sessionQuery 优先，失败回落 session JSONL 直读。
 * @returns {Promise<{ text: string, stats: object, source: string, error?: string }>}
 */
export async function readTrajectory(ctx, { sessionId, obsTrunc, maxBlocks } = {}) {
  if (!sessionId) return { text: '', stats: emptyStats(), source: 'none', error: 'sessionId required' }
  let events = null
  let source = 'sessionQuery'
  let error
  try {
    events = await eventsFromSessionQuery(ctx, sessionId)
  } catch (e) {
    error = e && e.message ? e.message : String(e)
    try {
      events = await eventsFromSessionFile(sessionId)
      source = 'session-file'
      error = undefined
    } catch (e2) {
      error = `${error}; fallback: ${e2 && e2.message ? e2.message : String(e2)}`
    }
  }
  if (!events) return { text: '', stats: emptyStats(), source: 'failed', error }
  const rendered = renderTrajectory(events, { obsTrunc, maxBlocks })
  return { text: rendered.text, stats: rendered.stats, source, raw: events }
}

function emptyStats() {
  return { blocks: 0, actions: 0, observations: 0, errors: 0, dropped: 0 }
}
