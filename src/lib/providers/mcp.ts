/**
 * Minimal MCP client covering the transports our providers use.
 *
 *  - 'http' (Instantly, HeyReach): Streamable HTTP. Each POST returns its own
 *    response body containing one SSE `data:` frame (or plain JSON). A session
 *    id is used when the server issues one; both servers are stateless today.
 *  - 'sse'  (Smartlead): the older SSE transport. A GET opens a stream that
 *    stays open; the server replies with a POST endpoint, and every response
 *    arrives back on that one stream, matched by JSON-RPC id.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export type Transport = 'http' | 'sse'

const PROTOCOL_VERSION = '2024-11-05'
const CLIENT_INFO = { name: 'zutomate', version: '1.0' }
const JSON_HEADERS = { 'Content-Type': 'application/json' }
const SSE_HEADERS = { ...JSON_HEADERS, Accept: 'application/json, text/event-stream' }

export interface McpSession {
  /** Calls a tool and returns its text content, or throws with the tool's error. */
  call(tool: string, args?: Record<string, unknown>): Promise<string>
  close(): void
}

/** Pulls the JSON-RPC payloads out of a chunk of SSE text. */
function parseFrames(text: string): any[] {
  const out: any[] = []
  for (const frame of text.split('\n\n')) {
    const data = frame
      .split('\n')
      .filter(l => l.startsWith('data:'))
      .map(l => l.slice('data:'.length).trim())
      .join('')
    if (!data.startsWith('{')) continue
    try {
      out.push(JSON.parse(data))
    } catch {
      // Partial frame — the caller will see it again once more bytes arrive.
    }
  }
  return out
}

/** Unwraps a tools/call result into its text content. */
function unwrap(result: any, tool: string): string {
  const text = result?.content?.[0]?.text
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error(`Empty content from tool ${tool}`)
  }
  if (result?.isError) throw new Error(`Tool ${tool} error: ${text}`)
  return text
}

/** A hung tool call fails (and is retried) instead of eating the route's time budget. */
const HTTP_TIMEOUT_MS = 20_000

/**
 * Background jobs (the safety-net sync) can wait longer than a page load:
 * Instantly sometimes takes ~35s per call, even to answer "402 Payment
 * Required", and that answer must surface instead of a timeout. Inside the
 * scope, a timed-out call is not retried (it already waited long enough).
 */
const longScope = new AsyncLocalStorage<number>()

export function withMcpTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return longScope.run(ms, fn)
}

const httpTimeout = () => longScope.getStore() ?? HTTP_TIMEOUT_MS

/**
 * Streamable HTTP. Never require an `mcp-session-id`: Instantly's server
 * dropped sessions in v2.0.0 (Nov 2026) and HeyReach never had them — demanding
 * one broke every Instantly sync. Echo it back only when a server sends one.
 */
async function openHttpSession(url: string): Promise<McpSession> {
  const res = await fetch(url, {
    method: 'POST',
    headers: SSE_HEADERS,
    signal: AbortSignal.timeout(httpTimeout()),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    }),
  })
  await res.text()
  if (!res.ok) throw new Error(`MCP initialize failed (${res.status})`)
  const sessionId = res.headers.get('mcp-session-id')

  let nextId = 2
  const headers = sessionId ? { ...SSE_HEADERS, 'mcp-session-id': sessionId } : SSE_HEADERS

  return {
    async call(tool, args = {}) {
      const id = nextId++
      const toolRes = await fetch(url, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(httpTimeout()),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: tool, arguments: args },
        }),
      })

      const body = await toolRes.text()
      if (!toolRes.ok) {
        // Surface the real cause (401, 402 Payment Required, …) instead of "Empty content".
        const detail = parseFrames(body)[0]?.error?.message ?? body.replace(/\s+/g, ' ').slice(0, 200)
        throw new Error(`HTTP ${toolRes.status} from tool ${tool}: ${detail}`)
      }
      // Responses arrive as one SSE frame, or as plain JSON from stateless servers.
      let plain: any[] = []
      if (body.trim().startsWith('{')) {
        try {
          plain = [JSON.parse(body)]
        } catch {
          /* not JSON: fall through to "No data" */
        }
      }
      const [frame] = parseFrames(body).concat(plain)
      if (!frame) throw new Error(`No data from tool ${tool}`)
      if (frame.error) throw new Error(`MCP error on ${tool}: ${frame.error.message}`)
      return unwrap(frame.result, tool)
    },
    close() {},
  }
}

const SSE_TIMEOUT_MS = 45_000
/** Connecting and receiving the POST endpoint should take seconds, not minutes. */
const SSE_CONNECT_MS = 20_000

async function openSseSession(url: string): Promise<McpSession> {
  const controller = new AbortController()
  const connectTimer = setTimeout(() => controller.abort(new Error('MCP SSE connect timed out')), SSE_CONNECT_MS)
  try {
    return await setupSse(url, controller)
  } catch (err) {
    controller.abort() // never leave the stream open when setup fails
    throw err
  } finally {
    clearTimeout(connectTimer)
  }
}

