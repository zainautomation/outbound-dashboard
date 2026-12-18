import { num, openMcpSession, parseToolJson } from '../providers/mcp'
import { extractApiKey } from '../providers/smartlead'

/*
 * The extra platform reads the daily summary needs beyond the dashboard sync:
 * one day's totals, out-of-office counts, and which sending domains have
 * received any reply recently.
 */

export interface DayTotals {
  sent: number
  replies: number
  outOfOffice: number
  bounces: number
  positive: number
}

/** Mailbox address → how many replies it received in the window. */
/** One campaign's numbers for the day, keyed by campaign id. */
export type CampaignDays = Map<string, DayTotals>

export type RepliesByMailbox = Map<string, number>

/* ── Instantly ───────────────────────────────────────────────────────────── */

interface InstantlyRangeAnalytics {
  campaign_id?: string
  emails_sent_count?: number
  reply_count?: number
  reply_count_automatic?: number
  bounced_count?: number
  total_opportunities?: number
}

interface InstantlyEmail {
  eaccount?: string
  timestamp_email?: string
}

export async function instantlyDay(mcpUrl: string, day: string): Promise<DayTotals & { byCampaign: CampaignDays }> {
  const session = await openMcpSession(mcpUrl, 'http')
  try {
    const rows = parseToolJson<InstantlyRangeAnalytics[]>(
      await session.call('get_campaign_analytics', { start_date: day, end_date: day }),
      'get_campaign_analytics',
    )
    const list = Array.isArray(rows) ? rows : []
    const sum = (k: keyof InstantlyRangeAnalytics) => list.reduce((s, r) => s + num(r[k]), 0)
    // The range call returns one row per campaign that had activity that day.
    const byCampaign: CampaignDays = new Map()
    for (const r of list) {
      if (!r.campaign_id) continue
      byCampaign.set(String(r.campaign_id), {
        sent: num(r.emails_sent_count),
        replies: num(r.reply_count),
        outOfOffice: num(r.reply_count_automatic),
        bounces: num(r.bounced_count),
        positive: num(r.total_opportunities),
      })
    }
    return {
      byCampaign,
      sent: sum('emails_sent_count'),
      replies: sum('reply_count'),
      // Instantly counts automatic replies (out-of-office and similar) separately.
      outOfOffice: sum('reply_count_automatic'),
      bounces: sum('bounced_count'),
      positive: sum('total_opportunities'),
    }
  } finally {
    session.close()
  }
}

/** Counts replies (human and automatic) per receiving mailbox since `sinceIso`. */
export async function instantlyRepliesByMailbox(mcpUrl: string, sinceIso: string): Promise<RepliesByMailbox> {
  const session = await openMcpSession(mcpUrl, 'http')
  const counts: RepliesByMailbox = new Map()
  try {
    let after: string | undefined
    for (let page = 0; page < 15; page++) {
      const res = parseToolJson<{ items?: InstantlyEmail[]; next_starting_after?: string }>(
        await session.call('list_emails', { email_type: 'received', limit: 100, ...(after ? { starting_after: after } : {}) }),
        'list_emails',
      )
      const items = res.items ?? []
      let older = false
      for (const e of items) {
        if ((e.timestamp_email ?? '') < sinceIso) {
          older = true
          continue
        }
        const box = e.eaccount?.toLowerCase()
        if (box) counts.set(box, (counts.get(box) ?? 0) + 1)
      }
      after = res.next_starting_after
      if (older || !after || items.length === 0) break
    }
    return counts
  } finally {
    session.close()
  }
}

interface InstantlyAccountRow {
  email: string
  status?: number
}

/** Instantly mailboxes; status 1 means active (sending allowed). */
export async function instantlyMailboxes(mcpUrl: string): Promise<{ email: string; active: boolean }[]> {
  const session = await openMcpSession(mcpUrl, 'http')
  try {
    const all: InstantlyAccountRow[] = []
    let after: string | undefined
    for (let page = 0; page < 20; page++) {
      const res = parseToolJson<{ items?: InstantlyAccountRow[]; next_starting_after?: string }>(
        await session.call('list_accounts', { limit: 100, ...(after ? { starting_after: after } : {}) }),
        'list_accounts',
      )
      all.push(...(res.items ?? []))
      after = res.next_starting_after
      if (!after || (res.items ?? []).length === 0) break
    }
    return all.map(a => ({ email: a.email.toLowerCase(), active: a.status === 1 }))
  } finally {
    session.close()
  }
}

/* ── Smartlead ───────────────────────────────────────────────────────────── */

interface SmartleadDayWise {
  data?: { day_wise_stats?: { email_engagement_metrics?: Record<string, number | string> }[] }
}

interface SmartleadInboxReply {
  email_account_id?: number
  last_reply_time?: string
  lead_category_id?: number | null
}

interface SmartleadCategory {
  id: number
  name: string
  sentiment_type?: string
}

const SMARTLEAD_PAGE = 20

export interface SmartleadReplyScan {
  /** Out-of-office replies received on `day`. */
  outOfOfficeOnDay: number
  /** Mailbox id → replies received since the window start. */
  byAccountId: Map<number, number>
}

