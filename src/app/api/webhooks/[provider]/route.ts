import { NextRequest, NextResponse } from 'next/server'
import { getClients } from '@/lib/clients'
import {
  ANNOUNCED_TTL_SECONDS,
  announcedKey,
  isWebhookProvider,
  parsePositive,
  verifyWebhookToken,
} from '@/lib/alerts/positive'
import { summarizeForSlack } from '@/lib/alerts/ai-summary'
import { anyChannelConfigured, deliverPositive } from '@/lib/alerts/notify'
import { PENDING_CLAIM_SECONDS, claim, confirm, release } from '@/lib/alerts/store'

export const dynamic = 'force-dynamic'
/** AI summary (≤4s) + Slack retries (≤ ~50s) must finish before the function is killed. */
export const maxDuration = 60

/**
 * POST: a platform reports a positive reply. Verified by the per-client token
 * in the URL, then posted to Slack. Always answers 200 for a verified call so
 * the platform does not keep retrying events we chose to ignore.
 * Each lead is announced once (see announcedKey): later status changes for
 * the same lead, platform retries and the safety-net sync are all skipped.
 */
export async function POST(req: NextRequest, { params }: { params: { provider: string } }) {
  const provider = params.provider
  const clientId = req.nextUrl.searchParams.get('client') ?? ''
  if (!isWebhookProvider(provider)) return NextResponse.json({ error: 'Unknown provider' }, { status: 404 })

  const client = getClients().find(c => c.id === clientId)
  let valid = false
  try {
    valid = Boolean(client) && verifyWebhookToken(provider, clientId, req.nextUrl.searchParams.get('token'))
  } catch {
    valid = false // ALERTS_WEBHOOK_SECRET missing
  }
  if (!client || !valid) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ ok: true, ignored: 'no body' })

  const event = parsePositive(provider, body as Record<string, unknown>)
  if (!event) return NextResponse.json({ ok: true, ignored: 'not a positive reply' })
  if (!anyChannelConfigured()) {
    console.error('Positive reply received but no alert channel (Slack / WhatsApp) is configured')
    return NextResponse.json({ ok: true, ignored: 'no alert channel configured' })
  }
  const key = announcedKey(client.id, event)
  let fresh: boolean
  let stored = true
  try {
    // A short hold while posting: if this function dies mid-post, the hold
    // lapses and the platform retry (or the safety net) posts the lead.
    fresh = await claim(key, PENDING_CLAIM_SECONDS)
  } catch (err) {
    // Store unreachable: better a rare duplicate than a lost positive reply.
    console.error('Alert store failed, posting anyway:', err instanceof Error ? err.message : err)
    fresh = true
    stored = false
  }
  if (!fresh) return NextResponse.json({ ok: true, ignored: 'already announced' })

  try {
    // Optional AI triage line; at most a few seconds, skipped on any failure.
    const ai = await summarizeForSlack(event, 4_000)
    await deliverPositive(event, client, `${appOrigin(req)}/#/${encodeURIComponent(client.id)}/overview`, ai, key)
  } catch (err) {
    if (stored) await release(key).catch(() => {})
    console.error('Positive alert delivery failed:', err instanceof Error ? err.message : err)
    // 500 lets the platform retry later.
    return NextResponse.json({ error: 'Alert delivery failed' }, { status: 500 })
  }
  if (stored) {
    await confirm(key, ANNOUNCED_TTL_SECONDS).catch(err =>
      console.error('Alert store confirm failed:', err instanceof Error ? err.message : err),
    )
  }
  return NextResponse.json({ ok: true })
}

/** APP_URL pins the public origin (same as the safety net), so links match. */
function appOrigin(req: NextRequest): string {
  return process.env.APP_URL?.trim().replace(/\/$/, '') || req.nextUrl.origin
}
