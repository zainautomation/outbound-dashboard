import { NextRequest, NextResponse } from 'next/server'
import { safeEqual } from '@/lib/clients'
import { getJson } from '@/lib/alerts/store'
import { snapshotKey, snapshotSignature, type DailySnapshot } from '@/lib/alerts/daily'
import { renderCard } from '@/lib/alerts/card'

/*
 * The daily summary card for the Slack image block. Slack fetches it without
 * a session, so the link carries a signature of the snapshot id; the snapshot
 * (numbers, campaign names and warning titles only) is read from the store.
 */

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id') ?? ''
  const sig = req.nextUrl.searchParams.get('sig') ?? ''
  if (!/^[\w-]{8,40}$/.test(id) || !safeEqual(sig, snapshotSignature(id))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const snap = await getJson<DailySnapshot>(snapshotKey(id)).catch(() => null)
  if (!snap) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return renderCard(snap, req.nextUrl.origin)
}