export async function smartleadDay(mcpUrl: string, day: string): Promise<Omit<DayTotals, 'outOfOffice'>> {
  const apiKey = extractApiKey(mcpUrl)
  if (!apiKey) throw new Error('Smartlead MCP URL is missing an API key')
  const session = await openMcpSession(mcpUrl, 'sse')
  try {
    const call = async <T>(tool: string, args: Record<string, unknown>) =>
      parseToolJson<T>(await session.call(tool, { ...args, smartlead_user_api_key: apiKey }), tool)
    const range = { start_date: day, end_date: day }
    const [overall, positive] = await Promise.all([
      call<SmartleadDayWise>('get_day_wise_overall_stats', range),
      call<SmartleadDayWise>('get_day_wise_positive_reply_stats', range).catch(() => ({}) as SmartleadDayWise),
    ])
    const m = overall.data?.day_wise_stats?.[0]?.email_engagement_metrics ?? {}
    return {
      sent: num(m.sent),
      replies: num(m.replied),
      bounces: num(m.bounced),
      positive: num(positive.data?.day_wise_stats?.[0]?.email_engagement_metrics?.positive_replied),
    }
  } finally {
    session.close()
  }
}

interface SmartleadCampaignDay {
  sent_count?: string | number
  reply_count?: string | number
  bounce_count?: string | number
  positive_reply_count?: string | number
  total_reply_count?: string | number
  non_ooo_reply_count?: string | number
}

/**
 * One day's numbers for each listed campaign. Smartlead has no per-campaign
 * out-of-office count, so it is all replies minus the non-OOO ones. A campaign
 * whose call fails is left out rather than shown as zeros.
 */
export async function smartleadCampaignDays(mcpUrl: string, campaignIds: string[], day: string): Promise<CampaignDays> {
  const out: CampaignDays = new Map()
  if (!campaignIds.length) return out
  const apiKey = extractApiKey(mcpUrl)
  if (!apiKey) throw new Error('Smartlead MCP URL is missing an API key')
  const session = await openMcpSession(mcpUrl, 'sse')
  try {
    const call = async (tool: string, id: string) =>
      parseToolJson<SmartleadCampaignDay>(
        await session.call(tool, { campaign_id: Number(id), start_date: day, end_date: day, smartlead_user_api_key: apiKey }),
        tool,
      )
    for (let i = 0; i < campaignIds.length; i += 4) {
      await Promise.all(
        campaignIds.slice(i, i + 4).map(async id => {
          const [top, detail] = await Promise.all([
            call('get_campaign_top_level_analytics_by_date', id),
            call('get_campaign_analytics_by_date', id).catch(() => ({}) as SmartleadCampaignDay),
          ])
          out.set(id, {
            sent: num(top.sent_count),
            // Human replies only (out-of-office has its own column), as for Instantly.
            replies: detail.non_ooo_reply_count !== undefined ? num(detail.non_ooo_reply_count) : num(top.reply_count),
            bounces: num(top.bounce_count),
            positive: num(top.positive_reply_count),
            outOfOffice: Math.max(num(detail.total_reply_count) - num(detail.non_ooo_reply_count), 0),
          })
        }).map(p => p.catch(() => undefined)),
      )
    }
  } finally {
    session.close()
  }
  return out
}

/**
 * Walks the master inbox newest-first back to `sinceIso`: counts
 * out-of-office replies on `day`, and replies per receiving mailbox.
 */
export async function smartleadReplyScan(mcpUrl: string, day: string, sinceIso: string): Promise<SmartleadReplyScan> {
  const apiKey = extractApiKey(mcpUrl)
  if (!apiKey) throw new Error('Smartlead MCP URL is missing an API key')
  const session = await openMcpSession(mcpUrl, 'sse')
  try {
    const call = async <T>(tool: string, args: Record<string, unknown> = {}) =>
      parseToolJson<T>(await session.call(tool, { ...args, smartlead_user_api_key: apiKey }), tool)

    const categories = await call<SmartleadCategory[]>('get_lead_categories').catch(() => [] as SmartleadCategory[])
    const ooo = new Set((Array.isArray(categories) ? categories : []).filter(c => /out\s*of\s*office/i.test(c.name)).map(c => c.id))

    const result: SmartleadReplyScan = { outOfOfficeOnDay: 0, byAccountId: new Map() }
    for (let page = 0; page < 25; page++) {
      const res = await call<{ items?: SmartleadInboxReply[] }>('fetch_master_inbox_replies', {
        offset: page * SMARTLEAD_PAGE,
        limit: SMARTLEAD_PAGE,
      })
      const items = res.items ?? []
      let older = false
      for (const r of items) {
        const at = r.last_reply_time ?? ''
        if (at < sinceIso) {
          older = true
          continue
        }
        if (r.email_account_id) result.byAccountId.set(r.email_account_id, (result.byAccountId.get(r.email_account_id) ?? 0) + 1)
        if (at.slice(0, 10) === day && r.lead_category_id && ooo.has(r.lead_category_id)) result.outOfOfficeOnDay++
      }
      if (older || items.length < SMARTLEAD_PAGE) break
    }
    return result
  } finally {
    session.close()
  }
}

interface SmartleadCampaignMailbox {
  id: number
  from_email?: string
}

/**
 * Mailboxes attached to the given (active) campaigns. The account list's own
 * campaign_count is always 0, so the campaigns are asked directly.
 */
export async function smartleadMailboxes(mcpUrl: string, campaignIds: string[]): Promise<{ id: number; email: string }[]> {
  const apiKey = extractApiKey(mcpUrl)
  if (!apiKey) throw new Error('Smartlead MCP URL is missing an API key')
  const session = await openMcpSession(mcpUrl, 'sse')
  try {
    const byId = new Map<number, string>()
    for (const id of campaignIds) {
      const list = parseToolJson<SmartleadCampaignMailbox[]>(
        await session.call('get_campaign_email_accounts', { campaign_id: Number(id), smartlead_user_api_key: apiKey }),
        'get_campaign_email_accounts',
      )
      for (const m of Array.isArray(list) ? list : []) if (m.from_email) byId.set(m.id, m.from_email.toLowerCase())
    }
    return [...byId].map(([id, email]) => ({ id, email }))
  } finally {
    session.close()
  }
}
