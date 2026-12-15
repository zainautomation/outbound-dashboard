import { NextRequest, NextResponse } from 'next/server'
import { redact } from '@/lib/authorize'
import { aiConfigured, configuredProviders } from '@/lib/ai/llm'
import { analyzeReply, draftReply } from '@/lib/ai/tasks'
import { allow } from '@/lib/rate-limit'
import { readSession } from '@/lib/session'
import type { ThreadMessage } from '@/lib/types'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/*
 * POST /api/ai — the app's AI tasks, for signed-in users only.
 *   { task: 'analyze_reply', messages, lead?, company? }
 *   { task: 'draft_reply',   messages, lead?, channel, instructions? }
 * GET /api/ai — which providers are configured (no keys), for the UI.
 */

/** Free tiers are small: a per-user limit (shared across server instances) keeps one tab from spending the day's quota. */
const LIMIT_PER_MINUTE = 20
const MAX_BODY_BYTES = 300_000

function parseMessages(value: unknown): ThreadMessage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) return null
  const out: ThreadMessage[] = []
  for (const m of value) {
    if (!m || typeof m !== 'object') return null
    const { from, body, at } = m as Record<string, unknown>
    if ((from !== 'lead' && from !== 'us') || typeof body !== 'string') return null
    out.push({ from, body: body.slice(0, 4000), at: typeof at === 'string' ? at : '' })
  }
  return out
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)

export async function GET(req: NextRequest) {
  if (!readSession(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return NextResponse.json({ configured: aiConfigured(), providers: configuredProviders().map(p => ({ id: p.id, model: p.model })) })
}

export async function POST(req: NextRequest) {
  const session = readSession(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!aiConfigured()) return NextResponse.json({ error: 'AI is not configured (set GROQ_API_KEY)' }, { status: 503 })
  if (!(await allow(`ai:${session.username}`, LIMIT_PER_MINUTE, 60))) {
    return NextResponse.json({ error: 'Too many AI requests, try again in a minute' }, { status: 429 })
  }
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'Request too large' }, { status: 413 })
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const messages = parseMessages(body?.messages)
  if (!body || !messages) return NextResponse.json({ error: 'messages: 1–50 { from: "lead" | "us", body } items required' }, { status: 400 })

  try {
    switch (body.task) {
      case 'analyze_reply':
        return NextResponse.json(await analyzeReply({ messages, lead: str(body.lead, 120), company: str(body.company, 120) }))
      case 'draft_reply':
        return NextResponse.json(
          await draftReply({
            messages,
            lead: str(body.lead, 120),
            channel: body.channel === 'linkedin' ? 'linkedin' : 'email',
            instructions: str(body.instructions, 500),
          }),
        )
      default:
        return NextResponse.json({ error: 'task must be analyze_reply or draft_reply' }, { status: 400 })
    }
  } catch (err) {
    // Provider error bodies stay in the server log; the browser gets a plain message.
    console.error('AI task failed:', redact(err instanceof Error ? err.message : 'AI request failed'))
    return NextResponse.json({ error: 'The AI provider did not answer. Try again in a moment.' }, { status: 502 })
  }
}
