import type { Client } from '../clients'
import type { AlertSummary } from './ai-summary'
import { claim, release, setJson } from './store'
import type { PositiveEvent } from './positive'
import { ANNOUNCED_TTL_SECONDS, positiveMessage } from './positive'
import { postToSlack, slackConfigured } from './slack'
import { sendWhatsApp, whatsappConfigured } from './whatsapp'

/*
 * Every channel a positive reply is announced on. Slack is the primary channel
 * when configured: its failure fails the delivery, so the lead is retried.
 * WhatsApp is best effort next to it (a bad number never blocks Slack). With
 * no Slack, WhatsApp becomes the primary channel.
 */

export function anyChannelConfigured(): boolean {
  return slackConfigured() || whatsappConfigured()
}

const INTENT: Record<AlertSummary['intent'], string> = {
  book_meeting: 'Wants a meeting',
  interested: 'Interested',
  question: 'Has a question',
  referral: 'Referral',
  not_now: 'Not now',
  not_interested: 'Not interested',
  other: 'Other',
}

/** Plain WhatsApp text (WhatsApp uses *bold*; no Slack markup). */
export function positiveWhatsAppText(ev: PositiveEvent, clientName: string, dashboardUrl: string, ai?: AlertSummary | null): string {
  const clean = (s: string | undefined, max = 200) => (s ?? '').replace(/[*_~`]/g, '').trim().slice(0, max)
  const who = [clean(ev.lead, 80), clean(ev.title, 80), clean(ev.company, 80)].filter(Boolean).join(' · ')
  const reply = clean(ev.reply, 500).replace(/\n{2,}/g, '\n')
  return [
    `🎉 *Positive reply · ${clean(clientName, 60)}*`,
    who,
    ev.email ? clean(ev.email, 120) : '',
    `${ev.channel === 'linkedin' ? 'LinkedIn' : 'Email'} · ${clean(ev.label, 40)}${ev.campaign ? ` · ${clean(ev.campaign, 80)}` : ''}`,
    reply ? `\n"${reply}"` : '',
    ai ? `\n🤖 ${INTENT[ai.intent]} · ${ai.urgency} urgency\n${clean(ai.summary, 300)}${ai.nextStep ? `\nNext step: ${clean(ai.nextStep, 200)}` : ''}` : '',
    `\n${dashboardUrl}`,
  ]
    .filter(Boolean)
    .join('\n')
}

const WHATSAPP_HEALTH_KEY = 'alerts:health:whatsapp'

async function recordWhatsApp(sent: number, failed: string[]): Promise<void> {
  await setJson(WHATSAPP_HEALTH_KEY, { at: new Date().toISOString(), sent, failed: failed.slice(0, 5) }, 30 * 24 * 60 * 60).catch(() => {})
}

export { WHATSAPP_HEALTH_KEY }

/**
 * Announces one positive reply on every configured channel. Throws when the
 * primary channel failed (the caller releases the claim so it is retried).
 */
export async function deliverPositive(
  ev: PositiveEvent,
  client: Pick<Client, 'id' | 'name'>,
  dashboardUrl: string,
  ai?: AlertSummary | null,
  /** The lead's announcedKey: WhatsApp is sent once per lead even when a Slack failure makes the lead retry. */
  key?: string,
): Promise<{ whatsapp?: { sent: number; failed: string[] } }> {
  const slack = slackConfigured()
  const whatsappPromise = whatsappConfigured() ? sendWhatsAppOnce(ev, client, dashboardUrl, ai, key) : undefined

  let slackError: unknown
  if (slack) {
    try {
      await postToSlack(positiveMessage(ev, client.name, dashboardUrl, ai))
    } catch (err) {
      slackError = err
    }
  }

  const whatsapp = whatsappPromise ? await whatsappPromise : undefined
  if (whatsapp) {
    await recordWhatsApp(whatsapp.sent, whatsapp.failed)
    if (whatsapp.failed.length) console.error('WhatsApp alert failed for some recipients:', whatsapp.failed.join(' | '))
  }

  if (slackError) throw slackError
  // Without Slack, WhatsApp is the primary channel (undefined = already sent on an earlier attempt).
  if (!slack && whatsapp && whatsapp.sent === 0) {
    throw new Error(`WhatsApp delivery failed (${whatsapp.failed.join(' | ') || 'no recipients configured'})`)
  }
  return { whatsapp }
}

async function sendWhatsAppOnce(
  ev: PositiveEvent,
  client: Pick<Client, 'id' | 'name'>,
  dashboardUrl: string,
  ai: AlertSummary | null | undefined,
  key: string | undefined,
): Promise<{ sent: number; failed: string[] } | undefined> {
  const waKey = key ? `wa:${key}` : undefined
  if (waKey) {
    const fresh = await claim(waKey, ANNOUNCED_TTL_SECONDS).catch(() => true)
    if (!fresh) return undefined // already sent on an earlier attempt
  }
  const result = await sendWhatsApp(positiveWhatsAppText(ev, client.name, dashboardUrl, ai), client.id)
  if (waKey && result.sent === 0) await release(waKey).catch(() => {})
  return result
}
