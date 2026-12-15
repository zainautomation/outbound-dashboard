import { NextRequest, NextResponse } from 'next/server'
import { feedConfigured, feedFor } from '@/lib/alerts/feed'
import { readSession } from '@/lib/session'

export const dynamic = 'force-dynamic'

/**
 * GET: the newest in-app alerts for the signed-in user (bell, pop-ups and
 * desktop notifications poll this). Clients see only their own positive
 * replies; admins see every client plus warnings.
 */
export async function GET(req: NextRequest) {
  const session = readSession(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!feedConfigured()) return NextResponse.json({ items: [], enabled: false }, { headers: { 'Cache-Control': 'no-store' } })
  try {
    const items = await feedFor(session)
    return NextResponse.json({ items, enabled: true }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('Notification feed read failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Notifications are unavailable right now' }, { status: 503 })
  }
}
