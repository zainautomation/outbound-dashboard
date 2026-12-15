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
  type DayTotals,
} from './platform'
import { context, divider, esc, header, section, type SlackMessage } from './slack'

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
  linkedin?: { connections: number; accepted: number; replies: number }
  warnings: Warning[]
  error?: string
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

    // Did this workspace send at all in the silence window? If not, quiet domains are expected.
    const window = lastDays(data.daily, THRESHOLDS.silentDays, date => ({ date, sent: 0, replies: 0, positive: 0 }))
    const sentInWindow = window.reduce((s, d) => s + d.sent, 0)

    if (client.provider === 'smartlead') {
      const [totals, scan, boxes] = await Promise.all([
        smartleadDay(client.mcpUrl, day),
        smartleadReplyScan(client.mcpUrl, day, sinceIso),
        sentInWindow > 0 ? smartleadMailboxes(client.mcpUrl, active.map(a => a.campaignId)) : Promise.resolve([]),
      ])
      report.day = { ...totals, outOfOffice: scan.outOfOfficeOnDay }
      if (sentInWindow > 0) {
        const byEmail = new Map(boxes.map(b => [b.email, b.id]))
        const quiet = silentDomains(
          boxes.map(b => b.email),
          box => scan.byAccountId.get(byEmail.get(box) ?? -1) ?? 0,
        )
        if (quiet.length) report.warnings.push(silentWarning(quiet))
      }
    } else {
      const [totals, replies, boxes] = await Promise.all([
        instantlyDay(client.mcpUrl, day),
        sentInWindow > 0 ? instantlyRepliesByMailbox(client.mcpUrl, sinceIso) : Promise.resolve(new Map<string, number>()),
        sentInWindow > 0 ? instantlyMailboxes(client.mcpUrl) : Promise.resolve([]),
      ])
      report.day = totals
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

export async function buildDailySummary(now = new Date()): Promise<{ message: SlackMessage; reports: ClientReport[] }> {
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

  const attention = reports.filter(r => r.error || r.warnings.length).length

  const blocks: unknown[] = [
    header(`:bar_chart: Daily outbound summary · ${label}`),
    fieldsSection(
      `*All clients* · ${count(reports.length, 'client')}`,
      [
        ...metricFields({ sent: total('sent'), replies: total('replies'), positive: total('positive'), outOfOffice: total('outOfOffice'), bounces: total('bounces') }, untouched),
        field('Needs attention', attention ? `:warning: ${attention} of ${reports.length} clients` : ':white_check_mark: None'),
      ],
    ),
    divider,
  ]

  /** Each client's first block, to count how many fit when the message is cut short. */
  const clientBlocks: unknown[] = []
  for (const r of reports) {
    const status = r.error
      ? ':x: Could not load'
      : r.warnings.length
        ? `:warning: ${count(r.warnings.length, 'warning')}`
        : ':white_check_mark: All good'
    const title = `*${esc(r.name, 150)}*  ·  _${r.platform}_  ·  ${status}`
    if (r.error) {
      blocks.push(section(`${title}\n${esc(r.error, 200)}`))
      clientBlocks.push(blocks[blocks.length - 1])
    } else {
      const fields = metricFields(r.day, r.untouched)
      if (r.linkedin) {
        fields.push(
          field('LinkedIn', `${fmt(r.linkedin.connections)} invites · ${fmt(r.linkedin.accepted)} accepted · ${fmt(r.linkedin.replies)} replies`),
        )
      }
      blocks.push(fieldsSection(title, fields))
      clientBlocks.push(blocks[blocks.length - 1])
      if (r.warnings.length) blocks.push(section(r.warnings.map(warningText).join('\n\n').slice(0, 2900)))
    }
    blocks.push(divider)
  }
  if (blocks[blocks.length - 1] === divider) blocks.pop()

  // Slack allows 50 blocks per message: keep the closing note and fold the overflow.
  if (blocks.length > 48) {
    const shown = new Set(blocks.slice(0, 47))
    const hidden = reports.length - reports.filter((_, i) => shown.has(clientBlocks[i])).length
    blocks.splice(47, blocks.length - 47, context(`…and ${count(hidden, 'more client')}; see the Control Panel.`))
  }

  blocks.push(
    context(
      `Warning signs: mailboxes under ${THRESHOLDS.mailboxMinScore}% · bounce ≥ ${THRESHOLDS.bounceRatePct}% (after ${THRESHOLDS.bounceMinSent} sends) · under ${THRESHOLDS.lowLeads} untouched leads in an active campaign · no reply on a sending domain for ${THRESHOLDS.silentDays} days. Untouched leads count active campaigns only.`,
    ),
  )

  return {
    message: { text: `Daily outbound summary for ${label}: ${fmt(total('sent'))} sent, ${fmt(total('positive'))} positive, ${warningCount} warnings`, blocks },
    reports,
  }
}
