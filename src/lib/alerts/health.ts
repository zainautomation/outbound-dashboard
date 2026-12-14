import type { RegisterResult } from './register'
import type { SyncReport } from './sync'
import { getJson, setJson } from './store'

/*
 * What the admin "Slack alerts" panel shows: when the safety net last ran and
 * what it found, and the last webhook registration per client. Kept in Redis
 * for 30 days; error text is already redacted before it is stored.
 */

const TTL = 30 * 24 * 60 * 60
const SYNC_KEY = 'alerts:health:sync'
const REGISTER_KEY = 'alerts:health:register'

export interface SyncRecord {
  at: string
  durationMs: number
  reports: SyncReport[]
}

export interface RegisterRecord {
  at: string
  results: RegisterResult[]
}

export async function recordSync(record: SyncRecord): Promise<void> {
  await setJson(SYNC_KEY, record, TTL).catch(() => {})
}

export async function recordRegister(results: RegisterResult[]): Promise<void> {
  await setJson(REGISTER_KEY, { at: new Date().toISOString(), results } satisfies RegisterRecord, TTL).catch(() => {})
}

export async function readHealth(): Promise<{ sync: SyncRecord | null; register: RegisterRecord | null }> {
  const [sync, register] = await Promise.all([
    getJson<SyncRecord>(SYNC_KEY).catch(() => null),
    getJson<RegisterRecord>(REGISTER_KEY).catch(() => null),
  ])
  return { sync, register }
}
