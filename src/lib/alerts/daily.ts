import { redact } from '../authorize'
import { getClients, type Client } from '../clients'
import { bounceRate, lastDays } from '../metrics'
import { fetchProviderData } from '../providers'
import { withMcpTimeout } from '../providers/mcp'
import { fetchHeyReach } from '../providers/heyreach'
import {
  instantlyDay,
  instantlyMailboxes,
  instantlyRepliesByMailbox,
  smartleadDay,
  smartleadMailboxes,
  smartleadReplyScan,
  smartleadCampaignDays,
  type CampaignDays,
  type DayTotals,
} from './platform'
import { context, divider, esc, header, section, type SlackMessage } from './slack'
import { setJson, storeConfigured } from './store'
import { signValue } from '../session'
import { randomBytes } from 'crypto'

/*
 * The daily Slack summary: yesterday's numbers for every client, plus
 * warning signs. "Yesterday" is the previous UTC calendar day, which is how
 * the platforms bucket their day-level stats.
 */

/** Warning thresholds. */
export const THRESHOLDS = {
  /** Mailbox warmup / reputation score, 0–100. */
  mailboxMinScore: 80,
  /** Lifetime bounce rate of an active campaign, once it has sent enough to judge. */
  bounceRatePct: 3,
  bounceMinSent: 200,
  /** Leads not yet contacted in an active campaign. */
  lowLeads: 100,
  /** Days a sending domain may go without any reply (human or out-of-office). */
  silentDays: 21,
}

const LIST_LIMIT = 6

export interface ClientReport {
  name: string
  platform: string
  day?: DayTotals
  untouched?: number
  /** Active campaigns and connected mailboxes. */
  campaigns?: number
  mailboxes?: number
  /** Each active campaign's numbers for the day, busiest first. */
  campaignRows?: CampaignRow[]
  linkedin?: { connections: number; accepted: number; replies: number }
  warnings: Warning[]
  error?: string
}

export interface CampaignRow {
  name: string
  day: DayTotals
  /** Untouched leads left in the campaign. */
  left: number
}

/** One warning sign: a short title, plus the mailboxes, domains or campaigns it concerns. */
export interface Warning {
  title: string
  items: string[]
}

const domainOf = (email: string) => email.split('@')[1]?.toLowerCase() ?? ''

/** Sending domains with no reply in the window. `mailboxes` are the ones that send; `replies` counts per mailbox. */
function silentDomains(mailboxes: string[], replies: (mailbox: string) => number): string[] {
  const byDomain = new Map<string, number>()
  for (const box of mailboxes) {
    const d = domainOf(box)
    if (d) byDomain.set(d, (byDomain.get(d) ?? 0) + replies(box))
  }
  return [...byDomain].filter(([, n]) => n === 0).map(([d]) => d).sort()
}

const ZERO_DAY: DayTotals = { sent: 0, replies: 0, outOfOffice: 0, bounces: 0, positive: 0 }

/**
 * Every active campaign with its numbers for the day (zeros when it sent
 * nothing), busiest first. Undefined when the per-campaign call failed, so a
 * failure never shows up as a row of made-up zeros.
 */
