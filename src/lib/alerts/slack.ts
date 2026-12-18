/*
 * Slack delivery through one Incoming Webhook (SLACK_WEBHOOK_URL). The URL is
 * a secret: it lives only in env vars and is never logged or returned.
 */

export interface SlackMessage {
  /** Fallback text for notifications and clients without Block Kit. */
  text: string
  blocks?: unknown[]
}

export function slackConfigured(): boolean {
  return Boolean(process.env.SLACK_WEBHOOK_URL?.trim())
}

const SLACK_ATTEMPTS = 3

/** `retryable` is false when Slack rejected the payload itself (a retry would fail the same way). */
export class SlackError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
  }
}

/** Slack allows about one message per second per webhook. */
const MIN_GAP_MS = 1100
let lastPostAt = 0

async function send(url: string, message: SlackMessage): Promise<void> {
  const body = JSON.stringify(message)
  let lastError = 'Slack delivery failed'
  for (let attempt = 1; attempt <= SLACK_ATTEMPTS; attempt++) {
    let wait = 1000 * attempt
    const gap = lastPostAt + MIN_GAP_MS - Date.now()
    if (gap > 0) await new Promise(r => setTimeout(r, gap))
    lastPostAt = Date.now()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000),
      })
      if (res.ok) return
      lastError = `Slack rejected the message (${res.status}: ${(await res.text()).slice(0, 120)})`
      if (res.status !== 429 && res.status < 500) throw new SlackError(lastError, false) // a bad payload won't succeed on retry
      const retryAfter = Number(res.headers.get('retry-after'))
      if (Number.isFinite(retryAfter) && retryAfter > 0) wait = Math.min(retryAfter, 10) * 1000
    } catch (err) {
      if (err instanceof SlackError) throw err
      lastError = `Slack unreachable (${err instanceof Error ? err.message : 'network error'})`
    }
    if (attempt < SLACK_ATTEMPTS) await new Promise(r => setTimeout(r, wait))
  }
  throw new SlackError(lastError, true)
}

/**
 * Posts one message. 429s, 5xx and network errors are retried, honouring
 * Retry-After, and posts are spaced about a second apart. If Slack rejects the
 * blocks themselves (e.g. a field too long), the plain-text fallback is sent
 * instead, so one odd lead can never block the alerts behind it. Pass
 * `textFallback: false` for a message whose text alone is useless (an image).
 */
export async function postToSlack(message: SlackMessage, opts: { textFallback?: boolean } = {}): Promise<void> {
  const url = process.env.SLACK_WEBHOOK_URL?.trim()
  if (!url) throw new SlackError('SLACK_WEBHOOK_URL is not set', false)
  try {
    await send(url, message)
  } catch (err) {
    if (!(err instanceof SlackError) || err.retryable || !message.blocks || opts.textFallback === false) throw err
    await send(url, { text: message.text.slice(0, 3000) })
  }
}

/**
 * Slack mrkdwn needs &, < and > escaped in user-supplied text. Escaping also
 * defuses <!channel>, <!here> and <url|label> links typed by a lead. `max`
 * caps the length so a huge field cannot make Slack reject the message.
 */
export function esc(text: string | undefined | null, max = 500): string {
  const t = (text ?? '').length > max ? `${(text ?? '').slice(0, max)}…` : text ?? ''
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } })
export const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })
export const divider = { type: 'divider' }
export const header = (text: string) => ({ type: 'header', text: { type: 'plain_text', text: text.slice(0, 150), emoji: true } })
