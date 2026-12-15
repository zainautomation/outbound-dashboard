import { aiConfigured } from '../ai/llm'
import { analyzeReply, type ReplyAnalysis } from '../ai/tasks'
import type { PositiveEvent } from './positive'

/*
 * Optional AI triage line for a Slack positive-reply alert: a one-sentence
 * summary, intent, urgency and next step. Best effort only: if no AI provider
 * is configured, AI_SLACK_SUMMARY=0, or the model is slow or fails, the alert
 * is posted without it. It never delays an alert by more than a few seconds.
 */

const DEFAULT_BUDGET_MS = 7_000

export type AlertSummary = Pick<ReplyAnalysis, 'summary' | 'intent' | 'urgency' | 'nextStep'>

export function aiSummaryEnabled(): boolean {
  return aiConfigured() && process.env.AI_SLACK_SUMMARY?.trim() !== '0'
}

export async function summarizeForSlack(ev: PositiveEvent, budgetMs = DEFAULT_BUDGET_MS): Promise<AlertSummary | null> {
  if (!ev.reply?.trim() || !aiSummaryEnabled()) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      analyzeReply({
        messages: [{ from: 'lead', at: '', body: ev.reply }],
        lead: ev.lead,
        company: ev.company,
        timeoutMs: Math.max(1_000, budgetMs - 1_000),
      }),
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), budgetMs)
      }),
    ])
    if (!result || !result.summary) return null
    return { summary: result.summary, intent: result.intent, urgency: result.urgency, nextStep: result.nextStep }
  } catch (err) {
    console.error('AI alert summary skipped:', err instanceof Error ? err.message : err)
    return null
  } finally {
    clearTimeout(timer)
  }
}