function campaignRows(
  active: { campaignId: string; campaignName: string; leads: number; contacted: number }[],
  byCampaign: CampaignDays | undefined,
): CampaignRow[] | undefined {
  if (!byCampaign) return undefined
  return active
    .map(a => ({ name: a.campaignName, day: byCampaign.get(a.campaignId) ?? ZERO_DAY, left: Math.max(a.leads - a.contacted, 0) }))
    .sort((x, y) => y.day.sent - x.day.sent || y.day.positive - x.day.positive || x.name.localeCompare(y.name))
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

function silentWarning(domains: string[]): Warning {
  return {
    title: `No reply or out-of-office in ${THRESHOLDS.silentDays} days on ${count(domains.length, 'sending domain')}`,
    items: domains,
  }
}

async function buildClientReport(client: Client, day: string, sinceIso: string): Promise<ClientReport> {
  const report: ClientReport = {
    name: client.name,
    platform: client.provider === 'smartlead' ? 'Smartlead' : 'Instantly',
    warnings: [],
  }
  try {
    const data = await fetchProviderData(client.provider, client.mcpUrl)
    const status = new Map(data.campaigns.map(c => [c.id, c.status]))
    const active = data.analytics.filter(a => status.get(a.campaignId) === 'active')
    report.untouched = active.reduce((s, a) => s + Math.max(a.leads - a.contacted, 0), 0)
    report.campaigns = active.length
    report.mailboxes = data.accounts.length

    // Did this workspace send at all in the silence window? If not, quiet domains are expected.
    const window = lastDays(data.daily, THRESHOLDS.silentDays, date => ({ date, sent: 0, replies: 0, positive: 0 }))
    const sentInWindow = window.reduce((s, d) => s + d.sent, 0)

    if (client.provider === 'smartlead') {
      const [totals, scan, boxes, byCampaign] = await Promise.all([
        smartleadDay(client.mcpUrl, day),
        smartleadReplyScan(client.mcpUrl, day, sinceIso),
        sentInWindow > 0 ? smartleadMailboxes(client.mcpUrl, active.map(a => a.campaignId)) : Promise.resolve([]),
        smartleadCampaignDays(client.mcpUrl, active.map(a => a.campaignId), day).catch(() => undefined),
      ])
      // Smartlead's day total counts out-of-office as replies; Instantly's does not.
      report.day = { ...totals, replies: Math.max(totals.replies - scan.outOfOfficeOnDay, 0), outOfOffice: scan.outOfOfficeOnDay }
      report.campaignRows = campaignRows(active, byCampaign)
      if (sentInWindow > 0) {
        const byEmail = new Map(boxes.map(b => [b.email, b.id]))
        const quiet = silentDomains(
          boxes.map(b => b.email),
          box => scan.byAccountId.get(byEmail.get(box) ?? -1) ?? 0,
        )
        if (quiet.length) report.warnings.push(silentWarning(quiet))
      }
    } else {
      const [{ byCampaign, ...totals }, replies, boxes] = await Promise.all([
        instantlyDay(client.mcpUrl, day),
        sentInWindow > 0 ? instantlyRepliesByMailbox(client.mcpUrl, sinceIso) : Promise.resolve(new Map<string, number>()),
        sentInWindow > 0 ? instantlyMailboxes(client.mcpUrl) : Promise.resolve([]),
      ])
      report.day = totals
      report.campaignRows = campaignRows(active, byCampaign)
      if (sentInWindow > 0) {
        const quiet = silentDomains(
          boxes.filter(b => b.active).map(b => b.email),
          box => replies.get(box) ?? 0,
        )
        if (quiet.length) report.warnings.push(silentWarning(quiet))
      }
    }

    const weak = data.accounts
      .filter(a => a.warmupScore !== undefined && a.warmupScore < THRESHOLDS.mailboxMinScore)
      .sort((a, b) => (a.warmupScore ?? 0) - (b.warmupScore ?? 0))
    if (weak.length) {
      report.warnings.push({
        title: `${count(weak.length, 'mailbox', 'mailboxes')} below ${THRESHOLDS.mailboxMinScore}% health`,
        items: weak.map(a => `${a.email} · ${a.warmupScore}%`),
      })
    }

    const bouncing = active.filter(
      a => a.sent >= THRESHOLDS.bounceMinSent && bounceRate(a.sent, a.bounces) >= THRESHOLDS.bounceRatePct,
    )
    if (bouncing.length) {
      report.warnings.push({
        title: `High bounce rate in ${count(bouncing.length, 'campaign')}`,
        items: bouncing.map(a => `${a.campaignName} · ${bounceRate(a.sent, a.bounces).toFixed(1)}% bounced`),
      })
    }

    const low = active.filter(a => a.leads - a.contacted < THRESHOLDS.lowLeads)
    if (low.length) {
      report.warnings.push({
        title: `Running low on leads in ${count(low.length, 'campaign')}`,
        items: low.map(a => `${a.campaignName} · ${fmt(Math.max(a.leads - a.contacted, 0))} left`),
      })
    }

    if (client.linkedinMcpUrl) {
      const li = await fetchHeyReach(client.linkedinMcpUrl).catch(() => null)
      const d = li?.daily.find(p => p.date === day)
      if (li) report.linkedin = { connections: d?.connectionsSent ?? 0, accepted: d?.connectionsAccepted ?? 0, replies: d?.replies ?? 0 }
    }
  } catch (err) {
    report.error = redact(err instanceof Error ? err.message : 'failed to load')
  }
  return report
}

const fmt = (n: number | undefined) => (n ?? 0).toLocaleString('en-US')

/* ── Slack layout ──────────────────────────────────────────────────────────
 * Numbers go in a section's two-column `fields` grid, one label and value per
 * cell, so they line up instead of wrapping as one long line. Each warning is
 * a bold title with its mailboxes, domains or campaigns listed one per line.
 */

type Field = { type: 'mrkdwn'; text: string }

const field = (label: string, value: string): Field => ({ type: 'mrkdwn', text: `*${label}*\n${value}` })

function metricFields(d: DayTotals | undefined, untouched: number | undefined): Field[] {
  return [
    field('Emails sent', fmt(d?.sent)),
    field('Replies', fmt(d?.replies)),
    field('Positive replies', fmt(d?.positive)),
    field('Out of office', fmt(d?.outOfOffice)),
    field('Bounces', fmt(d?.bounces)),
    field('Untouched leads', fmt(untouched)),
  ]
}

/** A section with a title line and up to 10 fields (Slack's limit). */
const fieldsSection = (text: string, fields: Field[]) => ({
  type: 'section',
  text: { type: 'mrkdwn', text: text.slice(0, 2900) },
  fields: fields.slice(0, 10),
})

function warningText(w: Warning): string {
  const lines = [`:warning: *${esc(w.title, 200)}*`, ...w.items.slice(0, LIST_LIMIT).map(i => `      •  ${esc(i, 150)}`)]
  if (w.items.length > LIST_LIMIT) lines.push(`      _…and ${w.items.length - LIST_LIMIT} more_`)
  return lines.join('\n')
}

/*
 * The per-client table is a monospace code block, so the columns line up in
 * Slack on desktop and mobile. Names are cut to fit; backticks are removed
 * so a name cannot close the code block.
 */
const NAME_WIDTH = 18
const TABLE_ROWS_PER_BLOCK = 30

function cell(text: string, width: number, right = true): string {
  const t = text.length > width ? `${text.slice(0, width - 1)}…` : text
  return right ? t.padStart(width) : t.padEnd(width)
}

const plainName = (name: string) => name.replace(/`/g, "'").replace(/\s+/g, ' ').trim()

function tableBlocks(title: string, head: string, rows: string[], legend: string): unknown[] {
  const out: unknown[] = []
  for (let i = 0; i < rows.length; i += TABLE_ROWS_PER_BLOCK) {
    const chunk = rows.slice(i, i + TABLE_ROWS_PER_BLOCK)
    out.push(section(`${i === 0 ? `${title}\n` : ''}\`\`\`${esc([head, ...chunk].join('\n'), 2800)}\`\`\``))
  }
  out.push(context(legend))
  return out
}

