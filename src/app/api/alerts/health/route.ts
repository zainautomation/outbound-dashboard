import { NextRequest, NextResponse } from 'next/server'
import { aiSummaryEnabled } from '@/lib/alerts/ai-summary'
import { readHealth } from '@/lib/alerts/health'
import { slackConfigured } from '@/lib/alerts/slack'
import { WHATSAPP_HEALTH_KEY } from '@/lib/alerts/notify'
import { getJson, storeConfigured } from '@/lib/alerts/store'
import { recipientsFor, whatsappProvider } from '@/lib/alerts/whatsapp'
import { configuredProviders } from '@/lib/ai/llm'
import { getClients } from '@/lib/clients'
import { readSession } from '@/lib/session'

export const dynamic = 'force-dynamic'

/**
 * GET (admin): alert health for the "Slack alerts" panel — what is configured,
 * when the safety net last ran and what it found, and the last webhook
 * registration per client. Never returns secrets or MCP URLs.
 */
export async function GET(req: NextRequest) {
  if (readSession(req)?.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const [{ sync, register }, whatsappLast] = await Promise.all([
    readHealth(),
    getJson<{ at: string; sent: number; failed: string[] }>(WHATSAPP_HEALTH_KEY).catch(() => null),
  ])
  const clients = getClients()
  return NextResponse.json({
    configured: {
      slack: slackConfigured(),
      store: storeConfigured(),
      webhookSecret: Boolean(process.env.ALERTS_WEBHOOK_SECRET?.trim()),
      cronSecret: Boolean(process.env.CRON_SECRET?.trim()),
      aiSummary: aiSummaryEnabled(),
      aiModel: configuredProviders()[0] ? `${configuredProviders()[0].model} · ${configuredProviders()[0].id}` : null,
    },
    whatsapp: {
      provider: whatsappProvider(),
      teamRecipients: recipientsFor().length,
      last: whatsappLast,
    },
    clients: clients.map(c => ({
      id: c.id,
      name: c.name,
      provider: c.provider,
      linkedin: Boolean(c.linkedinMcpUrl),
      // Numbers that get this client's alerts on top of the team's.
      whatsappRecipients: Math.max(0, recipientsFor(c.id).length - recipientsFor().length),
    })),
    sync,
    register,
  })
}
