import { NextRequest, NextResponse } from 'next/server'
import { safeEqual } from '@/lib/clients'
import { redact } from '@/lib/authorize'
import { anyChannelConfigured } from '@/lib/alerts/notify'
import { storeConfigured } from '@/lib/alerts/store'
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
  if (!anyChannelConfigured()) return NextResponse.json({ error: 'No alert channel: set SLACK_WEBHOOK_URL or WhatsApp' }, { status: 503 })
  if (!storeConfigured()) {
    return NextResponse.json(
      { error: 'Redis is not configured (KV_REST_API_URL / KV_REST_API_TOKEN): add Upstash Redis in Vercel → Storage' },
      { status: 503 },
    )
  }
  try {
    const register = req.nextUrl.searchParams.get('register') === '1'
    const reports = await syncPositiveReplies(origin(req), register)
    return NextResponse.json({ ok: true, reports })
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : 'Positive-reply sync failed')
    console.error('Positive-reply sync failed:', message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

/**
 * GET: the schedulers (`Authorization: Bearer $CRON_SECRET`). Posts positive
 * replies the webhooks missed; `?register=1` (daily Vercel cron) also
 * re-registers webhooks. GitHub Actions calls it every 30 minutes, since the
 * Vercel Hobby plan allows only daily crons.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret || !safeEqual(req.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return run(req)
}

/** POST (admin): run the safety net now. */
export async function POST(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return run(req)
}