function clientTable(reports: ClientReport[]): unknown[] {
  const head = [cell('Client', NAME_WIDTH, false), cell('Sent', 7), cell('Rep', 5), cell('Pos', 5), cell('OOO', 5), cell('Bnc', 5), cell('Left', 8), '  Status'].join('')
  const rows = reports.map(r => {
    const status = r.error ? 'NOT LOADED' : r.warnings.length ? `${r.warnings.length} warning${r.warnings.length === 1 ? '' : 's'}` : 'OK'
    const nums = r.error
      ? [cell('–', 7), cell('–', 5), cell('–', 5), cell('–', 5), cell('–', 5), cell('–', 8)]
      : [cell(fmt(r.day?.sent), 7), cell(fmt(r.day?.replies), 5), cell(fmt(r.day?.positive), 5), cell(fmt(r.day?.outOfOffice), 5), cell(fmt(r.day?.bounces), 5), cell(fmt(r.untouched), 8)]
    return [cell(plainName(r.name), NAME_WIDTH, false), ...nums, `  ${status}`].join('')
  })
  return tableBlocks(
    '*By client*',
    head,
    rows,
    'Sent = emails sent · Rep = all replies · Pos = positive replies · OOO = out of office · Bnc = bounces · Left = untouched leads in active campaigns',
  )
}

