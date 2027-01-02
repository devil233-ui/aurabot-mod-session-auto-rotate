import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const DEFAULT_SESSIONS_ROOT = join(homedir(), '.dsh', 'sessions')

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const RUNNING_STALE_MS = 20 * 60_000
const SKIP_SOURCE_KINDS = new Set([
  'plugin:dsh-autonomy:recall',
  'plugin:dsh-autonomy:persona-reminder',
  'plugin:aurabot:workroom-handoff',
  'plugin:aurabot:chat-todo-handoff',
  'skill-catalog',
  'system-prompt',
])

export function findSessionFile(sessionId, sessionsRoot = DEFAULT_SESSIONS_ROOT) {
  const sid = String(sessionId || '').trim()
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..')) return ''
  if (!existsSync(sessionsRoot)) return ''
  const direct = join(sessionsRoot, sid, 'session.v4.jsonl.zstd')
  if (existsSync(direct)) return direct
  let entries = []
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return ''
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(sessionsRoot, entry.name, sid, 'session.v4.jsonl.zstd')
    if (existsSync(candidate)) return candidate
  }
  return ''
}

export function readZstdEvents(filePath) {
  if (!filePath || !existsSync(filePath)) return []
  const buf = readFileSync(filePath)
  const offsets = []
  let idx = 0
  while ((idx = buf.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx)
    idx += 4
  }
  if (!offsets.length) return []
  const events = []
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length
    const raw = buf.subarray(start, end)
    for (const trim of [0, 4, 8, 12, 16]) {
      if (raw.length <= trim) continue
      try {
        const text = zstdDecompressSync(raw.subarray(0, raw.length - trim)).toString('utf8')
        for (const line of text.split('\n')) {
          const s = line.trim()
          if (!s) continue
          try {
            events.push(JSON.parse(s))
          } catch {
            // 跳过损坏行
          }
        }
        break
      } catch {
        // 帧尾可能带 framing 长度后缀，继续尝试裁剪
      }
    }
  }
  return events
}

function summarizeEvents(events) {
  let contextTokens = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let lastActivityAt = 0
  let lastTurnStart = 0
  let lastTurnEnd = 0
  let model = ''

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const t = String(ev.type || '')
    const ts = Number(ev.time || 0)
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}

    if (t === 'turn/start' && ts > lastTurnStart) lastTurnStart = ts
    if (t === 'turn/end' && ts > lastTurnEnd) lastTurnEnd = ts

    if ((t === 'turn/end' || t === 'assistant/message' || t === 'user/message') && ts > lastActivityAt) {
      lastActivityAt = ts
    }

    if (t === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : {}
      const src = msg.source && typeof msg.source === 'object' ? msg.source : {}
      if (src.model) model = String(src.model)
      const usage = data.usage && typeof data.usage === 'object' ? data.usage : null
      if (usage) {
        const inTok = Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0
        const crTok = Number(usage.cacheReadTokens ?? usage.cache_read_tokens ?? 0) || 0
        const outTok = Number(usage.outputTokens ?? usage.output_tokens ?? 0) || 0
        const totTok = Number(usage.totalTokens ?? usage.total_tokens ?? 0) || 0
        const ctx = (inTok + crTok) > 0 ? (inTok + crTok) : Math.max(0, totTok - outTok)
        if (ctx > 0) {
          contextTokens = ctx
          inputTokens = inTok
          cacheReadTokens = crTok
        }
      }
    }
  }

  return {
    contextTokens,
    inputTokens,
    cacheReadTokens,
    lastActivityAt,
    lastTurnStart,
    lastTurnEnd,
    model,
  }
}

export function inspectSessionUsage(
  sessionId,
  { sessionsRoot = DEFAULT_SESSIONS_ROOT, cache = null, now = Date.now(), includeEvents = false } = {},
) {
  const filePath = findSessionFile(sessionId, sessionsRoot)
  if (!filePath) {
    return {
      exists: false,
      filePath: '',
      contextTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      lastActivityAt: 0,
      isRunning: false,
      model: '',
      events: [],
    }
  }

  let st
  try {
    st = statSync(filePath)
  } catch {
    return {
      exists: false,
      filePath: '',
      contextTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      lastActivityAt: 0,
      isRunning: false,
      model: '',
      events: [],
    }
  }

  const cached = cache && cache.get(filePath)
  let summary
  let events = []

  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && !includeEvents) {
    summary = cached.summary
  } else {
    events = readZstdEvents(filePath)
    summary = summarizeEvents(events)
    if (cache) cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary })
  }

  const isRunning = summary.lastTurnStart > summary.lastTurnEnd
    && (now - summary.lastTurnStart) < RUNNING_STALE_MS

  return {
    exists: true,
    filePath,
    contextTokens: summary.contextTokens,
    inputTokens: summary.inputTokens,
    cacheReadTokens: summary.cacheReadTokens,
    lastActivityAt: summary.lastActivityAt || st.mtimeMs,
    isRunning,
    model: summary.model,
    events: includeEvents ? events : [],
  }
}

function extractText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

