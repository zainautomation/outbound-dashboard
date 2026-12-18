import { isTransient, num, openMcpSession, parseToolJson } from './mcp'
import { getJson, setJson } from '../alerts/store'
import type { Campaign, CampaignAnalytics, CampaignStatus, DailyPoint, EmailAccount, ProviderData } from '../types'

interface SmartleadCampaign {
  id: number
  name: string
  status: string
  created_at?: string
}

/** Smartlead's by-date analytics accept at most 30 days per call. */
const WINDOW_DAYS = 30
/** Older campaigns than this fall back to the all-replies count. */
const MAX_WINDOWS = 24
/** A window that ended this many days ago is final, so its count is kept. */
const SETTLED_DAYS = 3
const WINDOW_TTL_SECONDS = 60 * 24 * 60 * 60

/**
 * Lifetime replies without out-of-office auto-replies, to match Instantly's
 * reply_count. Sums 30-day windows from the campaign's creation; settled
 * windows are cached, so after the first run it is one call per campaign.
 * Undefined when Smartlead does not return the split or the campaign is too old.
 */
async function humanReplies(
  call: <T>(tool: string, args?: Record<string, unknown>) => Promise<T>,
  campaign: SmartleadCampaign,
): Promise<number | undefined> {
  const created = campaign.created_at ? new Date(campaign.created_at) : null
  if (!created || Number.isNaN(created.getTime())) return undefined
  const today = new Date()
  const first = new Date(Date.UTC(created.getUTCFullYear(), created.getUTCMonth(), created.getUTCDate()))
  const windows: { start: Date; end: Date }[] = []
  for (let start = first; start <= today; ) {
    const end = new Date(start.getTime() + (WINDOW_DAYS - 1) * 86_400_000)
    windows.push({ start, end: end > today ? today : end })
    start = new Date(end.getTime() + 86_400_000)
  }
  if (windows.length > MAX_WINDOWS) return undefined

  let total = 0
  for (const w of windows) {
    const settled = today.getTime() - w.end.getTime() > SETTLED_DAYS * 86_400_000
    const key = `sl:nonooo:${campaign.id}:${isoDay(w.start)}`
    const cached = settled ? await getJson<number>(key).catch(() => null) : null
    if (typeof cached === 'number') {
      total += cached
      continue
    }
    const r = await call<SmartleadRangeAnalytics>('get_campaign_analytics_by_date', {
      campaign_id: campaign.id,
      start_date: isoDay(w.start),
      end_date: isoDay(w.end),
    })
    if (r?.non_ooo_reply_count === undefined || r.non_ooo_reply_count === null) return undefined
    const n = num(r.non_ooo_reply_count)
    total += n
    if (settled) await setJson(key, n, WINDOW_TTL_SECONDS).catch(() => {})
  }
  return total
}

/** Counts come back as strings from this API. */
interface SmartleadAnalytics {
  id: number
  name: string
  sent_count?: string | number
  /** Distinct leads emailed at least once. */
  unique_sent_count?: string | number
  reply_count?: string | number
  bounce_count?: string | number
  /** Emails sent plus emails still drafted — NOT the number of leads. */
  total_count?: string | number
  /** Lead counts (total, not started, …), interested leads and revenue. */
  campaign_lead_stats?: {
    total?: string | number
    notStarted?: string | number
    interested?: string | number
    revenue?: string | number
  }
}

/** One campaign over a date range; replies split into all and non-out-of-office. */
interface SmartleadRangeAnalytics {
  total_reply_count?: string | number
  non_ooo_reply_count?: string | number
}

/** The list response also carries SMTP/IMAP passwords — only these fields are ever read. */
interface SmartleadAccount {
  id: number
  from_email?: string
  username?: string
  warmup_details?: { status?: string; warmup_reputation?: string | number } | null
}

/**
 * The Smartlead MCP server wants its key as a named argument. The configured
 * URL may carry it either as `?smartlead_user_api_key=KEY` or as a bare
 * `?KEY` query string, and the bare form is not forwarded to tool calls — so
 * pull it out of the URL and pass it explicitly on every call.
 */
export function extractApiKey(mcpUrl: string): string | null {
  const query = mcpUrl.split('?')[1]
  if (!query) return null
  const named = new URLSearchParams(query).get('smartlead_user_api_key')
  if (named) return named
  return query.includes('=') ? null : decodeURIComponent(query)
}

interface SmartleadDayWise {
  data?: {
    day_wise_stats?: {
      date?: string
      email_engagement_metrics?: { sent?: number | string; replied?: number | string; positive_replied?: number | string }
    }[]
  }
}

/** Day-level history window for the activity charts. */
const DAILY_DAYS = 90

const isoDay = (d: Date) => d.toISOString().slice(0, 10)

/**
 * Smartlead labels days "26 Oct" with no year, one entry per day from
 * start_date — so dates are assigned by position, not parsed.
 */
async function fetchDaily(
  call: <T>(tool: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<DailyPoint[]> {
  const end = new Date()
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - (DAILY_DAYS - 1)))
  const range = { start_date: isoDay(start), end_date: isoDay(end) }

  const [overall, positive] = await Promise.all([
    call<SmartleadDayWise>('get_day_wise_overall_stats', range),
    call<SmartleadDayWise>('get_day_wise_positive_reply_stats', range).catch(() => ({}) as SmartleadDayWise),
  ])
  const positives = positive.data?.day_wise_stats ?? []

  return (overall.data?.day_wise_stats ?? []).map((day, i) => {
    const date = new Date(start)
    date.setUTCDate(start.getUTCDate() + i)
    return {
      date: isoDay(date),
      sent: num(day.email_engagement_metrics?.sent),
      replies: num(day.email_engagement_metrics?.replied),
      positive: num(positives[i]?.email_engagement_metrics?.positive_replied),
    }
  })
}

