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

export async function postToSlack(message: SlackMessage): Promise<void> {
  const url = process.env.SLACK_WEBHOOK_URL?.trim()
  if (!url) throw new Error('SLACK_WEBHOOK_URL is not set')
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`Slack rejected the message (${res.status}: ${(await res.text()).slice(0, 120)})`)
}

/** Slack mrkdwn needs &, < and > escaped in user-supplied text. */
export function esc(text: string | undefined | null): string {
  return (text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } })
export const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })
export const divider = { type: 'divider' }
export const header = (text: string) => ({ type: 'header', text: { type: 'plain_text', text: text.slice(0, 150), emoji: true } })
