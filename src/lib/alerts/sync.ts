import { redact } from '../authorize'
import { withFreshData } from '../cache'
import { getClients, type Client } from '../clients'
import { fetchProviderData } from '../providers'
import { withMcpTimeout } from '../providers/mcp'
import { fetchHeyReachThreads, fetchInstantlyThreads, fetchSmartleadThreads } from '../providers/replies'
import type { PositiveThread } from '../types'
import { summarizeForSlack } from './ai-summary'
import { recordRegister, recordSync } from './health'
import { deliverPositive } from './notify'
import { addToFeed, feedConfigured, warningFeedItem } from './feed'
import { ANNOUNCED_TTL_SECONDS, PLAN_LAPSED, announcedKey, planLapsedMessage, type PositiveEvent } from './positive'
import { registerClientWebhooks, type RegisterResult } from './register'
import { SlackError, postToSlack, slackConfigured } from './slack'
import { sendWhatsApp, whatsappConfigured } from './whatsapp'
import { PENDING_CLAIM_SECONDS, claim, confirm, exists, markAll, release, storeConfigured } from './store'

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
/** Per MCP call in this background job (Instantly can take ~35s per call). */
const MCP_TIMEOUT_MS = 60_000
/** Reading every workspace, in parallel; leaves room to post and register within 300s. */
const FETCH_DEADLINE_MS = 150_000
const REGISTER_DEADLINE_MS = 60_000
/** Stop posting after this much of the run (Vercel kills it at 300s); the rest waits for the next run. */
const POST_BUDGET_MS = 210_000
/** A lapsed plan is reported at most once per client and source in this window. */
const PLAN_WARNING_TTL_SECONDS = 20 * 60 * 60

export interface SyncReport {
  client: string
  posted: number
  baselined: number
  errors: string[]
  /** Sources whose platform refused calls for billing reasons. */
  planLapsed?: string[]
  webhooks?: RegisterResult[]
}

function deadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: gave up after ${Math.round(ms / 1000)}s`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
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
      : fetchProviderData('instantly', client.mcpUrl)
          // Campaign names are only labels: their failure must not hide the replies.
          .then(data => new Map(data.campaigns.map(c => [c.id, c.name])))
          .catch(() => new Map<string, string>())
          .then(names => fetchInstantlyThreads(client.mcpUrl, names))
  const all = [
    { name: 'email', threads: email },
    ...(client.linkedinMcpUrl ? [{ name: 'linkedin', threads: fetchHeyReachThreads(client.linkedinMcpUrl) }] : []),
  ]
  return all.map(s => {
    const threads = deadline(s.threads, FETCH_DEADLINE_MS, 'reading replies')
    // Awaited later, one client at a time: mark handled now so an early failure
    // (e.g. a 402 while another client is still posting) is not an unhandled rejection.
    threads.catch(() => {})
    return { ...s, threads }
  })
}

async function warnPlanLapsed(client: Client, source: string, error: string, dashboardUrl: string): Promise<void> {
  const key = `warn:plan:${client.id}:${source}`
  if (!(await claim(key, PLAN_WARNING_TTL_SECONDS).catch(() => false))) return
  // Your team hears about it on every channel; client WhatsApp numbers do not.
  const what = source === 'linkedin' ? 'LinkedIn (HeyReach)' : 'email platform'
  const [slackOk, wa] = await Promise.all([
    slackConfigured()
      ? postToSlack(planLapsedMessage(client.name, source, error, dashboardUrl)).then(
          () => true,
          () => false,
        )
      : Promise.resolve(false),
    whatsappConfigured()
      ? sendWhatsApp(`⚠️ *${client.name} · ${what} plan is not active*\nNo positive replies, stats or webhooks work for this client until the plan is renewed.\n${dashboardUrl}`)
      : Promise.resolve({ sent: 0, failed: [] }),
  ])
  const inApp = feedConfigured()
    ? await addToFeed(
        warningFeedItem(client, `${what === 'email platform' ? 'Email platform' : what} plan is not active`, 'No positive replies, stats or webhooks work for this client until the plan is renewed.'),
      ).then(
        () => true,
        () => false,
      )
    : false
  if (!slackOk && wa.sent === 0 && !inApp) await release(key).catch(() => {})
}

async function syncClient(
  client: Client,
  origin: string,
  fetched: { name: string; threads: Promise<PositiveThread[]> }[],
  postDeadline: number,
): Promise<SyncReport> {
  const report: SyncReport = { client: client.name, posted: 0, baselined: 0, errors: [] }
  const dashboardUrl = `${origin}/#/${encodeURIComponent(client.id)}/overview`

  for (const source of fetched) {
    let threads: PositiveThread[]
    try {
      threads = await source.threads
    } catch (err) {
      const message = redact(err instanceof Error ? err.message : 'failed')
      report.errors.push(`${source.name}: ${message}`)
      if (PLAN_LAPSED.test(message)) {
        report.planLapsed = [...(report.planLapsed ?? []), source.name]
        await warnPlanLapsed(client, source.name, message, dashboardUrl)
      }
      continue
    }
    try {
      await syncSource(client, source.name, threads, dashboardUrl, postDeadline, report)
    } catch (err) {
      // A store (Redis) error ends this source only; the next source still runs.
      report.errors.push(`${source.name}: ${redact(err instanceof Error ? err.message : 'failed')}`)
    }
  }
  return report
}

