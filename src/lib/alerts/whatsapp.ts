/*
 * WhatsApp delivery for positive-reply alerts. One provider, chosen by which
 * env vars are set (WHATSAPP_PROVIDER forces one):
 *
 *  - callmebot  Free, personal-use gateway: messages your own phone.
 *               WHATSAPP_CALLMEBOT = "+923001234567:APIKEY,+15551234567:APIKEY2"
 *               (each recipient gets their key by messaging the CallMeBot bot once).
 *  - meta       Official WhatsApp Cloud API. WHATSAPP_META_TOKEN,
 *               WHATSAPP_META_PHONE_NUMBER_ID, recipients in WHATSAPP_TO.
 *               Business-initiated messages need an approved template:
 *               WHATSAPP_META_TEMPLATE (+ WHATSAPP_META_TEMPLATE_LANG, default
 *               "en") whose body has ONE variable {{1}}; without a template,
 *               plain text is sent (only delivered inside a 24h chat window).
 *  - twilio     TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM
 *               ("whatsapp:+14155238886"), recipients in WHATSAPP_TO;
 *               TWILIO_CONTENT_SID for an approved template with {{1}}.
 *
 * Recipients: WHATSAPP_TO (comma-separated, E.164) gets every client's
 * alerts; CLIENT_{ID}_WHATSAPP_TO adds that client's own numbers (for
 * callmebot use CLIENT_{ID}_WHATSAPP_CALLMEBOT with number:key pairs).
 * Credentials never leave the server and are never logged.
 */

export type WhatsAppProvider = 'callmebot' | 'meta' | 'twilio'

const env = (name: string) => process.env[name]?.trim() || undefined

export function whatsappProvider(): WhatsAppProvider | null {
  const forced = env('WHATSAPP_PROVIDER')?.toLowerCase()
  if (forced === 'callmebot' || forced === 'meta' || forced === 'twilio') return forced
  if (env('WHATSAPP_META_TOKEN') && env('WHATSAPP_META_PHONE_NUMBER_ID')) return 'meta'
  if (env('TWILIO_ACCOUNT_SID') && env('TWILIO_AUTH_TOKEN') && env('TWILIO_WHATSAPP_FROM')) return 'twilio'
  if (env('WHATSAPP_CALLMEBOT')) return 'callmebot'
  return null
}

export function whatsappConfigured(): boolean {
  return whatsappProvider() !== null
}

interface Recipient {
  phone: string
  /** CallMeBot only: the recipient's personal key. */
  key?: string
}

const normalizePhone = (p: string) => {
  const digits = p.replace(/[^\d+]/g, '')
  return digits.startsWith('+') ? digits : `+${digits}`
}

function parseList(value: string | undefined, withKeys: boolean): Recipient[] {
  return (value ?? '')
    .split(/[,;\n]/)
    .map(s => s.trim())
    .filter(Boolean)
    .flatMap(entry => {
      if (!withKeys) return [{ phone: normalizePhone(entry) }]
      const i = entry.lastIndexOf(':')
      if (i <= 0) return []
      return [{ phone: normalizePhone(entry.slice(0, i)), key: entry.slice(i + 1).trim() }]
    })
    .filter(r => r.phone.length >= 8)
}

/** Everyone who should hear about `clientId`'s positive replies (deduplicated). */
export function recipientsFor(clientId?: string): Recipient[] {
  const provider = whatsappProvider()
  if (!provider) return []
  const id = clientId?.toUpperCase()
  const list =
    provider === 'callmebot'
      ? [...parseList(env('WHATSAPP_CALLMEBOT'), true), ...(id ? parseList(env(`CLIENT_${id}_WHATSAPP_CALLMEBOT`), true) : [])]
      : [...parseList(env('WHATSAPP_TO'), false), ...(id ? parseList(env(`CLIENT_${id}_WHATSAPP_TO`), false) : [])]
  const seen = new Set<string>()
  return list.filter(r => (seen.has(r.phone) ? false : (seen.add(r.phone), true)))
}

