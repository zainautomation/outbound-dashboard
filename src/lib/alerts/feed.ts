import { createHash, randomUUID } from 'crypto'
import type { AlertSummary } from './ai-summary'
import type { PositiveEvent } from './positive'
import { pushList, readList, storeConfigured } from './store'

/*
 * The in-app alert feed: the dashboard's own notification channel (bell,
 * pop-up, sound, desktop notification). Every alert is pushed onto one capped
 * Redis list; /api/notifications filters it per session, so a client only
 * ever sees its own positive replies and admins see everything, warnings too.
 */

const FEED_KEY = 'alerts:feed'
const FEED_MAX = 200
const FEED_TTL_SECONDS = 30 * 24 * 60 * 60

export interface FeedItem {
  id: string
  /** Epoch ms. */
  at: number
  kind: 'positive' | 'warning'
  clientId: string
  clientName: string
  title: string
  /** Lead · title · company, or the warning text. */
  detail?: string
  email?: string
  label?: string
  channel?: 'email' | 'linkedin'
  campaign?: string
  reply?: string
  ai?: Pick<AlertSummary, 'intent' | 'urgency' | 'summary'> & { nextStep?: string }
}

/** The feed needs a shared store: per-instance memory would show alerts to some page loads and not others. */
export function feedConfigured(): boolean {
  return storeConfigured()
}

const cut = (s: string | undefined, max: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : undefined
}

export function positiveFeedItem(
  ev: PositiveEvent,
  client: { id: string; name: string },
  ai?: AlertSummary | null,
  key?: string,
): FeedItem {
  return {
    id: key ? createHash('sha256').update(key).digest('base64url').slice(0, 16) : randomUUID(),
    at: Date.now(),
    kind: 'positive',
    clientId: client.id,
    clientName: client.name,
    title: cut(ev.lead, 80) ?? 'A lead',
    detail: [cut(ev.title, 80), cut(ev.company, 80)].filter(Boolean).join(' · ') || undefined,
    email: cut(ev.email, 120),
    label: cut(ev.label, 40),
    channel: ev.channel,
    campaign: cut(ev.campaign, 100),
    reply: cut(ev.reply, 400),
    ai: ai ? { intent: ai.intent, urgency: ai.urgency, summary: cut(ai.summary, 300) ?? '', nextStep: cut(ai.nextStep, 200) } : undefined,
  }
}

export function warningFeedItem(client: { id: string; name: string }, title: string, detail: string): FeedItem {
  return { id: randomUUID(), at: Date.now(), kind: 'warning', clientId: client.id, clientName: client.name, title, detail }
}

export async function addToFeed(item: FeedItem): Promise<void> {
  await pushList(FEED_KEY, item, FEED_MAX, FEED_TTL_SECONDS)
}

/** A short per-instance cache: every open tab polls, the list changes rarely. */
let cache: { at: number; items: FeedItem[] } | undefined
const CACHE_MS = 10_000

/** The newest alerts this session may see (clients: own positive replies only). */
export async function feedFor(session: { role: 'admin' } | { role: 'user'; clientId: string }, limit = 50): Promise<FeedItem[]> {
  if (!cache || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), items: await readList<FeedItem>(FEED_KEY, FEED_MAX) }
  const visible =
    session.role === 'admin'
      ? cache.items
      : cache.items.filter(i => i.kind === 'positive' && i.clientId === session.clientId)
  return visible.slice(0, limit)
}

/** Drops the cache after this instance adds an item, so its own pollers see it at once. */
export function invalidateFeedCache(): void {
  cache = undefined
}
