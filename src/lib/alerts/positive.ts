import { createHmac, timingSafeEqual } from 'crypto'
import { htmlToText, stripQuoted } from '../text'
import { context, esc, section, type SlackMessage } from './slack'
import type { AlertSummary } from './ai-summary'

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

/**
 * The address platforms and Slack should use for this app. APP_URL pins it;
 * otherwise production uses Vercel's production domain, so the setup button,
 * the daily cron and the 30-minute sync all register the same URL instead of
 * whichever host each request arrived on (which rewrote the webhooks each run).
 */
export function publicOrigin(requestOrigin: string): string {
  const pinned = process.env.APP_URL?.trim().replace(/\/$/, '')
  if (pinned) return pinned
  const production = process.env.VERCEL_ENV === 'production' ? process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() : undefined
  return production ? `https://${production.replace(/^https?:\/\//, '').replace(/\/$/, '')}` : requestOrigin
}

export function webhookUrl(origin: string, provider: WebhookProvider, clientId: string): string {
  return `${origin}/api/webhooks/${provider}?client=${encodeURIComponent(clientId)}&token=${webhookToken(provider, clientId)}`
}

/* ── Payload extraction ──────────────────────────────────────────────────── */

type Json = Record<string, unknown>

/**
 * First non-empty string found under `keys`, searching nested objects
 * breadth-first. Within a level, earlier keys win: `lead_email` must beat
 * `to_email`, which on a reply is our own mailbox.
 */
function pick(payload: unknown, keys: string[], maxDepth = 4): string | undefined {
  const wanted = keys.map(k => k.toLowerCase())
  let level: unknown[] = [payload]
  for (let depth = 0; depth <= maxDepth && level.length; depth++) {
    const next: unknown[] = []
    const found = new Map<string, string>()
    for (const node of level) {
      if (!node || typeof node !== 'object') continue
      for (const [k, v] of Object.entries(node as Json)) {
        const key = k.toLowerCase()
        if (wanted.includes(key) && !found.has(key) && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) {
          found.set(key, String(v).trim())
        }
        if (v && typeof v === 'object') next.push(v)
      }
    }
    for (const key of wanted) if (found.has(key)) return found.get(key)
    level = next
  }
  return undefined
}

export interface PositiveEvent {
  lead: string
  email?: string
  company?: string
  title?: string
  campaign?: string
  label: string
  channel: 'email' | 'linkedin'
  /** LinkedIn profile URL, the stable id of a LinkedIn lead. */
  profileUrl?: string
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
  // "position" can also be a sequence step number: a title is never purely numeric.
  const titleRaw = pick(body, ['job_title', 'jobTitle', 'position', 'headline'])
  const title = titleRaw && !/^\d+$/.test(titleRaw) ? titleRaw : undefined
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
    lead,
    email,
    company,
    title,
    campaign,
    label: 'Interested',
    channel: 'linkedin',
    profileUrl: pick(body, ['profile_url', 'profileUrl', 'linkedin_profile_url', 'linkedInProfileUrl']),
    reply: reply?.trim(),
  }
}

/* ── De-duplication ──────────────────────────────────────────────────────── */

/** How long a lead stays "already announced": one Slack message per lead per client. */
export const ANNOUNCED_TTL_SECONDS = 180 * 24 * 60 * 60

/**
 * The store key for one lead. Shared by the webhook route and the safety-net
 * sync, so whichever sees the lead first posts it and the other skips it.
 * Email leads are keyed by address; LinkedIn leads by their profile
 * (linkedin.com/in/<slug>), falling back to the name only when neither side
 * carries a profile URL.
 */
/** Names the platforms fall back to when a lead has none: never an identity. */
const PLACEHOLDER_NAMES = /^(a lead|lead|linkedin lead|unknown|)$/i

export function announcedKey(
  clientId: string,
  ev: Pick<PositiveEvent, 'channel' | 'email' | 'lead' | 'profileUrl' | 'reply' | 'campaign'>,
): string {
  const slug = linkedinSlug(ev.profileUrl)
  const name = ev.lead.trim().toLowerCase().replace(/\s+/g, ' ')
  const id =
    ev.channel === 'email' && ev.email
      ? ev.email.trim().toLowerCase()
      : slug
        ? `in/${slug}`
        : !PLACEHOLDER_NAMES.test(name)
          ? name
          : // No identity at all: key on the content, so unrelated anonymous leads never share a key.
            `anon:${createHmac('sha256', 'anon').update(`${ev.campaign ?? ''}\n${ev.reply ?? ''}`).digest('hex').slice(0, 24)}`
  return `pos:${clientId}:${ev.channel}:${id}`
}

/** "https://www.linkedin.com/in/Jane-Doe-123/?x=1" → "jane-doe-123". */
export function linkedinSlug(url: string | undefined): string | undefined {
  const m = url?.match(/linkedin\.com\/in\/([^/?#]+)/i)
  if (!m) return undefined
  try {
    return decodeURIComponent(m[1]).toLowerCase()
  } catch {
    return m[1].toLowerCase()
  }
}

/* ── Slack message ───────────────────────────────────────────────────────── */

const INTENT_LABEL: Record<AlertSummary['intent'], string> = {
  book_meeting: 'Wants a meeting',
  interested: 'Interested',
  question: 'Has a question',
  referral: 'Referral',
  not_now: 'Not now',
  not_interested: 'Not interested',
  other: 'Other',
}

const URGENCY_ICON: Record<AlertSummary['urgency'], string> = { high: ':red_circle:', medium: ':large_orange_circle:', low: ':white_circle:' }

export function positiveMessage(
  ev: PositiveEvent,
  clientName: string,
  dashboardUrl: string,
  ai?: AlertSummary | null,
): SlackMessage {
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
    // The fallback text is shown in notifications: escape it like the blocks (no <!channel> from a lead).
    text: `Positive reply for ${esc(clientName, 100)}: ${esc(ev.lead, 150)}${ev.company ? ` (${esc(ev.company, 150)})` : ''}`,
    blocks: [
      section(`:tada: *Positive reply · ${esc(clientName)}*\n*${who}*${ev.email ? `\n${esc(ev.email)}` : ''}`),
      ...(quote ? [section(quote)] : []),
      ...(ai
        ? [
            section(
              `:robot_face: *AI triage* ${URGENCY_ICON[ai.urgency]} ${INTENT_LABEL[ai.intent]} · ${ai.urgency} urgency\n${esc(ai.summary)}${
                ai.nextStep ? `\n*Next step:* ${esc(ai.nextStep)}` : ''
              }`,
            ),
          ]
        : []),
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

/** A client's platform refuses calls because its paid plan lapsed. */
export const PLAN_LAPSED = /\b402\b|payment required|active paid plan|subscription (?:has )?(?:expired|ended|inactive|cancel)|plan (?:has )?expired/i

export function planLapsedMessage(clientName: string, source: string, error: string, dashboardUrl: string): SlackMessage {
  const what = source === 'linkedin' ? 'LinkedIn (HeyReach)' : 'email platform'
  return {
    text: `${esc(clientName, 100)}: ${what} plan is not active, so positive replies cannot be read`,
    blocks: [
      section(
        `:warning: *${esc(clientName)} · ${what} plan is not active*\nThe platform refuses every request (${esc(error.slice(0, 200))}).\nNo positive replies, stats or webhooks work for this client until the plan is renewed.`,
      ),
      context(`Reported once a day by the positive-reply safety net  ·  <${dashboardUrl}|Open in Control Panel>`),
    ],
  }
}