async function syncSource(
  client: Client,
  sourceName: string,
  threads: PositiveThread[],
  dashboardUrl: string,
  postDeadline: number,
  report: SyncReport,
): Promise<void> {
  const keyed = threads.map(t => {
    const event = toEvent(t)
    return { thread: t, event, key: announcedKey(client.id, event) }
  })

  const baselineKey = `pos:baseline:${client.id}:${sourceName}`
  if (!(await exists(baselineKey))) {
    await markAll(keyed.map(k => k.key), ANNOUNCED_TTL_SECONDS)
    await markAll([baselineKey], BASELINE_TTL_SECONDS)
    report.baselined += keyed.length
    return
  }

  for (const k of keyed.filter(k => isRecent(k.thread.lastAt))) {
    if (Date.now() > postDeadline) {
      report.errors.push(`${sourceName}: time budget used, remaining leads wait for the next run`)
      break
    }
    if (!(await claim(k.key, PENDING_CLAIM_SECONDS))) continue
    try {
      const ai = await summarizeForSlack(k.event)
      await deliverPositive(k.event, client, dashboardUrl, ai, k.key)
    } catch (err) {
      await release(k.key).catch(() => {})
      report.errors.push(`Alert: ${err instanceof Error ? err.message : 'failed'}`)
      // Slack down or rate-limited: stop, the next run retries. A rejected
      // message (after the plain-text fallback) only skips this lead.
      if (!(err instanceof SlackError) || err.retryable) break
      continue
    }
    report.posted++
    await confirm(k.key, ANNOUNCED_TTL_SECONDS)
  }

  // Old replies are only recorded; expired keys must not resurface as "new".
  const unseen: string[] = []
  for (const k of keyed.filter(k => !isRecent(k.thread.lastAt))) if (!(await exists(k.key))) unseen.push(k.key)
  await markAll(unseen, ANNOUNCED_TTL_SECONDS)
}

/**
 * Runs the safety net for every client. With `register`, also (re)registers
 * each client's webhooks, which is idempotent: a client added since the last
 * "Connect" gets its webhooks, and Smartlead's positive-category list is kept
 * current. The daily Vercel cron registers; the frequent runs only post.
 *
 * Workspaces are read in parallel (Instantly is slow), then handled one at a
 * time so Slack stays under its one-message-per-second limit. The result is
 * stored for the admin alert-health panel.
 */
export async function syncPositiveReplies(origin: string, register = false): Promise<SyncReport[]> {
  if (!storeConfigured()) {
    throw new Error('Redis is not configured (KV_REST_API_URL / KV_REST_API_TOKEN): the positive-reply safety net needs it')
  }
  const canRegister = register && Boolean(process.env.ALERTS_WEBHOOK_SECRET?.trim()) && !/localhost|127\.0\.0\.1/.test(origin)
  const started = Date.now()

  return withFreshData(() => withMcpTimeout(MCP_TIMEOUT_MS, async () => {
    const clients = getClients()
    const postDeadline = started + POST_BUDGET_MS
    const fetched = clients.map(client => sources(client))

    const reports: SyncReport[] = []
    for (const [i, client] of clients.entries()) {
      reports.push(
        await syncClient(client, origin, fetched[i], postDeadline).catch((err): SyncReport => ({
          client: client.name,
          posted: 0,
          baselined: 0,
          errors: [redact(err instanceof Error ? err.message : 'failed')],
        })),
      )
    }

    if (canRegister) {
      const all: RegisterResult[] = []
      await Promise.all(
        clients.map(async (client, i) => {
          const results = await deadline(registerClientWebhooks(client, origin), REGISTER_DEADLINE_MS, 'registering webhooks').catch(
            (err): RegisterResult[] => [
              { client: client.name, platform: client.provider, created: [], existing: [], error: err instanceof Error ? err.message : 'failed' },
            ],
          )
          reports[i].webhooks = results.map(r => ({ ...r, error: r.error ? redact(r.error) : undefined }))
          all.push(...reports[i].webhooks!)
        }),
      )
      await recordRegister(all)
    }

    await recordSync({ at: new Date().toISOString(), durationMs: Date.now() - started, reports })
    return reports
  }))
}
