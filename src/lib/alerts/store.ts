/*
 * Remembers which positive replies were already posted to Slack, so a lead is
 * announced once whether the webhook or the safety-net sync sees it first.
 *
 * Backed by Redis over Upstash's REST API when configured (Vercel → Storage →
 * Upstash Redis sets KV_REST_API_URL / KV_REST_API_TOKEN). Without it, falls
 * back to process memory: fine for de-duplicating webhook retries, but it is
 * per server instance and forgotten on cold start, so the safety-net sync
 * refuses to run without Redis (it would re-post every old reply).
 */

const MEMORY = new Map<string, number>()

function redisConfig(): { url: string; token: string } | null {
  const url = (process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL)?.trim()
  const token = (process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN)?.trim()
  return url && token ? { url: url.replace(/\/$/, ''), token } : null
}

export function storeConfigured(): boolean {
  return redisConfig() !== null
}

async function redis<T = unknown>(path: string, body: unknown): Promise<T> {
  const cfg = redisConfig()
  if (!cfg) throw new Error('Redis is not configured')
  const res = await fetch(`${cfg.url}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`Redis error ${res.status}`)
  return (await res.json()) as T
}

/** Sets `key` only if absent. True when this call claimed it (it was not set before). */
export async function claim(key: string, ttlSeconds: number): Promise<boolean> {
  if (storeConfigured()) {
    const { result } = await redis<{ result: string | null }>('', ['SET', key, '1', 'NX', 'EX', ttlSeconds])
    return result === 'OK'
  }
  const now = Date.now()
  for (const [k, until] of MEMORY) if (until < now) MEMORY.delete(k)
  if (MEMORY.has(key)) return false
  MEMORY.set(key, now + ttlSeconds * 1000)
  return true
}

/**
 * How long a claim holds before the Slack post is confirmed. If the function
 * dies mid-post (timeout, crash), the hold lapses and a retry can post the
 * lead, instead of it being marked "announced" for months without a message.
 */
export const PENDING_CLAIM_SECONDS = 180

/** Marks a pending claim as done for `ttlSeconds` (after the Slack post succeeded). */
export async function confirm(key: string, ttlSeconds: number): Promise<void> {
  await markAll([key], ttlSeconds)
}

/**
 * Increments a counter that expires `ttlSeconds` after its first hit; returns
 * the new count. Used for rate limits (login attempts, AI requests).
 */
export async function hit(key: string, ttlSeconds: number): Promise<number> {
  if (storeConfigured()) {
    const n = Number((await redis<{ result: number }>('', ['INCR', key])).result ?? 0)
    if (n === 1) await redis('', ['EXPIRE', key, ttlSeconds])
    return n
  }
  const now = Date.now()
  const cur = COUNTERS.get(key)
  const next = cur && cur.until > now ? { n: cur.n + 1, until: cur.until } : { n: 1, until: now + ttlSeconds * 1000 }
  COUNTERS.set(key, next)
  if (COUNTERS.size > 10_000) for (const [k, v] of COUNTERS) if (v.until < now) COUNTERS.delete(k)
  return next.n
}

/** Current count of a `hit()` counter (0 when absent or expired). */
export async function count(key: string): Promise<number> {
  if (storeConfigured()) return Number((await redis<{ result: string | null }>('', ['GET', key])).result ?? 0)
  const cur = COUNTERS.get(key)
  return cur && cur.until > Date.now() ? cur.n : 0
}

const COUNTERS = new Map<string, { n: number; until: number }>()

/** Frees a claimed key, e.g. after the Slack post failed, so a retry can post it. */
export async function release(key: string): Promise<void> {
  if (storeConfigured()) await redis('', ['DEL', key])
  else MEMORY.delete(key)
}

export async function exists(key: string): Promise<boolean> {
  if (storeConfigured()) return (await redis<{ result: number }>('', ['EXISTS', key])).result === 1
  const until = MEMORY.get(key)
  return until !== undefined && until >= Date.now()
}

/** Marks many keys at once without posting (used to baseline existing replies). */
export async function markAll(keys: string[], ttlSeconds: number): Promise<void> {
  if (keys.length === 0) return
  if (storeConfigured()) {
    for (let i = 0; i < keys.length; i += 500) {
      const res = await redis<{ result?: unknown; error?: string }[]>(
        '/pipeline',
        keys.slice(i, i + 500).map(k => ['SET', k, '1', 'EX', ttlSeconds]),
      )
      const failed = Array.isArray(res) ? res.find(r => r?.error) : undefined
      if (failed) throw new Error(`Redis error: ${failed.error}`)
    }
    return
  }
  const until = Date.now() + ttlSeconds * 1000
  for (const k of keys) MEMORY.set(k, until)
}

/** Stores a small JSON value (alert health records). Memory fallback without Redis. */
export async function setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const raw = JSON.stringify(value)
  if (storeConfigured()) {
    await redis('', ['SET', key, raw, 'EX', ttlSeconds])
    return
  }
  JSON_MEMORY.set(key, raw)
}

export async function getJson<T>(key: string): Promise<T | null> {
  const raw = storeConfigured() ? (await redis<{ result: string | null }>('', ['GET', key])).result : JSON_MEMORY.get(key)
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

const JSON_MEMORY = new Map<string, string>()

/** Prepends a JSON value to a capped list (newest first). Memory fallback without Redis. */
export async function pushList(key: string, value: unknown, max: number, ttlSeconds: number): Promise<void> {
  const raw = JSON.stringify(value)
  if (storeConfigured()) {
    const res = await redis<{ error?: string }[]>('/pipeline', [
      ['LPUSH', key, raw],
      ['LTRIM', key, 0, max - 1],
      ['EXPIRE', key, ttlSeconds],
    ])
    const failed = Array.isArray(res) ? res.find(r => r?.error) : undefined
    if (failed) throw new Error(`Redis error: ${failed.error}`)
    return
  }
  const list = LIST_MEMORY.get(key) ?? []
  list.unshift(raw)
  LIST_MEMORY.set(key, list.slice(0, max))
}

/** The newest `n` values of a pushList() list. */
export async function readList<T>(key: string, n: number): Promise<T[]> {
  const raws = storeConfigured()
    ? ((await redis<{ result: string[] | null }>('', ['LRANGE', key, 0, n - 1])).result ?? [])
    : (LIST_MEMORY.get(key) ?? []).slice(0, n)
  const out: T[] = []
  for (const raw of raws) {
    try {
      out.push(JSON.parse(raw) as T)
    } catch {
      /* skip a corrupt entry */
    }
  }
  return out
}

const LIST_MEMORY = new Map<string, string[]>()