/** Smartlead statuses: ACTIVE, PAUSED, COMPLETED, DRAFTED, STOPPED. */
function toStatus(raw: string | undefined): CampaignStatus {
  switch (raw?.toUpperCase()) {
    case 'ACTIVE':
      return 'active'
    case 'PAUSED':
      return 'paused'
    case 'COMPLETED':
    case 'STOPPED':
      return 'completed'
    case 'DRAFTED':
      return 'draft'
    default:
      return 'error'
  }
}

/** Smartlead has no 0–100 warmup score, so use inbox placement as the analogue. */
/** "100%" → 100. The account list carries this, so no per-account warmup calls are needed. */
function warmupScore(acc: SmartleadAccount): number | undefined {
  const raw = acc.warmup_details?.warmup_reputation
  if (raw === undefined || raw === null || raw === '') return undefined
  const n = parseFloat(String(raw))
  return Number.isFinite(n) ? Math.round(n) : undefined
}

/** get_email_accounts pages at 100. */
const ACCOUNT_PAGE = 100

/** Per-campaign analytics calls run in batches. */
const BATCH_SIZE = 8

async function inBatches<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    results.push(...(await Promise.all(items.slice(i, i + BATCH_SIZE).map(fn))))
  }
  return results
}

async function listAccounts(
  call: <T>(tool: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<SmartleadAccount[]> {
  const all: SmartleadAccount[] = []
  const seen = new Set<string>()
  for (let page = 0; page < 20; page++) {
    const batch = await call<SmartleadAccount[]>('get_email_accounts', { offset: page * ACCOUNT_PAGE, limit: ACCOUNT_PAGE })
    const list = Array.isArray(batch) ? batch : []
    // If the server ignores `offset`, the same page comes back: stop instead of counting it 20 times.
    const fresh = list.filter(a => !seen.has(String(a.id)))
    for (const a of fresh) seen.add(String(a.id))
    all.push(...fresh)
    if (list.length < ACCOUNT_PAGE || fresh.length === 0) break
  }
  return all
}

export async function fetchSmartlead(mcpUrl: string): Promise<ProviderData> {
  const apiKey = extractApiKey(mcpUrl)
  if (!apiKey) {
    throw new Error('Smartlead MCP URL is missing an API key')
  }

  const session = await openMcpSession(mcpUrl, 'sse')

  try {
    const call = async <T>(tool: string, args: Record<string, unknown> = {}) =>
      parseToolJson<T>(await session.call(tool, { ...args, smartlead_user_api_key: apiKey }), tool)

    const [rawCampaigns, rawAccounts, daily] = await Promise.all([
      call<SmartleadCampaign[]>('get_campaigns'),
      listAccounts(call),
      // Charts are a bonus; a failure here must not blank the workspace.
      fetchDaily(call).catch(() => [] as DailyPoint[]),
    ])

    const campaignList = Array.isArray(rawCampaigns) ? rawCampaigns : []
    const accountList = Array.isArray(rawAccounts) ? rawAccounts : []

    // get_campaigns' order is the order Smartlead shows; analytics follow it.
    const campaigns: Campaign[] = campaignList.map(c => {
      const status = toStatus(c.status)
      return { id: String(c.id), name: c.name, status, active: status === 'active', createdAt: c.created_at }
    })

    // Aggregate stats are only available one campaign at a time.
    const analytics: CampaignAnalytics[] = (
      await inBatches(campaignList, async c => {
        try {
          const a = await call<SmartleadAnalytics>('get_campaign_analytics', { campaign_id: c.id })
          // total_count is emails sent + drafted, not leads: count leads from the
          // lead stats, and "contacted" as every lead that has left "not started".
          const stats = a.campaign_lead_stats
          const leads = stats?.total !== undefined ? num(stats.total) : num(a.unique_sent_count)
          const contacted = stats?.total !== undefined ? Math.max(leads - num(stats.notStarted), 0) : num(a.unique_sent_count)
          // reply_count includes out-of-office replies; Instantly's does not.
          const allReplies = num(a.reply_count)
          const replies = allReplies > 0 ? ((await humanReplies(call, c).catch(err => (isTransient(err) ? Promise.reject(err) : undefined))) ?? allReplies) : 0
          return {
            campaignId: String(c.id),
            campaignName: a.name ?? c.name,
            leads,
            contacted,
            sent: num(a.sent_count),
            replies,
            positiveReplies: num(a.campaign_lead_stats?.interested),
            bounces: num(a.bounce_count),
            opportunityValue: num(a.campaign_lead_stats?.revenue),
          }
        } catch (err) {
          // Rate limit / timeout (after retries): fail the whole read, so the
          // cache serves the last complete numbers instead of silently low totals.
          if (isTransient(err)) throw err
          // A campaign the platform refuses outright should not blank the workspace.
          return null
        }
      })
    ).filter((a): a is CampaignAnalytics => a !== null)

    const accounts: EmailAccount[] = accountList.map(acc => ({
      email: acc.from_email ?? acc.username ?? String(acc.id),
      warmupScore: warmupScore(acc),
    }))

    // Smartlead's MCP surface has no unread-inbox count.
    return { campaigns, analytics, accounts, daily }
  } finally {
    session.close()
  }
}
