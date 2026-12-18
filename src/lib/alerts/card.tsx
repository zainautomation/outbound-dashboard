import { ImageResponse } from 'next/og'
import type { DailySnapshot } from './daily'

/*
 * Draws the daily summary as a PNG card in the Zutomate brand (navy, orange
 * accent, pearl background, Bricolage Grotesque + DM Sans, official logo).
 * Served by /api/alerts/daily/image. Fonts and logo come from /public/brand.
 */

const WIDTH = 1200
const MAX_CLIENTS = 30
const MAX_CAMPAIGNS = 5

const Z = {
  navy: '#0D1B2E',
  navyCard: '#16233A',
  orange: '#F26522',
  pearl: '#F7F5F1',
  white: '#FFFFFF',
  ink: '#0D1B2E',
  muted: '#5B6577',
  line: '#E6E2DA',
  ok: { bg: '#E3F4EA', fg: '#1D7A46' },
  warn: { bg: '#FDEBDD', fg: '#B4470F' },
  bad: { bg: '#FBE2E2', fg: '#A32020' },
}

const HEAD = 'Bricolage Grotesque'
const BODY = 'DM Sans'

const FONT_FILES = [
  { name: HEAD, file: 'bricolage-grotesque-700.ttf', weight: 700 },
  { name: HEAD, file: 'bricolage-grotesque-600.ttf', weight: 600 },
  { name: BODY, file: 'dm-sans-400.ttf', weight: 400 },
  { name: BODY, file: 'dm-sans-500.ttf', weight: 500 },
  { name: BODY, file: 'dm-sans-700.ttf', weight: 700 },
] as const

type Font = { name: string; data: ArrayBuffer; weight: 400 | 500 | 600 | 700; style: 'normal' }
let fontCache: Promise<Font[]> | undefined

/** Brand fonts from /public/brand, fetched once per instance. */
function loadFonts(origin: string): Promise<Font[]> {
  fontCache ??= Promise.all(
    FONT_FILES.map(async f => {
      const res = await fetch(`${origin}/brand/${f.file}`)
      if (!res.ok) throw new Error(`font ${f.file}: ${res.status}`)
      return { name: f.name, data: await res.arrayBuffer(), weight: f.weight, style: 'normal' as const }
    }),
  ).catch(err => {
    fontCache = undefined
    throw err
  })
  return fontCache
}

const n = (v: number | undefined) => (v ?? 0).toLocaleString('en-US')
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

type ClientCard = DailySnapshot['clients'][number]

/** Card height, so the canvas can be sized before drawing (satori needs a fixed height). */
function cardHeight(c: ClientCard): number {
  if (c.failed) return 170
  const campaigns = Math.min(c.campaignRows?.length ?? 0, MAX_CAMPAIGNS)
  return 196 + (campaigns ? 40 + campaigns * 30 : 0) + (c.linkedin ? 28 : 0) + Math.min(c.warnings.length, 2) * 24
}

function Stat({ label, value, big = false, accent = false }: { label: string; value: string; big?: boolean; accent?: boolean }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1 }}>
      <div style={{ fontFamily: HEAD, fontWeight: 700, fontSize: big ? 38 : 26, color: accent ? Z.orange : big ? Z.white : Z.ink }}>{value}</div>
      <div style={{ fontFamily: BODY, fontWeight: 500, fontSize: big ? 15 : 13, color: big ? '#AEB7C6' : Z.muted, marginTop: 2 }}>{label}</div>
    </div>
  )
}

