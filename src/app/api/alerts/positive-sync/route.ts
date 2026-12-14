import { NextRequest, NextResponse } from 'next/server'
import { redact } from '@/lib/authorize'
import { slackConfigured } from '@/lib/alerts/slack'
import { syncPositiveReplies } from '@/lib/alerts/sync'
import { readSession } from '@/lib/session'

export const dynamic = 'force-dynamic'
/** Reads every client's positive conversations, one client at a time. */
export const maxDuration = 300

/** APP_URL pins the public origin when the cron reaches the app on another host. */
function origin(req: NextRequest): string {
  return process.env.APP_URL?.trim().replace(/\/$/, '') || req.nextUrl.origin
}

async function run(req: NextRequest) {
  if (!slackConfigured()) return NextResponse.json({ error: 'SLACK_WEBHOOK_URL is not set' }, { status: 503 })
  try {
    const reports = await syncPositiveReplies(origin(req))
    return NextResponse.json({ ok: true, reports })
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : 'Positive-reply sync failed')
    console.error('Positive-reply sync failed:', message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

/** GET: the cron (`Authorization: Bearer $CRON_SECRET`). Posts positive replies the webhooks missed. */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return run(req)
}

/** POST (admin): run the safety net now. */
export async function POST(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return run(req)
}