const CAMPAIGN_WIDTH = 26
const CAMPAIGN_ROWS = 12

function campaignTable(r: ClientReport): unknown[] {
  const rows = r.campaignRows ?? []
  const head = [cell('Campaign', CAMPAIGN_WIDTH, false), cell('Sent', 7), cell('Rep', 5), cell('Pos', 5), cell('OOO', 5), cell('Bnc', 5), cell('Left', 8)].join('')
  const lines = rows.slice(0, CAMPAIGN_ROWS).map(c =>
    [
      cell(plainName(c.name), CAMPAIGN_WIDTH, false),
      cell(fmt(c.day.sent), 7),
      cell(fmt(c.day.replies), 5),
      cell(fmt(c.day.positive), 5),
      cell(fmt(c.day.outOfOffice), 5),
      cell(fmt(c.day.bounces), 5),
      cell(fmt(c.left), 8),
    ].join(''),
  )
  if (rows.length > CAMPAIGN_ROWS) lines.push(`…and ${rows.length - CAMPAIGN_ROWS} more active campaigns`)
  return [section(`*${esc(r.name, 150)}*  ·  _${r.platform}_\n\`\`\`${esc([head, ...lines].join('\n'), 2700)}\`\`\``)]
}

function linkedinTable(reports: ClientReport[]): unknown[] {
  const head = [cell('Client', NAME_WIDTH, false), cell('Invites', 9), cell('Accepted', 10), cell('Replies', 9)].join('')
  const rows = reports.map(r =>
    [cell(plainName(r.name), NAME_WIDTH, false), cell(fmt(r.linkedin?.connections), 9), cell(fmt(r.linkedin?.accepted), 10), cell(fmt(r.linkedin?.replies), 9)].join(''),
  )
  return tableBlocks('*LinkedIn*', head, rows, 'Connection invites sent, invites accepted and replies yesterday (HeyReach).')
}

const CLIENT_DEADLINE_MS = 240_000

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer after ${Math.round(ms / 1000)}s`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** What the summary image is drawn from: numbers and warning titles only, no addresses. */
export interface DailySnapshot {
  label: string
  totals: DayTotals & { untouched: number }
  clients: {
    name: string
    platform: string
    day?: DayTotals
    untouched?: number
    campaigns?: number
    mailboxes?: number
    linkedin?: ClientReport['linkedin']
    campaignRows?: CampaignRow[]
    warnings: string[]
    failed: boolean
  }[]
}

export const SNAPSHOT_TTL_SECONDS = 30 * 24 * 60 * 60
export const snapshotKey = (id: string) => `daily:snapshot:${id}`
export const snapshotSignature = (id: string) => signValue('daily-image', id)

/**
 * Saves the snapshot and returns a second Slack message showing it as an
 * image. Sent separately, so an image Slack cannot load never costs the text
 * summary. Undefined when there is no store or no public origin.
 */
async function chartMessage(snapshot: DailySnapshot, origin: string | undefined): Promise<SlackMessage | undefined> {
  if (!origin || !storeConfigured()) return undefined
  const id = randomBytes(12).toString('base64url')
  await setJson(snapshotKey(id), snapshot, SNAPSHOT_TTL_SECONDS)
  const url = `${origin}/api/alerts/daily/image?id=${id}&sig=${snapshotSignature(id)}`
  return {
    text: `Daily summary card for ${snapshot.label}`,
    blocks: [
      {
        type: 'image',
        image_url: url,
        alt_text: `Daily outbound summary for ${snapshot.label}: every client's numbers`,
        title: { type: 'plain_text', text: `Summary card · ${snapshot.label}`, emoji: true },
      },
    ],
  }
}