async function setupSse(url: string, controller: AbortController): Promise<McpSession> {
  const res = await fetch(url, { headers: { Accept: 'text/event-stream' }, signal: controller.signal })
  if (!res.ok || !res.body) throw new Error(`MCP SSE connect failed (${res.status})`)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()

  let buffer = ''
  let consumed = 0
  let endpointResolve: (v: string) => void = () => {}
  let endpointReject: (e: Error) => void = () => {}
  const endpointReady = new Promise<string>((resolve, reject) => {
    endpointResolve = resolve
    endpointReject = reject
  })
  controller.signal.addEventListener('abort', () => endpointReject(new Error('MCP SSE connect timed out')), { once: true })

  // Single reader loop: resolves the endpoint event, then dispatches replies by id.
  ;(async () => {
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        // Only a complete line: a chunk may end mid-URL.
        const endpointMatch = buffer.match(/event:\s*endpoint\s*\r?\ndata:\s*([^\r\n]+)\r?\n/)
        if (endpointMatch) endpointResolve(endpointMatch[1].trim())

        // Only dispatch frames we have not already handled.
        const fresh = buffer.slice(consumed)
        const boundary = fresh.lastIndexOf('\n\n')
        if (boundary === -1) continue
        for (const frame of parseFrames(fresh.slice(0, boundary))) {
          const waiter = typeof frame.id === 'number' ? pending.get(frame.id) : undefined
          if (!waiter) continue
          pending.delete(frame.id)
          if (frame.error) waiter.reject(new Error(frame.error.message))
          else waiter.resolve(frame.result)
        }
        consumed += boundary + 2
      }
    } catch {
      // Stream closed or aborted.
    } finally {
      endpointReject(new Error('MCP stream closed before it was ready'))
      for (const waiter of pending.values()) waiter.reject(new Error('MCP stream closed'))
      pending.clear()
    }
  })()

  const endpoint = await endpointReady
  const postUrl = endpoint.startsWith('http') ? endpoint : new URL(url).origin + endpoint

  const post = async (body: unknown) => {
    const r = await fetch(postUrl, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SSE_CONNECT_MS),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status} from MCP: ${(await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)}`)
    await r.body?.cancel().catch(() => {})
  }

  await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' })

  let nextId = 2

  return {
    async call(tool, args = {}) {
      const id = nextId++
      let timer: ReturnType<typeof setTimeout> | undefined
      const reply = new Promise<any>((resolve, reject) => {
        pending.set(id, { resolve, reject })
        timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`Timed out waiting for tool ${tool}`))
        }, Math.max(SSE_TIMEOUT_MS, longScope.getStore() ?? 0))
      })
      reply.catch(() => {}) // handled below; avoids an unhandled rejection if post() throws first
      try {
        await post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } })
        return unwrap(await reply, tool)
      } finally {
        pending.delete(id)
        clearTimeout(timer)
      }
    },
    close() {
      controller.abort()
    },
  }
}

/**
 * Rate limits and blips that are worth another try. HeyReach reports its 429s
 * inside a 200 response as a tool error ("…status code 429 (TooManyRequests)").
 */
const TRANSIENT = /\b429\b|too ?many ?requests|rate.?limit|timed? ?out|timeout|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|\b50[234]\b|No data from tool|Empty content/i

/** True for rate limits, timeouts and network blips (worth another try later). */
export function isTransient(err: unknown): boolean {
  return TRANSIENT.test(err instanceof Error ? err.message : String(err))
}

const RETRY_DELAYS_MS = [700, 1600, 3500]

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Retries transient failures with backoff plus jitter, so parallel retries don't re-collide. */
function withRetry(session: McpSession): McpSession {
  return {
    async call(tool, args) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await session.call(tool, args)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          if (attempt >= RETRY_DELAYS_MS.length || !TRANSIENT.test(message)) throw err
          if (longScope.getStore() !== undefined && /timed? ?out|timeout|aborted/i.test(message)) throw err
          await sleep(RETRY_DELAYS_MS[attempt] + Math.random() * 400)
        }
      }
    },
    close: () => session.close(),
  }
}

export async function openMcpSession(url: string, transport: Transport): Promise<McpSession> {
  const session = transport === 'sse' ? await openSseSession(url) : await openHttpSession(url)
  return withRetry(session)
}

/**
 * Some servers wrap their JSON in prose ("Found 9 campaigns: [...]").
 * Falls back to the first JSON value in the string.
 */
export function parseToolJson<T>(text: string, tool: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    const start = text.search(/[[{]/)
    const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'))
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as T
      } catch {
        /* fall through */
      }
    }
    throw new Error(`Could not parse JSON from tool ${tool}`)
  }
}

/** Smartlead returns counts as strings; Instantly returns numbers. */
export function num(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}