/** WhatsApp text limit is 4096; keep alerts short and readable on a phone. */
const MAX_TEXT = 1500

/** Template variables may not contain newlines, tabs or 4+ spaces in a row. */
const oneLine = (s: string) => s.replace(/\s*\n+\s*/g, ' · ').replace(/\s{2,}/g, ' ').slice(0, 1000)

async function sendOne(provider: WhatsAppProvider, to: Recipient, text: string): Promise<void> {
  const body = text.slice(0, MAX_TEXT)
  let res: Response
  if (provider === 'callmebot') {
    const url = new URL('https://api.callmebot.com/whatsapp.php')
    url.searchParams.set('phone', to.phone)
    url.searchParams.set('text', body)
    url.searchParams.set('apikey', to.key ?? '')
    res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    const answer = await res.text().catch(() => '')
    // CallMeBot answers 200 with an HTML page; failures say so in the text.
    if (!res.ok || /error|invalid|not (been )?activated|wrong/i.test(answer.replace(/<[^>]+>/g, ' ').slice(0, 600))) {
      throw new Error(`CallMeBot refused the message for ${mask(to.phone)} (${res.status})`)
    }
    return
  }

  if (provider === 'meta') {
    const version = env('WHATSAPP_META_GRAPH_VERSION') ?? 'v25.0'
    const template = env('WHATSAPP_META_TEMPLATE')
    const payload = template
      ? {
          messaging_product: 'whatsapp',
          to: to.phone.replace('+', ''),
          type: 'template',
          template: {
            name: template,
            language: { code: env('WHATSAPP_META_TEMPLATE_LANG') ?? 'en' },
            components: [{ type: 'body', parameters: [{ type: 'text', text: oneLine(body) }] }],
          },
        }
      : { messaging_product: 'whatsapp', to: to.phone.replace('+', ''), type: 'text', text: { body, preview_url: false } }
    res = await fetch(`https://graph.facebook.com/${version}/${env('WHATSAPP_META_PHONE_NUMBER_ID')}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('WHATSAPP_META_TOKEN')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } }
      throw new Error(`WhatsApp Cloud API ${res.status}${j.error?.code ? ` (${j.error.code})` : ''}: ${(j.error?.message ?? '').slice(0, 160)}`)
    }
    return
  }

  // twilio
  const sid = env('TWILIO_ACCOUNT_SID') ?? ''
  const form = new URLSearchParams({ From: env('TWILIO_WHATSAPP_FROM') ?? '', To: `whatsapp:${to.phone}` })
  const contentSid = env('TWILIO_CONTENT_SID')
  if (contentSid) {
    form.set('ContentSid', contentSid)
    form.set('ContentVariables', JSON.stringify({ 1: oneLine(body) }))
  } else {
    form.set('Body', body)
  }
  res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${env('TWILIO_AUTH_TOKEN') ?? ''}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { message?: string; code?: number }
    throw new Error(`Twilio ${res.status}${j.code ? ` (${j.code})` : ''}: ${(j.message ?? '').slice(0, 160)}`)
  }
}

/** "+923001234567" → "+92•••••4567", for logs and the health panel. */
export function mask(phone: string): string {
  return phone.length > 6 ? `${phone.slice(0, 3)}${'•'.repeat(Math.max(3, phone.length - 7))}${phone.slice(-4)}` : '•••'
}

export interface WhatsAppResult {
  sent: number
  failed: string[]
}

/**
 * Sends `text` to every recipient of `clientId`. Never throws: one bad number
 * must not stop the others (or the Slack alert). Messages go one at a time.
 */
export async function sendWhatsApp(text: string, clientId?: string): Promise<WhatsAppResult> {
  const provider = whatsappProvider()
  const result: WhatsAppResult = { sent: 0, failed: [] }
  if (!provider) return result
  for (const to of recipientsFor(clientId)) {
    try {
      await sendOne(provider, to, text)
      result.sent++
    } catch (err) {
      result.failed.push(`${mask(to.phone)}: ${err instanceof Error ? err.message : 'failed'}`)
    }
  }
  return result
}
