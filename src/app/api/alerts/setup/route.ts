import { NextRequest, NextResponse } from 'next/server'
import { redact } from '@/lib/authorize'
import { getClients } from '@/lib/clients'
import { recordRegister } from '@/lib/alerts/health'
import { publicOrigin } from '@/lib/alerts/positive'
import { registerClientWebhooks } from '@/lib/alerts/register'
import { postToSlack, section, slackConfigured } from '@/lib/alerts/slack'
import { readSession } from '@/lib/session'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

/**
 * POST (admin): connect positive-reply alerts. Registers platform webhooks
 * that point at this deployment's own URL, then posts a confirmation to Slack.
 * Run it from the live site, not localhost — platforms must reach the URL.
 */
export async function POST(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!process.env.ALERTS_WEBHOOK_SECRET?.trim()) {
    return NextResponse.json({ error: 'ALERTS_WEBHOOK_SECRET is not set' }, { status: 503 })
  }
  const origin = publicOrigin(req.nextUrl.origin)
  if (/localhost|127\.0\.0\.1/.test(origin)) {
    return NextResponse.json({ error: 'Run this from the live site: platforms cannot reach localhost.' }, { status: 400 })
  }

  const results = (await Promise.all(getClients().map(c => registerClientWebhooks(c, origin)))).flat()
  const clean = results.map(r => ({ ...r, error: r.error ? redact(r.error) : undefined }))
  await recordRegister(clean)

  if (slackConfigured()) {
    const ok = clean.filter(r => !r.error).map(r => `${r.client} (${r.platform})`)
    const failed = clean.filter(r => r.error).map(r => `${r.client} (${r.platform})`)
    await postToSlack({
      text: 'Positive-reply alerts connected',
      blocks: [
        section(
          `:satellite_antenna: *Positive-reply alerts connected*\nNew positive replies will be posted here in real time.\nListening: ${ok.join(', ') || 'none'}${failed.length ? `\nCould not connect: ${failed.join(', ')}` : ''}`,
        ),
      ],
    }).catch(() => {})
  }
  return NextResponse.json({ ok: true, results: clean })
}
