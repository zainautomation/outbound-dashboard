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

import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Background jobs (the positive-reply safety net) must see what the platform
 * says now, not a cached or stale copy, and must not join a page's in-flight
 * fetch (which runs with the page's shorter timeouts). Inside this scope,
 * `cached()` always calls the platform; a good answer still refreshes the cache.
 */
const freshScope = new AsyncLocalStorage<true>()

export function withFreshData<T>(fn: () => Promise<T>): Promise<T> {
  return freshScope.run(true, fn)
}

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

  if (freshScope.getStore()) {
    const value = await fetcher()
    entry.value = value
    entry.storedAt = Date.now()
    entry.error = undefined
    return value
  }
  const now = Date.now()
  const age = now - entry.storedAt

  if (entry.value !== undefined && age < ttlMs) return entry.value

  const refresh = (): Promise<T> => {
    const stuck = entry.inflightSince !== undefined && now - entry.inflightSince > INFLIGHT_MAX_MS
    if (entry.inflight && !stuck) return entry.inflight
    entry.inflightSince = now
    const p: Promise<T> = fetcher()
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
        // A "stuck" fetch that finally settles must not clear a newer one.
        if (entry.inflight === p) {
          entry.inflight = undefined
          entry.inflightSince = undefined
        }
      })
    entry.inflight = p
    return p
  }

  // Stale but usable: answer now, refresh behind the scenes.
  if (entry.value !== undefined && age < staleMs) {
    // After a failure, wait errorTtlMs before trying again instead of hammering a failing platform.
    const failedRecently = entry.errorAt !== undefined && now - entry.errorAt < errorTtlMs
    if (!failedRecently) refresh().catch(() => {})
    return entry.value
  }

  // Nothing usable and it failed recently: fail fast instead of hammering the platform.
  if (entry.error !== undefined && entry.errorAt !== undefined && now - entry.errorAt < errorTtlMs && !entry.inflight) {
    throw entry.error
  }

  return refresh()
}