export async function renderCard(snap: DailySnapshot, origin: string): Promise<ImageResponse> {
  const fonts = await loadFonts(origin)
  const clients = snap.clients.slice(0, MAX_CLIENTS)
  const hidden = snap.clients.length - clients.length
  const attention = snap.clients.filter(c => c.failed || c.warnings.length).length
  const maxSent = Math.max(1, ...clients.map(c => c.day?.sent ?? 0))

  let gridHeight = 0
  for (let i = 0; i < clients.length; i += 2) {
    gridHeight += Math.max(cardHeight(clients[i]), clients[i + 1] ? cardHeight(clients[i + 1]) : 0) + 20
  }
  const height = 150 + 150 + gridHeight + (hidden ? 40 : 0) + 110

  return new ImageResponse(
    (
      <div style={{ display: 'flex', flexDirection: 'column', width: WIDTH, height, background: Z.pearl, fontFamily: BODY, color: Z.ink }}>
        {/* Header: kicker, title with the orange accent word, date and status */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', background: Z.navy, padding: '34px 48px 30px', height: 150 }}>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: 2, color: Z.orange }}>DAILY REPORT</div>
            <div style={{ display: 'flex', fontFamily: HEAD, fontWeight: 700, fontSize: 44, color: Z.white, marginTop: 6 }}>
              <span>Outbound</span>
              <span style={{ color: Z.orange, marginLeft: 12 }}>summary</span>
            </div>
            <div style={{ fontSize: 19, color: '#AEB7C6', marginTop: 4 }}>{`${snap.label} · ${snap.clients.length} client${snap.clients.length === 1 ? '' : 's'}`}</div>
          </div>
          <div
            style={{
              display: 'flex',
              fontSize: 17,
              fontWeight: 700,
              padding: '10px 18px',
              borderRadius: 999,
              background: attention ? Z.orange : Z.navyCard,
              color: Z.white,
            }}
          >
            {attention ? `${attention} need${attention === 1 ? 's' : ''} attention` : 'All clients healthy'}
          </div>
        </div>

        {/* Totals on a navy card */}
        <div style={{ display: 'flex', margin: '24px 48px 0', padding: '24px 30px', background: Z.navyCard, borderRadius: 20 }}>
          <Stat big label="Emails sent" value={n(snap.totals.sent)} />
          <Stat big label="Replies" value={n(snap.totals.replies)} />
          <Stat big accent label="Positive" value={n(snap.totals.positive)} />
          <Stat big label="Out of office" value={n(snap.totals.outOfOffice)} />
          <Stat big label="Bounces" value={n(snap.totals.bounces)} />
          <Stat big label="Untouched leads" value={n(snap.totals.untouched)} />
        </div>

        {/* Client cards, two per row */}
        <div style={{ display: 'flex', flexWrap: 'wrap', margin: '20px 38px 0', width: WIDTH - 76 }}>
          {clients.map((c, i) => {
            const tone = c.failed ? Z.bad : c.warnings.length ? Z.warn : Z.ok
            const status = c.failed ? 'Could not load' : c.warnings.length ? `${c.warnings.length} warning${c.warnings.length === 1 ? '' : 's'}` : 'All good'
            const share = Math.round(((c.day?.sent ?? 0) / maxSent) * 100)
            const pair = clients[i % 2 === 0 ? i + 1 : i - 1]
            const h = Math.max(cardHeight(c), pair ? cardHeight(pair) : 0)
            const campaigns = (c.campaignRows ?? []).slice(0, MAX_CAMPAIGNS)
            return (
              <div
                key={i}
                style={{ display: 'flex', flexDirection: 'column', width: 542, height: h, margin: 10, padding: '22px 26px', background: Z.white, borderRadius: 20, border: `1px solid ${Z.line}` }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <div style={{ fontFamily: HEAD, fontWeight: 700, fontSize: 25 }}>{cut(c.name, 28)}</div>
                    <div style={{ fontSize: 13, color: Z.muted, marginTop: 3 }}>
                      {[c.platform, c.campaigns !== undefined && `${c.campaigns} active campaign${c.campaigns === 1 ? '' : 's'}`, c.mailboxes !== undefined && `${c.mailboxes} mailboxes`]
                        .filter(Boolean)
                        .join('  ·  ')}
                    </div>
                  </div>
                  <div style={{ display: 'flex', fontSize: 14, fontWeight: 700, color: tone.fg, background: tone.bg, padding: '6px 14px', borderRadius: 999 }}>{status}</div>
                </div>

                {c.failed ? (
                  <div style={{ display: 'flex', fontSize: 17, color: Z.bad.fg, marginTop: 26 }}>The platform did not return data for this client.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <div style={{ display: 'flex', marginTop: 16 }}>
                      <Stat label="Sent" value={n(c.day?.sent)} />
                      <Stat label="Replies" value={n(c.day?.replies)} />
                      <Stat accent label="Positive" value={n(c.day?.positive)} />
                      <Stat label="OOO" value={n(c.day?.outOfOffice)} />
                      <Stat label="Bounces" value={n(c.day?.bounces)} />
                      <Stat label="Left" value={n(c.untouched)} />
                    </div>
                    <div style={{ display: 'flex', height: 6, background: Z.line, borderRadius: 3, marginTop: 12 }}>
                      <div style={{ display: 'flex', width: `${Math.max(share, 1)}%`, background: Z.orange, borderRadius: 3 }} />
                    </div>

                    {campaigns.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', marginTop: 14 }}>
                        <div style={{ display: 'flex', fontSize: 12, fontWeight: 700, color: Z.muted, letterSpacing: 1, paddingBottom: 6, borderBottom: `1px solid ${Z.line}` }}>
                          <div style={{ display: 'flex', flex: 1 }}>CAMPAIGN</div>
                          <div style={{ display: 'flex', width: 62, justifyContent: 'flex-end' }}>SENT</div>
                          <div style={{ display: 'flex', width: 52, justifyContent: 'flex-end' }}>REP</div>
                          <div style={{ display: 'flex', width: 52, justifyContent: 'flex-end' }}>POS</div>
                          <div style={{ display: 'flex', width: 66, justifyContent: 'flex-end' }}>LEFT</div>
                        </div>
                        {campaigns.map((r, j) => (
                          <div key={j} style={{ display: 'flex', fontSize: 15, height: 30, alignItems: 'center', borderBottom: j < campaigns.length - 1 ? `1px solid ${Z.line}` : 'none' }}>
                            <div style={{ display: 'flex', flex: 1, color: Z.ink }}>{cut(r.name, 30)}</div>
                            <div style={{ display: 'flex', width: 62, justifyContent: 'flex-end' }}>{n(r.day.sent)}</div>
                            <div style={{ display: 'flex', width: 52, justifyContent: 'flex-end' }}>{n(r.day.replies)}</div>
                            <div style={{ display: 'flex', width: 52, justifyContent: 'flex-end', color: r.day.positive ? Z.orange : Z.ink, fontWeight: r.day.positive ? 700 : 400 }}>
                              {n(r.day.positive)}
                            </div>
                            <div style={{ display: 'flex', width: 66, justifyContent: 'flex-end', color: Z.muted }}>{n(r.left)}</div>
                          </div>
                        ))}
                      </div>
                    )}

                    {c.linkedin && (
                      <div style={{ display: 'flex', fontSize: 14, color: Z.muted, marginTop: 10 }}>
                        {`LinkedIn: ${n(c.linkedin.connections)} invites · ${n(c.linkedin.accepted)} accepted · ${n(c.linkedin.replies)} replies`}
                      </div>
                    )}
                    {c.warnings.slice(0, 2).map((w, j) => (
                      <div key={j} style={{ display: 'flex', alignItems: 'center', fontSize: 14, color: Z.warn.fg, marginTop: 8 }}>
                        <div style={{ display: 'flex', width: 7, height: 7, borderRadius: 4, background: Z.orange, marginRight: 8 }} />
                        {cut(w, 64)}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {hidden > 0 && (
          <div style={{ display: 'flex', fontSize: 17, color: Z.muted, margin: '10px 48px' }}>{`…and ${hidden} more clients in the Control Panel`}</div>
        )}

        {/* Footer: official logo bottom-left, source bottom-right */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: 'auto 48px 0', padding: '28px 0 34px' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`${origin}/brand/zutomate-logo-navy.png`} width={190} height={34} alt="Zutomate" />
          <div style={{ display: 'flex', fontSize: 14, color: Z.muted }}>{`Source: Instantly, Smartlead and HeyReach · ${snap.label} (UTC)`}</div>
        </div>
      </div>
    ),
    { width: WIDTH, height, fonts, headers: { 'Cache-Control': 'private, max-age=86400' } },
  )
}
