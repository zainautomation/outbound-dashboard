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

/**
 * Posts one message. Slack rate-limits incoming webhooks to about one message
 * per second, so a burst of positive replies gets 429s: those (and 5xx /
 * network errors) are retried, honouring Retry-After.
 */
export async function postToSlack(message: SlackMessage): Promise<void> {
  const url = process.env.SLACK_WEBHOOK_URL?.trim()
  if (!url) throw new Error('SLACK_WEBHOOK_URL is not set')
  const body = JSON.stringify(message)
  let lastError = 'Slack delivery failed'
  for (let attempt = 1; attempt <= SLACK_ATTEMPTS; attempt++) {
    let wait = 1000 * attempt
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000),
      })
      if (res.ok) return
      lastError = `Slack rejected the message (${res.status}: ${(await res.text()).slice(0, 120)})`
      if (res.status !== 429 && res.status < 500) break // a bad payload won't succeed on retry
      const retryAfter = Number(res.headers.get('retry-after'))
      if (Number.isFinite(retryAfter) && retryAfter > 0) wait = Math.min(retryAfter, 10) * 1000
    } catch (err) {
      lastError = `Slack unreachable (${err instanceof Error ? err.message : 'network error'})`
    }
    if (attempt < SLACK_ATTEMPTS) await new Promise(r => setTimeout(r, wait))
  }
  throw new Error(lastError)
}

/** Slack mrkdwn needs &, < and > escaped in user-supplied text. */
export function esc(text: string | undefined | null): string {
  return (text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } })
export const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })
export const divider = { type: 'divider' }
export const header = (text: string) => ({ type: 'header', text: { type: 'plain_text', text: text.slice(0, 150), emoji: true } })
