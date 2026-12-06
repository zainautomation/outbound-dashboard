import { createHmac, timingSafeEqual } from 'crypto'
import { htmlToText, stripQuoted } from '../text'
import { context, esc, section, type SlackMessage } from './slack'

/*
 * Real-time positive-reply alerts. Each platform calls
 * /api/webhooks/{provider}?client={id}&token={token} when a lead turns
 * positive; the token is an HMAC of provider + client under
 * ALERTS_WEBHOOK_SECRET, so a URL can't be forged or reused for another client.
 */

export type WebhookProvider = 'instantly' | 'smartlead' | 'heyreach'

export function isWebhookProvider(v: string): v is WebhookProvider {
  return v === 'instantly' || v === 'smartlead' || v === 'heyreach'
}

function secret(): string {
  const s = process.env.ALERTS_WEBHOOK_SECRET?.trim()
  if (!s) throw new Error('ALERTS_WEBHOOK_SECRET is not set')
  return s
}

export function webhookToken(provider: WebhookProvider, clientId: string): string {
  return createHmac('sha256', secret()).update(`${provider}:${clientId}`).digest('base64url').slice(0, 32)
}

export function verifyWebhookToken(provider: WebhookProvider, clientId: string, token: string | null): boolean {
  if (!token) return false
  const expected = Buffer.from(webhookToken(provider, clientId))
  const given = Buffer.from(token)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export function webhookUrl(origin: string, provider: WebhookProvider, clientId: string): string {
  return `${origin}/api/webhooks/${provider}?client=${encodeURIComponent(clientId)}&token=${webhookToken(provider, clientId)}`
}

/* ── Payload extraction ──────────────────────────────────────────────────── */

type Json = Record<string, unknown>

/** First non-empty string found under any of `keys`, searching nested objects breadth-first. */
function pick(payload: unknown, keys: string[], maxDepth = 4): string | undefined {
  const wanted = new Set(keys.map(k => k.toLowerCase()))
  let level: unknown[] = [payload]
  for (let depth = 0; depth <= maxDepth && level.length; depth++) {
    const next: unknown[] = []
    for (const node of level) {
      if (!node || typeof node !== 'object') continue
      for (const [k, v] of Object.entries(node as Json)) {
        if (wanted.has(k.toLowerCase()) && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim()
        if (v && typeof v === 'object') next.push(v)
      }
    }
    level = next
  }
  return undefined
}

export interface PositiveEvent {
  /** Stable key for de-duplicating platform retries. */
  key: string
  lead: string
  email?: string
  company?: string
  title?: string
  campaign?: string
  label: string
  channel: 'email' | 'linkedin'
  reply?: string
}

const INSTANTLY_LABELS: Record<string, string> = {
  lead_interested: 'Interested',
  lead_meeting_booked: 'Meeting booked',
  lead_meeting_completed: 'Meeting completed',
  lead_closed: 'Closed',
  custom_label_any_positive: 'Positive',
}

/** Turns a platform webhook payload into a positive-reply event, or null when it isn't one. */
export function parsePositive(provider: WebhookProvider, body: Json): PositiveEvent | null {
  const first = pick(body, ['first_name', 'firstName', 'lead_first_name'])
  const last = pick(body, ['last_name', 'lastName', 'lead_last_name'])
  const email = pick(body, ['lead_email', 'email', 'email_address', 'emailAddress', 'to_email'])
  const company = pick(body, ['company_name', 'companyName', 'company'])
  const title = pick(body, ['job_title', 'jobTitle', 'position', 'headline'])
  const nested = (key: string) => (body[key] && typeof body[key] === 'object' ? (body[key] as Json) : undefined)
  // HeyReach nests the campaign as { campaign: { name } }; a bare "name" elsewhere could be anything.
  const campaign = pick(body, ['campaign_name', 'campaignName']) ?? pick(nested('campaign'), ['name'], 0)
  const lead = [first, last].filter(Boolean).join(' ') || email || 'A lead'

  if (provider === 'instantly') {
    const type = String(body.event_type ?? '')
    const label = INSTANTLY_LABELS[type]
    if (!label) return null
    const raw = pick(body, ['reply_text', 'reply_html', 'reply_text_snippet', 'body'])
    return {
      key: `instantly:${type}:${email ?? lead}:${campaign ?? ''}`,
      lead,
      email,
      company,
      title,
      campaign,
      label,
      channel: 'email',
      reply: raw ? stripQuoted(raw.includes('<') ? htmlToText(raw) : raw) : undefined,
    }
  }

  if (provider === 'smartlead') {
    const type = String(body.event_type ?? body.eventType ?? '')
    if (type && type !== 'LEAD_CATEGORY_UPDATED') return null
    const label =
      pick(body, ['new_name', 'category_name', 'lead_category_name']) ??
      pick(nested('lead_category'), ['name', 'new_name'], 0) ??
      (typeof body.lead_category === 'string' ? body.lead_category : undefined) ??
      'Positive'
    const raw = pick(body, ['email_body', 'reply_message', 'reply', 'message'])
    return {
      key: `smartlead:${email ?? lead}:${label}:${campaign ?? ''}`,
      lead,
      email,
      company,
      title,
      campaign,
      label,
      channel: 'email',
      reply: raw ? stripQuoted(raw.includes('<') ? htmlToText(raw) : raw) : undefined,
    }
  }

  // HeyReach: the webhook is registered for LEAD_AUTO_TAGGED_INTERESTED only.
  const messages = Array.isArray(body.recent_messages) ? (body.recent_messages as Json[]) : []
  const lastReply = [...messages].reverse().find(m => m.is_reply === true || m.isReply === true)
  const reply = (lastReply && pick(lastReply, ['message', 'body', 'text'])) ?? pick(body, ['message', 'last_message', 'body'])
  return {
    key: `heyreach:${pick(body, ['profile_url', 'profileUrl', 'linkedin_id']) ?? lead}:interested`,
    lead,
    email,
    company,
    title,
    campaign,
    label: 'Interested',
    channel: 'linkedin',
    reply: reply?.trim(),
  }
}

/* ── De-duplication ──────────────────────────────────────────────────────── */

const recent = new Map<string, number>()
const DEDUPE_MS = 15 * 60_000

/** True the first time a key is seen within the window (platforms retry deliveries). */
export function firstDelivery(key: string): boolean {
  const now = Date.now()
  for (const [k, at] of recent) if (now - at > DEDUPE_MS) recent.delete(k)
  if (recent.has(key)) return false
  recent.set(key, now)
  return true
}

/* ── Slack message ───────────────────────────────────────────────────────── */

export function positiveMessage(ev: PositiveEvent, clientName: string, dashboardUrl: string): SlackMessage {
  const who = [esc(ev.lead), ev.title && esc(ev.title), ev.company && esc(ev.company)].filter(Boolean).join(' · ')
  const quote = ev.reply
    ? ev.reply
        .slice(0, 600)
        .split('\n')
        .filter(l => l.trim())
        .map(l => `> ${esc(l)}`)
        .join('\n')
    : ''
  return {
    text: `Positive reply for ${clientName}: ${ev.lead}${ev.company ? ` (${ev.company})` : ''}`,
    blocks: [
      section(`:tada: *Positive reply · ${esc(clientName)}*\n*${who}*${ev.email ? `\n${esc(ev.email)}` : ''}`),
      ...(quote ? [section(quote)] : []),
      context(
        [
          `${ev.channel === 'linkedin' ? 'LinkedIn' : 'Email'} · ${esc(ev.label)}`,
          ev.campaign && `Campaign: ${esc(ev.campaign)}`,
          `<${dashboardUrl}|Open in Control Panel>`,
        ]
          .filter(Boolean)
          .join('  ·  '),
      ),
    ],
  }
}