export function extractClosingTurns(events, maxTurns = 8) {
  const turns = []
  let current = null

  const flush = () => {
    if (!current) return
    if (current.user || current.assistant) turns.push(current)
    current = null
  }

  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue
    const t = String(ev.type || '')
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const msg = data.message && typeof data.message === 'object' ? data.message : {}
    const srcKind = String(msg.source?.kind ?? data.source?.kind ?? '')

    if (t === 'user/message') {
      if (SKIP_SOURCE_KINDS.has(srcKind)) continue
      const text = extractText(msg.content ?? data.content)
      if (srcKind === 'plugin:dsh-autonomy') {
        flush()
        current = { role: 'wake', user: '自主唤醒', assistant: '', time: Number(ev.time || 0) }
      } else if (srcKind === 'user' || !srcKind) {
        if (!text) continue
        if (current && current.role === 'user' && !current.assistant) {
          current.user = `${current.user}\n${text}`
        } else {
          flush()
          current = { role: 'user', user: text.slice(0, 600), assistant: '', time: Number(ev.time || 0) }
        }
      }
    } else if (t === 'assistant/message') {
      const text = extractText(msg.content ?? data.content)
      if (!text) continue
      if (!current) {
        current = { role: 'assistant', user: '', assistant: text.slice(0, 800), time: Number(ev.time || 0) }
      } else {
        current.assistant = text.slice(0, 800)
      }
    } else if (t === 'turn/end') {
      flush()
    }
  }
  flush()

  return turns.slice(-Math.max(1, Number(maxTurns) || 8))
}

const TODO_STATUS_LABELS = {
  in_progress: '进行中',
  pending: '待处理',
}

export function extractPendingTodos(events) {
  let lastTodos = null
  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object' || ev.type !== 'todo/write') continue
    const list = ev.data?.todos
    if (Array.isArray(list)) lastTodos = list
  }
  if (!lastTodos) return []
  const out = []
  for (const item of lastTodos) {
    if (!item || typeof item !== 'object') continue
    const status = String(item.status || 'pending').trim() || 'pending'
    if (status === 'completed') continue
    const rawContent = String(item.content || '').trim()
    if (!rawContent) continue
    const content = rawContent.length <= 200 ? rawContent : `${rawContent.slice(0, 200)}…`
    out.push({ content, status })
  }
  return out
}

export function formatPendingTodos(todos) {
  if (!Array.isArray(todos) || !todos.length) return ''
  return todos
    .map((item) => {
      const status = String(item?.status || 'pending').trim() || 'pending'
      const label = TODO_STATUS_LABELS[status] || status
      const content = String(item?.content || '').trim()
      return content ? `- [${label}] ${content}` : ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * 检查给定父会话是否存在仍在运行（未闭合 turn/start 且未过期）的子代理会话。
 * 预过滤 mtime 过旧的文件，避免扫描历史全量会话。
 */
export function hasRunningSubagent(
  parentSessionId,
  { sessionsRoot = DEFAULT_SESSIONS_ROOT, now = Date.now(), staleMs = 2 * 3600_000, scanWindowMs = 6 * 3600_000 } = {},
) {
  const parentSid = String(parentSessionId || '').trim()
  if (!parentSid || !existsSync(sessionsRoot)) return false
  const cutoff = now - scanWindowMs
  let wsEntries = []
  try {
    wsEntries = readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return false
  }
  const candidates = []
  for (const entry of wsEntries) {
    if (!entry.isDirectory()) continue
    const wsDir = join(sessionsRoot, entry.name)
    // 支持直接挂在 sessionsRoot/<sid>/session.v4.jsonl.zstd 或 sessionsRoot/<ws>/<sid>/session.v4.jsonl.zstd
    const direct = join(wsDir, 'session.v4.jsonl.zstd')
    if (existsSync(direct)) {
      candidates.push(direct)
      continue
    }
    let subEntries = []
    try {
      subEntries = readdirSync(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue
      const f = join(wsDir, sub.name, 'session.v4.jsonl.zstd')
      if (existsSync(f)) candidates.push(f)
    }
  }
  for (const filePath of candidates) {
    let mtimeMs = 0
    try {
      mtimeMs = statSync(filePath).mtimeMs
    } catch {
      continue
    }
    if (mtimeMs < cutoff) continue
    const events = readZstdEvents(filePath)
    if (!events.length) continue
    const header = events[0]
    if (!header || typeof header !== 'object') continue
    if (String(header.origin || '') !== 'subagent') continue
    if (String(header.parentSession || '').trim() !== parentSid) continue
    let lastStartIdx = -1
    let lastEndIdx = -1
    let lastEventAt = mtimeMs
    for (let i = 1; i < events.length; i++) {
      const ev = events[i]
      if (!ev || typeof ev !== 'object') continue
      const ts = Number(ev.time || 0)
      if (ts > lastEventAt) lastEventAt = ts
      if (ev.type === 'turn/start') lastStartIdx = i
      else if (ev.type === 'turn/end') lastEndIdx = i
    }
    if (lastStartIdx > lastEndIdx && (now - lastEventAt) < staleMs) return true
  }
  return false
}
