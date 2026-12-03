/**
 * Small in-memory cache for provider fetches.
 *
 * Every open dashboard polls every 30s, and the admin overview fetches every
 * client again on top of that — enough to trip platform rate limits (HeyReach
 * answers 429 on short bursts) and to make page loads wait on slow platforms.
 * This cache:
 *
 *  - serves a fresh entry for `ttlMs` without calling the platform;
 *  - past that, serves the last good value at once and refreshes it in the
 *    background (stale-while-revalidate), for up to `staleMs`;
 *  - shares one in-flight fetch between concurrent callers (single-flight);
 *  - remembers a failure for `errorTtlMs`, so a broken account (an expired
 *    plan) is not re-tried on every request;
 *  - on failure, falls back to the last good value for up to `staleMs`.
 *
 * It lives in module scope, so it is per server instance — on Vercel a warm
 * function reuses it across requests.
 */

interface Entry<T> {
  value?: T
  storedAt: number
  inflight?: Promise<T>
  inflightSince?: number
  error?: unknown
  errorAt?: number
}

interface Options {
  ttlMs: number
  staleMs: number
  errorTtlMs?: number
}

const entries = new Map<string, Entry<unknown>>()

/** A background refresh frozen by the platform must not block refreshes forever. */
const INFLIGHT_MAX_MS = 70_000

export async function cached<T>(key: string, opts: Options, fetcher: () => Promise<T>): Promise<T> {
  const { ttlMs, staleMs, errorTtlMs = 60_000 } = opts
  const entry = (entries.get(key) as Entry<T> | undefined) ?? { storedAt: 0 }
  entries.set(key, entry)
  const now = Date.now()
  const age = now - entry.storedAt

  if (entry.value !== undefined && age < ttlMs) return entry.value

  const refresh = (): Promise<T> => {
    const stuck = entry.inflightSince !== undefined && now - entry.inflightSince > INFLIGHT_MAX_MS
    if (entry.inflight && !stuck) return entry.inflight
    entry.inflightSince = now
    entry.inflight = fetcher()
      .then(value => {
        entry.value = value
        entry.storedAt = Date.now()
        entry.error = undefined
        return value
      })
      .catch(err => {
        entry.error = err
        entry.errorAt = Date.now()
        if (entry.value !== undefined && Date.now() - entry.storedAt < staleMs) return entry.value
        throw err
      })
      .finally(() => {
        entry.inflight = undefined
        entry.inflightSince = undefined
      })
    return entry.inflight
  }

  // Stale but usable: answer now, refresh behind the scenes.
  if (entry.value !== undefined && age < staleMs) {
    refresh().catch(() => {})
    return entry.value
  }

  // Nothing usable and it failed recently: fail fast instead of hammering the platform.
  if (entry.error !== undefined && entry.errorAt !== undefined && now - entry.errorAt < errorTtlMs && !entry.inflight) {
    throw entry.error
  }

  return refresh()
}
