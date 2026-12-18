import { NextRequest, NextResponse } from 'next/server'
import { ImageResponse } from 'next/og'
import { safeEqual } from '@/lib/clients'
import { getJson } from '@/lib/alerts/store'
import { snapshotKey, snapshotSignature, type DailySnapshot } from '@/lib/alerts/daily'

/*
 * The daily summary as a PNG card, for the Slack image block. Slack fetches it
 * without a session, so the link carries a signature of the snapshot id; the
 * snapshot itself (numbers and warning titles only) is read from the store.
 */

export const dynamic = 'force-dynamic'

const WIDTH = 1200
const MAX_CLIENTS = 40
const CARD_HEIGHT = 225

const C = {
  bg: '#f4f6fb',
  ink: '#0f172a',
  muted: '#64748b',
  line: '#e2e8f0',
  brand: '#1e293b',
  bar: '#6366f1',
  ok: { bg: '#dcfce7', fg: '#166534' },
  warn: { bg: '#fef3c7', fg: '#92400e' },
  bad: { bg: '#fee2e2', fg: '#991b1b' },
}

const n = (v: number | undefined) => (v ?? 0).toLocaleString('en-US')
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

function Stat({ label, value, big = false }: { label: string; value: string; big?: boolean }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1 }}>
      <div style={{ fontSize: big ? 34 : 24, fontWeight: 700, color: C.ink }}>{value}</div>
      <div style={{ fontSize: big ? 16 : 14, color: C.muted, marginTop: 2 }}>{label}</div>
    </div>
  )
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id') ?? ''
  const sig = req.nextUrl.searchParams.get('sig') ?? ''
  if (!/^[\w-]{8,40}$/.test(id) || !safeEqual(sig, snapshotSignature(id))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const snap = await getJson<DailySnapshot>(snapshotKey(id)).catch(() => null)
  if (!snap) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const clients = snap.clients.slice(0, MAX_CLIENTS)
  const hidden = snap.clients.length - clients.length
  const attention = snap.clients.filter(c => c.failed || c.warnings.length).length
  const maxSent = Math.max(1, ...clients.map(c => c.day?.sent ?? 0))
  const rows = Math.ceil(clients.length / 2)
  const height = 120 + 150 + rows * (CARD_HEIGHT + 20) + (hidden ? 50 : 0) + 40

  return new ImageResponse(
    (
      <div style={{ display: 'flex', flexDirection: 'column', width: WIDTH, height, background: C.bg, fontFamily: 'sans-serif' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: C.brand, color: 'white', padding: '28px 40px', height: 120 }}>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: 34, fontWeight: 700 }}>Daily outbound summary</div>
            <div style={{ fontSize: 20, color: '#cbd5e1', marginTop: 4 }}>{snap.label}</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
            <div style={{ fontSize: 22 }}>{`${snap.clients.length} client${snap.clients.length === 1 ? '' : 's'}`}</div>
            <div style={{ fontSize: 18, color: attention ? '#fcd34d' : '#86efac', marginTop: 4 }}>
              {attention ? `${attention} need${attention === 1 ? 's' : ''} attention` : 'All clients healthy'}
            </div>
          </div>
        </div>

        {/* Totals */}
        <div style={{ display: 'flex', margin: '24px 40px 0', padding: '22px 28px', background: 'white', borderRadius: 16, border: `1px solid ${C.line}` }}>
          <Stat big label="Emails sent" value={n(snap.totals.sent)} />
          <Stat big label="Replies" value={n(snap.totals.replies)} />
          <Stat big label="Positive" value={n(snap.totals.positive)} />
          <Stat big label="Out of office" value={n(snap.totals.outOfOffice)} />
          <Stat big label="Bounces" value={n(snap.totals.bounces)} />
          <Stat big label="Untouched leads" value={n(snap.totals.untouched)} />
        </div>

        {/* Client cards, two per row */}
        <div style={{ display: 'flex', flexWrap: 'wrap', margin: '20px 30px 0', width: WIDTH - 60 }}>
          {clients.map((c, i) => {
            const tone = c.failed ? C.bad : c.warnings.length ? C.warn : C.ok
            const status = c.failed ? 'Could not load' : c.warnings.length ? `${c.warnings.length} warning${c.warnings.length === 1 ? '' : 's'}` : 'All good'
            const share = Math.round(((c.day?.sent ?? 0) / maxSent) * 100)
            return (
              <div
                key={i}
                style={{ display: 'flex', flexDirection: 'column', width: 550, height: CARD_HEIGHT, margin: 10, padding: '20px 24px', background: 'white', borderRadius: 16, border: `1px solid ${C.line}`, borderLeft: `6px solid ${tone.fg}` }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <div style={{ fontSize: 24, fontWeight: 700, color: C.ink }}>{cut(c.name, 30)}</div>
                    <div style={{ fontSize: 14, color: C.muted, marginTop: 2 }}>
                      {[c.platform, c.campaigns !== undefined && `${c.campaigns} active campaign${c.campaigns === 1 ? '' : 's'}`, c.mailboxes !== undefined && `${c.mailboxes} mailboxes`].filter(Boolean).join('  ·  ')}
                    </div>
                  </div>
                  <div style={{ display: 'flex', fontSize: 15, fontWeight: 700, color: tone.fg, background: tone.bg, padding: '6px 14px', borderRadius: 999 }}>{status}</div>
                </div>

                {c.failed ? (
                  <div style={{ display: 'flex', fontSize: 18, color: C.bad.fg, marginTop: 30 }}>The platform did not return data for this client.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <div style={{ display: 'flex', marginTop: 16 }}>
                      <Stat label="Sent" value={n(c.day?.sent)} />
                      <Stat label="Replies" value={n(c.day?.replies)} />
                      <Stat label="Positive" value={n(c.day?.positive)} />
                      <Stat label="OOO" value={n(c.day?.outOfOffice)} />
                      <Stat label="Bounces" value={n(c.day?.bounces)} />
                      <Stat label="Left" value={n(c.untouched)} />
                    </div>
                    <div style={{ display: 'flex', height: 8, background: C.line, borderRadius: 4, marginTop: 12 }}>
                      <div style={{ display: 'flex', width: `${Math.max(share, 1)}%`, background: C.bar, borderRadius: 4 }} />
                    </div>
                    {c.linkedin && (
                      <div style={{ display: 'flex', fontSize: 14, color: C.muted, marginTop: 8 }}>
                        {`LinkedIn: ${n(c.linkedin.connections)} invites · ${n(c.linkedin.accepted)} accepted · ${n(c.linkedin.replies)} replies`}
                      </div>
                    )}
                    {c.warnings.slice(0, c.linkedin ? 1 : 2).map((w, j) => (
                      <div key={j} style={{ display: 'flex', fontSize: 14, color: C.warn.fg, marginTop: 6 }}>{`! ${cut(w, 70)}`}</div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {hidden > 0 && (
          <div style={{ display: 'flex', fontSize: 18, color: C.muted, margin: '10px 40px' }}>{`…and ${hidden} more clients in the Control Panel`}</div>
        )}
      </div>
    ),
    { width: WIDTH, height, headers: { 'Cache-Control': 'private, max-age=86400' } },
  )
}
