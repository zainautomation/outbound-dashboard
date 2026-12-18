import { redact } from '../authorize'
import type { Client } from '../clients'
import { openMcpSession, parseToolJson } from '../providers/mcp'
import { extractApiKey } from '../providers/smartlead'
import { webhookUrl, type WebhookProvider } from './positive'
import { getJson, setJson } from './store'

/*
 * Registers the positive-reply webhooks on each platform so new positive
 * replies reach /api/webhooks/{provider}. Idempotent: an existing webhook
 * with our name (or our URL) is left alone.
 */

const WEBHOOK_NAME = 'Zutomate positive'
/** HeyReach rejects webhook names over 25 characters. */
const HEYREACH_NAME_MAX = 25
/** Campaign ids our HeyReach webhooks cover, for when the listing omits them. */
const heyreachCoveredKey = (clientId: string) => `heyreach:covered:${clientId}`
const HEYREACH_COVERED_TTL_SECONDS = 400 * 24 * 60 * 60

// Every status the dashboard counts as positive (see INSTANTLY_POSITIVE in providers/replies.ts).
const INSTANTLY_EVENTS = [
  'lead_interested',
  'lead_meeting_booked',
  'lead_meeting_completed',
  'lead_closed',
  'custom_label_any_positive',
]

export interface RegisterResult {
  client: string
  platform: string
  created: string[]
  existing: string[]
  /** Events the platform refused, while the others were set up (e.g. a plan without custom labels). */
  skipped?: string[]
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

/**
 * Category ids a Smartlead webhook listens to. Smartlead's listing gives them
 * as the keys of category_id_map ({ "1": ..., "2": ... }); arrays of ids or
 * { id } objects are accepted too.
 */
function webhookCategoryIds(webhook: Record<string, unknown>): Set<number> {
  const map = webhook.category_id_map
  const raw = webhook.category_ids ?? webhook.categories ?? webhook.lead_category_ids ?? webhook.category_id
  const list =
    map && typeof map === 'object' && !Array.isArray(map) ? Object.keys(map) : Array.isArray(raw) ? raw : raw != null ? [raw] : []
  return new Set(
    list
      .map(c => (c && typeof c === 'object' ? Number((c as Record<string, unknown>).id) : Number(c)))
      .filter(Number.isFinite),
  )
}

async function registerInstantly(client: Client, origin: string): Promise<RegisterResult> {
  const result: RegisterResult = { client: client.name, platform: 'Instantly', created: [], existing: [] }
  const url = webhookUrl(origin, 'instantly', client.id)
  const session = await openMcpSession(client.mcpUrl, 'http')
  try {
    const existing = items(parseToolJson(await session.call('webhooks_list', { limit: 100 }), 'webhooks_list'))
    for (const event of INSTANTLY_EVENTS) {
      const found = existing.find(
        w => str(w.event_type) === event && (str(w.target_hook_url) === url || str(w.name) === `${WEBHOOK_NAME} ${event}`),
      )
      if (found) {
        // Created from an older origin or before ALERTS_WEBHOOK_SECRET was rotated:
        // every delivery would be refused (401), so point it at the current URL.
        const target = str(found.target_hook_url)
        const id = str(found.id)
        if (target && target !== url && id) {
          await session.call('webhooks_update', { id, target_hook_url: url })
          result.created.push(`${event} (url updated)`)
        } else {
          result.existing.push(event)
        }
        continue
      }
      // One event the workspace refuses (custom labels need a plan that has them)
      // must not stop the others: each is created on its own.
      try {
        await session.call('webhooks_create', { target_hook_url: url, event_type: event, name: `${WEBHOOK_NAME} ${event}` })
        result.created.push(event)
      } catch (err) {
        ;(result.skipped ??= []).push(`${event}: ${redact(err instanceof Error ? err.message : 'refused').slice(0, 120)}`)
      }
    }
    if (!result.created.length && !result.existing.length && result.skipped?.length) {
      result.error = `No webhook could be created (${result.skipped[0]})`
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

    const categories = items(await call('get_lead_categories'))
    const positive = categories
      .filter(c => str(c.sentiment_type).toLowerCase() === 'positive')
      .map(c => Number(c.id))
      .filter(Number.isFinite)
    if (positive.length === 0) throw new Error('No positive lead categories found')

    // Smartlead masks webhook URLs in listings, so match on our name.
    const existing = items(await call('list_webhooks', { limit: 100, offset: 0 })).find(w => str(w.name) === WEBHOOK_NAME)
    if (existing) {
      // The webhook only fires for the categories it was created with: a positive
      // category added since then would never alert, so bring the list up to date.
      const current = webhookCategoryIds(existing)
      const missing = positive.filter(id => !current.has(id))
      const webhookId = existing.id ?? existing.webhook_id
      if (missing.length && webhookId !== undefined) {
        await call('update_webhook', { webhook_id: Number(webhookId), category_ids: positive })
        result.created.push(`categories +${missing.length}`)
      }
      result.existing.push('LEAD_CATEGORY_UPDATED')
      return result
    }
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

/** HeyReach webhooks must name their campaigns; finished ones never send again. */
const HEYREACH_SKIP_STATUS = /^(FINISHED|CANCELED|CANCELLED|DELETED)$/i

async function registerHeyReach(client: Client, origin: string): Promise<RegisterResult> {
  const result: RegisterResult = { client: client.name, platform: 'HeyReach', created: [], existing: [] }
  if (!client.linkedinMcpUrl) return result
  const session = await openMcpSession(client.linkedinMcpUrl, 'http')
  try {
    const campaigns: Record<string, unknown>[] = []
    for (let page = 0; page < 20; page++) {
      const batch = items(parseToolJson(await session.call('get_all_campaigns', { offset: page * 100, limit: 100 }), 'get_all_campaigns'))
      campaigns.push(...batch)
      if (batch.length < 100) break
    }
    const wanted = campaigns
      .filter(c => !HEYREACH_SKIP_STATUS.test(str(c.status)))
      .map(c => Number(c.id))
      .filter(Number.isFinite)
    if (!wanted.length) {
      result.skipped = ['no running or paused campaigns to watch yet']
      return result
    }

    // Ours all start with "Zutomate positive".
    const ours = items(parseToolJson(await session.call('get_all_webhooks', { offset: 0, limit: 100 }), 'get_all_webhooks')).filter(w =>
      (str(w.webhookName) || str(w.name)).startsWith(WEBHOOK_NAME),
    )
    const covered = new Set<number>()
    for (const w of ours) {
      const ids = w.campaignIds ?? w.campaign_ids ?? w.campaigns
      if (Array.isArray(ids)) {
        for (const id of ids) covered.add(Number(id && typeof id === 'object' ? (id as Record<string, unknown>).id : id))
      }
    }
    // The listing may not show campaigns: use the ids we recorded when creating them.
    const remembered = ours.length ? ((await getJson<number[]>(heyreachCoveredKey(client.id)).catch(() => null)) ?? []) : []
    remembered.forEach(id => covered.add(Number(id)))
    const missing = wanted.filter(id => !covered.has(id))
    if (ours.length) result.existing.push(`LEAD_AUTO_TAGGED_INTERESTED (${ours.length} webhook${ours.length === 1 ? '' : 's'})`)
    if (!missing.length) return result

    // A new webhook for the campaigns not yet covered; a lead seen twice still alerts once.
    await session.call('create_webhook', {
      // Unique per webhook, within HeyReach's 25-character limit.
      webhookName: `${WEBHOOK_NAME} ${Date.now().toString(36).slice(-6)}`.slice(0, HEYREACH_NAME_MAX),
      webhookUrl: webhookUrl(origin, 'heyreach', client.id),
      eventType: 'LEAD_AUTO_TAGGED_INTERESTED',
      campaignIds: missing,
    })
    await setJson(heyreachCoveredKey(client.id), [...new Set([...remembered, ...missing])], HEYREACH_COVERED_TTL_SECONDS).catch(err =>
      console.error('HeyReach coverage not saved:', err instanceof Error ? err.message : err),
    )
    result.created.push(`LEAD_AUTO_TAGGED_INTERESTED for ${missing.length} campaign${missing.length === 1 ? '' : 's'}`)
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
