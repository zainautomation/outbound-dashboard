import { NextRequest, NextResponse } from 'next/server'
import { buildDailySummary } from '@/lib/alerts/daily'
import { postToSlack, slackConfigured } from '@/lib/alerts/slack'
import { readSession } from '@/lib/session'

export const dynamic = 'force-dynamic'

/** Every client is read in parallel, Smartlead inbox scans included. */
export const maxDuration = 300

/** GET: the daily cron. Vercel sends `Authorization: Bearer $CRON_SECRET`. */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!slackConfigured()) return NextResponse.json({ error: 'SLACK_WEBHOOK_URL is not set' }, { status: 503 })
  const { message, reports } = await buildDailySummary()
  await postToSlack(message)
  return NextResponse.json({ ok: true, clients: reports.length })
}

/** POST: admin sends the summary now (`{ preview: true }` returns it without posting). */
export async function POST(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { preview } = await req.json().catch(() => ({}))
  const { message, reports } = await buildDailySummary()
  if (preview) return NextResponse.json({ ok: true, preview: true, message, reports })
  if (!slackConfigured()) return NextResponse.json({ error: 'SLACK_WEBHOOK_URL is not set' }, { status: 503 })
  await postToSlack(message)
  return NextResponse.json({ ok: true, reports })
}
