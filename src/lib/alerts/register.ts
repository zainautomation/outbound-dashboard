import type { Client } from '../clients'
import { openMcpSession, parseToolJson } from '../providers/mcp'
import { extractApiKey } from '../providers/smartlead'
import { webhookUrl, type WebhookProvider } from './positive'

/*
 * Registers the positive-reply webhooks on each platform so new positive
 * replies reach /api/webhooks/{provider}. Idempotent: an existing webhook
 * with our name (or our URL) is left alone.
 */

const WEBHOOK_NAME = 'Zutomate positive'

const INSTANTLY_EVENTS = ['lead_interested', 'lead_meeting_booked', 'custom_label_any_positive']

export interface RegisterResult {
  client: string
  platform: string
  created: string[]
  existing: string[]
  error?: string
}

/** Pulls the first array out of a list response, whatever its wrapper key. */
function items(res: unknown): Record<string, unknown>[] {
  if (Array.isArray(res)) return res as Record<string, unknown>[]
  if (res && typeof res === 'object') {
    for (const v of Object.values(res as Record<string, unknown>)) {
      if (Array.isArray(v)) return v as Record<string, unknown>[]
      if (v && typeof v === 'object') {
        const inner = items(v)
        if (inner.length) return inner
      }
    }
  }
  return []
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

async function registerInstantly(client: Client, origin: string): Promise<RegisterResult> {
  const result: RegisterResult = { client: client.name, platform: 'Instantly', created: [], existing: [] }
  const url = webhookUrl(origin, 'instantly', client.id)
  const session = await openMcpSession(client.mcpUrl, 'http')
  try {
    const existing = items(parseToolJson(await session.call('webhooks_list', { limit: 100 }), 'webhooks_list'))
    for (const event of INSTANTLY_EVENTS) {
      const found = existing.some(
        w => str(w.event_type) === event && (str(w.target_hook_url) === url || str(w.name) === `${WEBHOOK_NAME} ${event}`),
      )
      if (found) {
        result.existing.push(event)
        continue
      }
      await session.call('webhooks_create', { target_hook_url: url, event_type: event, name: `${WEBHOOK_NAME} ${event}` })
      result.created.push(event)
    }
  } finally {
    session.close()
  }
  return result
}

async function registerSmartlead(client: Client, origin: string): Promise<RegisterResult> {
  const result: RegisterResult = { client: client.name, platform: 'Smartlead', created: [], existing: [] }
  const apiKey = extractApiKey(client.mcpUrl)
  if (!apiKey) throw new Error('Smartlead MCP URL is missing an API key')
  const session = await openMcpSession(client.mcpUrl, 'sse')
  try {
    const call = async (tool: string, args: Record<string, unknown> = {}) =>
      parseToolJson<unknown>(await session.call(tool, { ...args, smartlead_user_api_key: apiKey }), tool)

    // Smartlead masks webhook URLs in listings, so match on our name.
    const existing = items(await call('list_webhooks', { limit: 100, offset: 0 }))
    if (existing.some(w => str(w.name) === WEBHOOK_NAME)) {
      result.existing.push('LEAD_CATEGORY_UPDATED')
      return result
    }
    const categories = items(await call('get_lead_categories'))
    const positive = categories
      .filter(c => str(c.sentiment_type).toLowerCase() === 'positive')
      .map(c => Number(c.id))
      .filter(Number.isFinite)
    if (positive.length === 0) throw new Error('No positive lead categories found')
    await call('create_webhook', {
      name: WEBHOOK_NAME,
      webhook_url: webhookUrl(origin, 'smartlead', client.id),
      event_types: ['LEAD_CATEGORY_UPDATED'],
      category_ids: positive,
    })
    result.created.push('LEAD_CATEGORY_UPDATED')
  } finally {
    session.close()
  }
  return result
}

async function registerHeyReach(client: Client, origin: string): Promise<RegisterResult> {
  const result: RegisterResult = { client: client.name, platform: 'HeyReach', created: [], existing: [] }
  if (!client.linkedinMcpUrl) return result
  const session = await openMcpSession(client.linkedinMcpUrl, 'http')
  try {
    const existing = items(parseToolJson(await session.call('get_all_webhooks', { offset: 0, limit: 100 }), 'get_all_webhooks'))
    if (existing.some(w => str(w.webhookName) === WEBHOOK_NAME || str(w.name) === WEBHOOK_NAME)) {
      result.existing.push('LEAD_AUTO_TAGGED_INTERESTED')
      return result
    }
    await session.call('create_webhook', {
      webhookName: WEBHOOK_NAME,
      webhookUrl: webhookUrl(origin, 'heyreach', client.id),
      eventType: 'LEAD_AUTO_TAGGED_INTERESTED',
    })
    result.created.push('LEAD_AUTO_TAGGED_INTERESTED')
  } finally {
    session.close()
  }
  return result
}

const REGISTRARS: Record<WebhookProvider, (c: Client, origin: string) => Promise<RegisterResult>> = {
  instantly: registerInstantly,
  smartlead: registerSmartlead,
  heyreach: registerHeyReach,
}

/** Registers every applicable webhook for one client; failures are reported, not thrown. */
export async function registerClientWebhooks(client: Client, origin: string): Promise<RegisterResult[]> {
  const providers: WebhookProvider[] = [client.provider, ...(client.linkedinMcpUrl ? (['heyreach'] as const) : [])]
  return Promise.all(
    providers.map(p =>
      REGISTRARS[p](client, origin).catch(err => ({
        client: client.name,
        platform: p === 'heyreach' ? 'HeyReach' : p === 'smartlead' ? 'Smartlead' : 'Instantly',
        created: [],
        existing: [],
        error: err instanceof Error ? err.message : 'failed',
      })),
    ),
  )
}
