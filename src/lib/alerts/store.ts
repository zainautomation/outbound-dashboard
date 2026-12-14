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
      await redis('/pipeline', keys.slice(i, i + 500).map(k => ['SET', k, '1', 'EX', ttlSeconds]))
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
