import { redact } from '../authorize'
import { getClients, type Client } from '../clients'
import { fetchProviderData } from '../providers'
import { fetchHeyReachThreads, fetchInstantlyThreads, fetchSmartleadThreads } from '../providers/replies'
import type { PositiveThread } from '../types'
import { ANNOUNCED_TTL_SECONDS, announcedKey, positiveMessage, type PositiveEvent } from './positive'
import { registerClientWebhooks, type RegisterResult } from './register'
import { postToSlack } from './slack'
import { claim, exists, markAll, release, storeConfigured } from './store'

/*
 * Safety net for real-time positive-reply alerts. Webhooks can be missed: a
 * platform that gave up retrying, a client added after "Connect", a deploy
 * window. This reads each workspace's positive conversations (the same list
 * as the Positive replies panel) and posts any lead not yet announced.
 *
 * The first run for a workspace only records what already exists (baseline),
 * so turning this on never floods Slack with old replies.
 */

/** Replies older than this are recorded silently instead of posted. */
const RECENT_MS = 7 * 24 * 60 * 60_000
const BASELINE_TTL_SECONDS = 5 * 365 * 24 * 60 * 60

export interface SyncReport {
  client: string
  posted: number
  baselined: number
  errors: string[]
  webhooks?: RegisterResult[]
}

function toEvent(t: PositiveThread): PositiveEvent {
  const lastLead = [...t.messages].reverse().find(m => m.from === 'lead')
  return {
    lead: t.leadName,
    email: t.leadEmail,
    company: t.company,
    title: t.title,
    campaign: t.campaign,
    label: t.label,
    channel: t.channel,
    profileUrl: t.profileUrl,
    reply: lastLead?.body,
  }
}

function isRecent(lastAt: string): boolean {
  if (!lastAt) return true // no timestamp: a lead not seen before is new
  const at = Date.parse(lastAt)
  return Number.isNaN(at) || Date.now() - at < RECENT_MS
}

function sources(client: Client): { name: string; threads: Promise<PositiveThread[]> }[] {
  const email =
    client.provider === 'smartlead'
      ? fetchSmartleadThreads(client.mcpUrl)
      : fetchProviderData('instantly', client.mcpUrl).then(data =>
          fetchInstantlyThreads(client.mcpUrl, new Map(data.campaigns.map(c => [c.id, c.name]))),
        )
  return [
    { name: 'email', threads: email },
    ...(client.linkedinMcpUrl ? [{ name: 'linkedin', threads: fetchHeyReachThreads(client.linkedinMcpUrl) }] : []),
  ]
}

async function syncClient(client: Client, origin: string): Promise<SyncReport> {
  const report: SyncReport = { client: client.name, posted: 0, baselined: 0, errors: [] }
  const dashboardUrl = `${origin}/#/${encodeURIComponent(client.id)}/overview`

  for (const source of sources(client)) {
    let threads: PositiveThread[]
    try {
      threads = await source.threads
    } catch (err) {
      report.errors.push(`${source.name}: ${redact(err instanceof Error ? err.message : 'failed')}`)
      continue
    }
    const keyed = threads.map(t => ({ thread: t, event: toEvent(t), key: '' }))
    for (const k of keyed) k.key = announcedKey(client.id, k.event)

    const baselineKey = `pos:baseline:${client.id}:${source.name}`
    if (!(await exists(baselineKey))) {
      await markAll(keyed.map(k => k.key), ANNOUNCED_TTL_SECONDS)
      await markAll([baselineKey], BASELINE_TTL_SECONDS)
      report.baselined += keyed.length
      continue
    }

    const stale = keyed.filter(k => !isRecent(k.thread.lastAt)).map(k => k.key)
    // Old replies are only recorded; expired keys must not resurface as "new".
    for (const k of keyed.filter(k => isRecent(k.thread.lastAt))) {
      if (!(await claim(k.key, ANNOUNCED_TTL_SECONDS))) continue
      try {
        await postToSlack(positiveMessage(k.event, client.name, dashboardUrl))
        report.posted++
      } catch (err) {
        await release(k.key).catch(() => {})
        report.errors.push(`Slack: ${err instanceof Error ? err.message : 'failed'}`)
        break // Slack is down: the next run retries the rest
      }
    }
    const unseen: string[] = []
    for (const key of stale) if (!(await exists(key))) unseen.push(key)
    await markAll(unseen, ANNOUNCED_TTL_SECONDS)
  }
  return report
}

/**
 * Runs the safety net for every client. With `register`, also (re)registers
 * each client's webhooks, which is idempotent: a client added since the last
 * "Connect" gets its webhooks, and Smartlead's positive-category list is kept
 * current. The daily Vercel cron registers; the frequent runs only post.
 */
export async function syncPositiveReplies(origin: string, register = false): Promise<SyncReport[]> {
  if (!storeConfigured()) {
    throw new Error('Redis is not configured (KV_REST_API_URL / KV_REST_API_TOKEN): the positive-reply safety net needs it')
  }
  const canRegister = register && Boolean(process.env.ALERTS_WEBHOOK_SECRET?.trim()) && !/localhost|127\.0\.0\.1/.test(origin)

  const reports: SyncReport[] = []
  // One client at a time keeps Slack under its one-message-per-second limit.
  for (const client of getClients()) {
    const report: SyncReport = await syncClient(client, origin).catch((err): SyncReport => ({
      client: client.name,
      posted: 0,
      baselined: 0,
      errors: [redact(err instanceof Error ? err.message : 'failed')],
    }))
    if (canRegister) {
      report.webhooks = (await registerClientWebhooks(client, origin)).map(r => ({
        ...r,
        error: r.error ? redact(r.error) : undefined,
      }))
    }
    reports.push(report)
  }
  return reports
}
