import { NextRequest, NextResponse } from 'next/server'
import { safeEqual } from '@/lib/clients'
import { redact } from '@/lib/authorize'
import { buildDailySummary } from '@/lib/alerts/daily'
import { postToSlack, slackConfigured, type SlackMessage } from '@/lib/alerts/slack'
import { readSession } from '@/lib/session'
import { publicOrigin } from '@/lib/alerts/positive'

export const dynamic = 'force-dynamic'

/**
 * Posts the summary card after the text summary. Its own message, so a card
 * Slack cannot load never blocks the numbers; failures are reported, not thrown.
 */
async function postChart(chart: SlackMessage | undefined): Promise<'sent' | 'skipped' | 'failed'> {
  if (!chart) return 'skipped'
  try {
    await postToSlack(chart, { textFallback: false })
    return 'sent'
  } catch (err) {
    console.error('Daily summary card failed:', redact(err instanceof Error ? err.message : 'failed'))
    return 'failed'
  }
}

/** Every client is read in parallel, Smartlead inbox scans included. */
export const maxDuration = 300

/** GET: the daily cron. Vercel sends `Authorization: Bearer $CRON_SECRET`. */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret || !safeEqual(req.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!slackConfigured()) return NextResponse.json({ error: 'SLACK_WEBHOOK_URL is not set' }, { status: 503 })
  try {
    const { message, chart, reports } = await buildDailySummary(new Date(), publicOrigin(req.nextUrl.origin))
    await postToSlack(message)
    const image = await postChart(chart)
    return NextResponse.json({ ok: true, clients: reports.length, image })
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : 'Daily summary failed')
    console.error('Daily summary failed:', message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

/** POST: admin sends the summary now (`{ preview: true }` returns it without posting). */
export async function POST(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { preview } = await req.json().catch(() => ({}))
  const { message, chart, reports } = await buildDailySummary(new Date(), preview ? undefined : publicOrigin(req.nextUrl.origin))
  if (preview) return NextResponse.json({ ok: true, preview: true, message, reports })
  if (!slackConfigured()) return NextResponse.json({ error: 'SLACK_WEBHOOK_URL is not set' }, { status: 503 })
  try {
    await postToSlack(message)
  } catch (err) {
    return NextResponse.json({ error: redact(err instanceof Error ? err.message : 'Slack delivery failed') }, { status: 502 })
  }
  const image = await postChart(chart)
  return NextResponse.json({ ok: true, reports, image })
}
