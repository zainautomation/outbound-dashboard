import { NextRequest, NextResponse } from 'next/server'
import { getClients } from '@/lib/clients'
import { recipientsFor, sendWhatsApp, whatsappProvider } from '@/lib/alerts/whatsapp'
import { readSession } from '@/lib/session'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * POST (admin): sends a test WhatsApp to the team numbers, plus one client's
 * numbers when `{ clientId }` is given. Reports per-recipient failures
 * (numbers masked) so setup problems are visible.
 */
export async function POST(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const provider = whatsappProvider()
  if (!provider) {
    return NextResponse.json(
      { error: 'WhatsApp is not configured: set WHATSAPP_CALLMEBOT, or the Meta / Twilio variables (see .env.example)' },
      { status: 503 },
    )
  }
  const { clientId } = (await req.json().catch(() => ({}))) as { clientId?: string }
  const client = clientId ? getClients().find(c => c.id === clientId) : undefined
  const recipients = recipientsFor(client?.id).length
  if (recipients === 0) return NextResponse.json({ error: 'No WhatsApp recipients: set WHATSAPP_TO (or WHATSAPP_CALLMEBOT)' }, { status: 400 })

  const result = await sendWhatsApp(
    `✅ *Zutomate alerts test*\nWhatsApp alerts are connected (${provider}). Positive replies${client ? ` for ${client.name}` : ''} will arrive here.`,
    client?.id,
  )
  return NextResponse.json({ ok: result.sent > 0, provider, recipients, ...result }, { status: result.sent > 0 ? 200 : 502 })
}