export async function buildDailySummary(
  now = new Date(),
  origin?: string,
): Promise<{ message: SlackMessage; chart?: SlackMessage; reports: ClientReport[] }> {
  const yesterday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1))
  const day = yesterday.toISOString().slice(0, 10)
  const since = new Date(now.getTime() - THRESHOLDS.silentDays * 86_400_000).toISOString()
  const label = yesterday.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })

  // Background job: Instantly can take ~35s per call, so allow 45s per call,
  // and give up on a client that still hangs rather than missing the whole summary.
  const reports = await withMcpTimeout(45_000, () =>
    Promise.all(
      getClients().map(c =>
        withTimeout(buildClientReport(c, day, since), CLIENT_DEADLINE_MS).catch(
          (err): ClientReport => ({
            name: c.name,
            platform: c.provider === 'smartlead' ? 'Smartlead' : 'Instantly',
            warnings: [],
            error: redact(err instanceof Error ? err.message : 'failed'),
          }),
        ),
      ),
    ),
  )

  const total = (k: keyof DayTotals) => reports.reduce((s, r) => s + (r.day?.[k] ?? 0), 0)
  const untouched = reports.reduce((s, r) => s + (r.untouched ?? 0), 0)
  const warningCount = reports.reduce((s, r) => s + r.warnings.length + (r.error ? 1 : 0), 0)

  const needsAttention = reports.filter(r => r.error || r.warnings.length)

  const blocks: unknown[] = [
    header(`:bar_chart: Daily outbound summary · ${label}`),
    fieldsSection(`*All clients* · ${count(reports.length, 'client')}`, [
      ...metricFields({ sent: total('sent'), replies: total('replies'), positive: total('positive'), outOfOffice: total('outOfOffice'), bounces: total('bounces') }, untouched),
      field(
        'Needs attention',
        needsAttention.length ? `:warning: ${needsAttention.length} of ${reports.length} clients` : ':white_check_mark: None',
      ),
    ]),
    divider,
    ...clientTable(reports),
  ]

  const withLinkedIn = reports.filter(r => r.linkedin && !r.error)
  if (withLinkedIn.length) blocks.push(...linkedinTable(withLinkedIn))

  const withCampaigns = reports.filter(r => !r.error && r.campaignRows?.length)
  if (withCampaigns.length) {
    blocks.push(divider, section('*By campaign* · yesterday, active campaigns only'))
    for (const r of withCampaigns) blocks.push(...campaignTable(r))
  }

  blocks.push(divider)
  if (needsAttention.length) {
    blocks.push(section(':rotating_light: *Needs attention*'))
    for (const r of needsAttention) {
      const body = r.error
        ? `*${esc(r.name, 150)}*  ·  _${r.platform}_\n:x: Could not load data: ${esc(r.error, 200)}`
        : `*${esc(r.name, 150)}*  ·  _${r.platform}_\n${r.warnings.map(warningText).join('\n\n')}`
      blocks.push(section(body.slice(0, 2900)))
    }
  } else {
    blocks.push(section(':white_check_mark: *No warning signs today.* Every client looks healthy.'))
  }

  // Slack allows 50 blocks per message: keep the closing note and fold the overflow.
  if (blocks.length > 48) {
    blocks.splice(47, blocks.length - 47, context('…more in the Control Panel: Slack shows up to 50 blocks per message.'))
  }

  blocks.push(
    context(
      `Warning signs: mailboxes under ${THRESHOLDS.mailboxMinScore}% · bounce ≥ ${THRESHOLDS.bounceRatePct}% (after ${THRESHOLDS.bounceMinSent} sends) · under ${THRESHOLDS.lowLeads} untouched leads in an active campaign · no reply on a sending domain for ${THRESHOLDS.silentDays} days. Untouched leads count active campaigns only.`,
    ),
  )

  const totals = { sent: total('sent'), replies: total('replies'), positive: total('positive'), outOfOffice: total('outOfOffice'), bounces: total('bounces'), untouched }
  const chart = await chartMessage(
    {
      label,
      totals,
      clients: reports.map(r => ({
        name: r.name,
        platform: r.platform,
        day: r.day,
        untouched: r.untouched,
        campaigns: r.campaigns,
        mailboxes: r.mailboxes,
        linkedin: r.linkedin,
        campaignRows: r.campaignRows?.slice(0, 5),
        warnings: r.warnings.map(w => w.title),
        failed: Boolean(r.error),
      })),
    },
    origin,
  ).catch(err => {
    console.error('Daily summary image skipped:', err instanceof Error ? err.message : err)
    return undefined
  })

  return {
    chart,
    message: { text: `Daily outbound summary for ${label}: ${fmt(total('sent'))} sent, ${fmt(total('positive'))} positive, ${warningCount} warnings`, blocks },
    reports,
  }
}
