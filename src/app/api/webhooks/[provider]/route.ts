import { NextRequest, NextResponse } from 'next/server'
import { getClients } from '@/lib/clients'
import { firstDelivery, isWebhookProvider, parsePositive, positiveMessage, verifyWebhookToken } from '@/lib/alerts/positive'
import { postToSlack, slackConfigured } from '@/lib/alerts/slack'

export const dynamic = 'force-dynamic'

/**
 * POST: a platform reports a positive reply. Verified by the per-client token
 * in the URL, then posted to Slack. Always answers 200 for a verified call so
 * the platform does not keep retrying events we chose to ignore.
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
  if (!firstDelivery(event.key)) return NextResponse.json({ ok: true, ignored: 'duplicate' })
  if (!slackConfigured()) return NextResponse.json({ ok: true, ignored: 'slack not configured' })

  try {
    await postToSlack(positiveMessage(event, client.name, `${req.nextUrl.origin}/#/${encodeURIComponent(client.id)}/overview`))
  } catch (err) {
    console.error('Slack positive alert failed:', err instanceof Error ? err.message : err)
    // 500 lets the platform retry later.
    return NextResponse.json({ error: 'Slack delivery failed' }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
