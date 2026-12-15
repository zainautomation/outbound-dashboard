'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/*
 * In-app alerts, WhatsApp-style: the dashboard polls /api/notifications and,
 * for every new positive reply, pops a toast, plays a short chime, shows a
 * desktop notification when the tab is in the background, and keeps an
 * unread count on the bell and in the tab title ("(2) Zutomate").
 */

export interface FeedItem {
  id: string
  at: number
  kind: 'positive' | 'warning'
  clientId: string
  clientName: string
  title: string
  detail?: string
  email?: string
  label?: string
  channel?: 'email' | 'linkedin'
  campaign?: string
  reply?: string
  ai?: { intent: string; urgency: string; summary: string; nextStep?: string }
}

const POLL_VISIBLE_MS = 30_000
const POLL_HIDDEN_MS = 120_000
const TOAST_MS = 12_000
const MAX_TOASTS = 3

const INTENT: Record<string, string> = {
  book_meeting: 'Wants a meeting',
  interested: 'Interested',
  question: 'Has a question',
  referral: 'Referral',
  not_now: 'Not now',
  not_interested: 'Not interested',
  other: 'Other',
}

const readKey = (user: string) => `zt:notif:read:${user}`
const MUTE_KEY = 'zt:notif:mute'

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function storageSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* private mode */
  }
}

/* ── Sound: a short two-note chime made with WebAudio (no audio file) ───── */

let audio: AudioContext | null = null

/** Browsers only allow sound after a user gesture: unlock on the first click/tap. */
function unlockAudio() {
  if (audio || typeof window === 'undefined') return
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return
  try {
    audio = new Ctor()
  } catch {
    audio = null
  }
}

function chime() {
  if (!audio) return
  if (audio.state === 'suspended') audio.resume().catch(() => {})
  const now = audio.currentTime
  ;[880, 1318.5].forEach((freq, i) => {
    const osc = audio!.createOscillator()
    const gain = audio!.createGain()
    osc.type = 'sine'
    osc.frequency.value = freq
    const start = now + i * 0.13
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.38)
    osc.connect(gain).connect(audio!.destination)
    osc.start(start)
    osc.stop(start + 0.4)
  })
}

/* ── Desktop notifications ──────────────────────────────────────────────── */

type Permission = NotificationPermission | 'unsupported'

function permissionNow(): Permission {
  return typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported'
}

function desktopNotify(item: FeedItem, onOpen: (item: FeedItem) => void) {
  if (permissionNow() !== 'granted') return
  try {
    const n = new Notification(item.kind === 'positive' ? `🎉 Positive reply · ${item.clientName}` : `⚠️ ${item.clientName}`, {
      body: [item.title, item.detail, item.reply ? `“${item.reply}”` : ''].filter(Boolean).join('\n').slice(0, 300),
      icon: '/icon.svg',
      tag: item.id, // the same alert never stacks twice
    })
    n.onclick = () => {
      window.focus()
      onOpen(item)
      n.close()
    }
  } catch {
    /* some mobile browsers only allow notifications from a service worker */
  }
}

/* ── The hook: polling, unread state, announcing new items ──────────────── */

export function useNotifications(username: string | null, onOpen: (item: FeedItem) => void) {
  const [items, setItems] = useState<FeedItem[]>([])
  const [lastRead, setLastRead] = useState(0)
  const [toasts, setToasts] = useState<FeedItem[]>([])
  const [muted, setMuted] = useState(false)
  const [permission, setPermission] = useState<Permission>('unsupported')
  const [enabled, setEnabled] = useState(true)
  const seen = useRef<Set<string> | null>(null)
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen
  const mutedRef = useRef(false)
  mutedRef.current = muted

  useEffect(() => {
    setMuted(storageGet(MUTE_KEY) === '1')
    setPermission(permissionNow())
    window.addEventListener('pointerdown', unlockAudio, { once: true })
    window.addEventListener('keydown', unlockAudio, { once: true })
    return () => {
      window.removeEventListener('pointerdown', unlockAudio)
      window.removeEventListener('keydown', unlockAudio)
    }
  }, [])

  const dismiss = useCallback((id: string) => setToasts(t => t.filter(x => x.id !== id)), [])
  const clearToasts = useCallback(() => setToasts([]), [])

  useEffect(() => {
    if (!username) return
    const user = username
    seen.current = null
    setItems([])
    setToasts([])
    const stored = Number(storageGet(readKey(user)) ?? '')
    let hasStored = Number.isFinite(stored) && stored > 0
    setLastRead(hasStored ? stored : 0)

    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function poll() {
      try {
        const res = await fetch('/api/notifications', { cache: 'no-store' })
        if (res.status === 401) {
          stopped = true // signed out; the dashboard handles the session
          return
        }
        if (!res.ok) return
        const body = (await res.json()) as { items?: FeedItem[]; enabled?: boolean }
        if (stopped) return
        const list = Array.isArray(body.items) ? body.items : []
        setEnabled(body.enabled !== false)
        setItems(list)

        if (!seen.current) {
          // First load: what is already there counts as known (no flood of pop-ups).
          seen.current = new Set(list.map(i => i.id))
          if (!hasStored) {
            // First visit on this browser: start from now, not from 50 old alerts.
            const newest = list[0]?.at ?? Date.now()
            storageSet(readKey(user), String(newest))
            setLastRead(newest)
            hasStored = true
          }
          return
        }
        const known = seen.current
        const fresh = list.filter(i => !known.has(i.id))
        for (const i of fresh) known.add(i.id)
        if (fresh.length === 0) return

        const shown = fresh.slice(0, MAX_TOASTS)
        if (!mutedRef.current) chime()
        if (document.hidden || !document.hasFocus()) shown.forEach(i => desktopNotify(i, it => onOpenRef.current(it)))
        setToasts(t => [...shown, ...t].slice(0, MAX_TOASTS))
        for (const i of shown) setTimeout(() => dismiss(i.id), TOAST_MS)
      } catch {
        /* offline: try again next round */
      } finally {
        if (!stopped) timer = setTimeout(poll, document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS)
      }
    }

    const onVisible = () => {
      if (document.hidden || stopped) return
      clearTimeout(timer)
      poll()
    }
    poll()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [username, dismiss])

  const unread = items.filter(i => i.at > lastRead).length

  // Unread count in the tab title, like WhatsApp Web.
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\)\s*/, '')
    document.title = unread > 0 ? `(${unread > 9 ? '9+' : unread}) ${base}` : base
  }, [unread])
  useEffect(
    () => () => {
      document.title = document.title.replace(/^\(\d+\+?\)\s*/, '')
    },
    [],
  )

  const markAllRead = useCallback(() => {
    const newest = items[0]?.at
    if (!username || !newest) return
    storageSet(readKey(username), String(newest))
    setLastRead(newest)
  }, [items, username])

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current
    storageSet(MUTE_KEY, next ? '1' : '0')
    setMuted(next)
    if (!next) {
      unlockAudio()
      chime() // a sample of what you'll hear
    }
  }, [])

  const requestDesktop = useCallback(async () => {
    if (permissionNow() === 'unsupported') return
    try {
      setPermission(await Notification.requestPermission())
    } catch {
      setPermission(permissionNow())
    }
  }, [])

  return { items, unread, lastRead, toasts, dismiss, clearToasts, markAllRead, muted, toggleMute, permission, requestDesktop, enabled }
}

export type NotificationsState = ReturnType<typeof useNotifications>

/* ── UI ─────────────────────────────────────────────────────────────────── */

function timeAgo(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

function BellIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Zm4 4a2 2 0 0 0 4 0"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** The bell with its unread badge, for the navy sidebar and mobile header. */
export function NotificationBell({ state, onClick, label = false }: { state: NotificationsState; onClick: () => void; label?: boolean }) {
  const { unread } = state
  return (
    <button
      onClick={onClick}
      aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
      className="press relative flex items-center gap-2 rounded-lg px-2 py-1.5"
      style={{ color: '#fff' }}>
      <span className="relative inline-flex">
        <BellIcon />
        {unread > 0 && (
          <span
            className="absolute -top-1.5 -right-2 min-w-[17px] h-[17px] px-1 rounded-full text-[10.5px] font-semibold flex items-center justify-center animate-pop"
            style={{ background: 'var(--green-bright)', color: 'var(--navy)' }}>
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </span>
      {label && (
        <span className="text-[13.5px]" style={{ color: 'var(--on-navy-soft)' }}>
          Notifications
        </span>
      )}
    </button>
  )
}

function ItemBody({ item, compact = false }: { item: FeedItem; compact?: boolean }) {
  if (item.kind === 'warning') {
    return (
      <>
        <div className="text-[13.5px] font-medium" style={{ color: 'var(--amber-ink)' }}>
          ⚠️ {item.clientName} · {item.title}
        </div>
        {item.detail && (
          <div className="text-[12.5px] mt-0.5" style={{ color: 'var(--ink-soft)' }}>
            {item.detail}
          </div>
        )}
      </>
    )
  }
  return (
    <>
      <div className="text-[13.5px] leading-snug" style={{ color: 'var(--ink)' }}>
        <span className="font-semibold">{item.title}</span>
        {item.detail && <span style={{ color: 'var(--ink-soft)' }}> · {item.detail}</span>}
      </div>
      <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--ink-muted)' }}>
        {item.clientName} · {item.channel === 'linkedin' ? 'LinkedIn' : 'Email'}
        {item.label ? ` · ${item.label}` : ''}
        {!compact && item.campaign ? ` · ${item.campaign}` : ''}
      </div>
      {item.reply && (
        <div
          className={`text-[12.5px] mt-1.5 rounded-lg px-2.5 py-1.5 ${compact ? 'line-clamp-2' : 'line-clamp-3'}`}
          style={{ background: 'var(--green-wash)', color: 'var(--ink)' }}>
          “{item.reply}”
        </div>
      )}
      {item.ai && (
        <div className="text-[12px] mt-1.5" style={{ color: 'var(--ink-soft)' }}>
          🤖 <span className="font-medium">{INTENT[item.ai.intent] ?? item.ai.intent}</span> · {item.ai.urgency} urgency
          {!compact && item.ai.nextStep ? ` · Next: ${item.ai.nextStep}` : ''}
        </div>
      )}
    </>
  )
}

/** Pop-ups in the bottom-right corner: newest nearest the corner, the oldest clipped on short screens. */
export function NotificationToasts({ state, onOpen }: { state: NotificationsState; onOpen: (item: FeedItem) => void }) {
  if (state.toasts.length === 0) return null
  return (
    <div
      className="fixed z-[70] bottom-4 right-4 left-4 sm:left-auto sm:w-[380px] max-h-[calc(100vh-2rem)] overflow-hidden flex flex-col-reverse gap-2.5"
      role="status"
      aria-live="polite">
      {state.toasts.map(item => (
        <div
          key={item.id}
          className="animate-slide-in rounded-2xl border p-3.5 pl-4 relative overflow-hidden"
          style={{ background: 'var(--surface)', borderColor: 'var(--line)', boxShadow: 'var(--shadow-lift)' }}>
          <span
            className="absolute left-0 top-0 bottom-0 w-1"
            style={{ background: item.kind === 'positive' ? 'var(--green-bright)' : 'var(--amber-ink)' }}
          />
          <div className="flex items-center justify-between mb-1.5">
            <span
              className="text-[11px] uppercase font-semibold"
              style={{ color: item.kind === 'positive' ? 'var(--green-ink)' : 'var(--amber-ink)', letterSpacing: '1px' }}>
              {item.kind === 'positive' ? '🎉 New positive reply' : 'Needs attention'}
            </span>
            <button
              onClick={() => state.dismiss(item.id)}
              aria-label="Dismiss"
              className="press text-[16px] leading-none px-1.5 rounded"
              style={{ color: 'var(--ink-muted)' }}>
              ×
            </button>
          </div>
          <ItemBody item={item} compact />
          <button
            onClick={() => {
              state.dismiss(item.id)
              onOpen(item)
            }}
            className="press mt-2.5 text-[12.5px] font-medium px-3 py-1.5 rounded-lg"
            style={{ background: 'var(--navy)', color: '#fff' }}>
            {item.kind === 'positive' ? 'Open reply' : 'Open client'}
          </button>
        </div>
      ))}
    </div>
  )
}

/** The list behind the bell: a panel sliding in from the right. */
export function NotificationPanel({
  state,
  open,
  onClose,
  onOpen,
}: {
  state: NotificationsState
  open: boolean
  onClose: () => void
  onOpen: (item: FeedItem) => void
}) {
  const { items, lastRead, markAllRead } = state
  // Opening the panel marks everything read; the "new" dots stay for this viewing.
  const [readAtOpen, setReadAtOpen] = useState(lastRead)
  const newestId = items[0]?.id
  useEffect(() => {
    if (!open) return
    setReadAtOpen(lastRead)
    markAllRead()
    state.clearToasts() // the panel lists them; pop-ups on top would cover it
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, newestId])

  if (!open) return null
  return (
    <div className="fixed inset-0 z-[60]">
      <div className="absolute inset-0" style={{ background: 'rgba(13,27,46,0.28)' }} onClick={onClose} />
      <aside
        className="animate-slide-in absolute right-0 top-0 h-full w-full sm:w-[420px] flex flex-col"
        style={{ background: 'var(--pearl)', boxShadow: 'var(--shadow-lift)' }}
        aria-label="Notifications">
        <div
          className="px-5 pt-5 pb-4 border-b flex items-center gap-3"
          style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}>
          <div className="flex-1">
            <div className="text-[17px] font-semibold" style={{ color: 'var(--ink)' }}>
              Notifications
            </div>
            <div className="text-[12px]" style={{ color: 'var(--ink-muted)' }}>
              Positive replies appear here the moment they land
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="press text-[22px] leading-none px-2 rounded"
            style={{ color: 'var(--ink-muted)' }}>
            ×
          </button>
        </div>

        <div className="px-5 py-3 flex flex-wrap gap-2 border-b" style={{ borderColor: 'var(--line)' }}>
          <button
            onClick={state.toggleMute}
            className="press text-[12px] px-3 py-1.5 rounded-full border"
            style={{ borderColor: 'var(--line-strong)', color: 'var(--ink-soft)', background: 'var(--surface)' }}>
            {state.muted ? '🔇 Sound off' : '🔔 Sound on'}
          </button>
          {state.permission === 'granted' ? (
            <span className="text-[12px] px-3 py-1.5 rounded-full" style={{ background: 'var(--green-wash)', color: 'var(--green-ink)' }}>
              ✓ Desktop alerts on
            </span>
          ) : state.permission === 'denied' ? (
            <span className="text-[12px] px-3 py-1.5" style={{ color: 'var(--ink-muted)' }}>
              Desktop alerts are blocked in this browser&apos;s site settings
            </span>
          ) : state.permission === 'default' ? (
            <button
              onClick={state.requestDesktop}
              className="press text-[12px] px-3 py-1.5 rounded-full"
              style={{ background: 'var(--orange)', color: '#fff' }}>
              Turn on desktop alerts
            </button>
          ) : null}
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-3">
          {!state.enabled ? (
            <Empty text="In-app alerts need the Redis store (KV_REST_API_URL) to be configured." />
          ) : items.length === 0 ? (
            <Empty text="No alerts yet. New positive replies will pop up here, with a sound." />
          ) : (
            items.map(item => (
              <button
                key={item.id}
                onClick={() => {
                  onClose()
                  onOpen(item)
                }}
                className="press w-full text-left rounded-xl px-3.5 py-3 mb-1.5 border relative"
                style={{ background: 'var(--surface)', borderColor: 'var(--line)' }}>
                {item.at > readAtOpen && (
                  <span
                    className="absolute right-3 top-3.5 w-2 h-2 rounded-full"
                    style={{ background: 'var(--green-bright)' }}
                    aria-label="New"
                  />
                )}
                <div className="text-[11px] mb-1" style={{ color: 'var(--ink-muted)' }}>
                  {timeAgo(item.at)}
                </div>
                <ItemBody item={item} />
              </button>
            ))
          )}
        </div>
      </aside>
    </div>
  )
}

function Empty({ text }: { text: string }) {
  return (
    <div className="text-center px-6 py-16 text-[13px]" style={{ color: 'var(--ink-muted)' }}>
      <div
        className="mx-auto mb-3 w-10 h-10 rounded-full flex items-center justify-center"
        style={{ background: 'var(--navy-wash)', color: 'var(--ink-soft)' }}>
        <BellIcon />
      </div>
      {text}
    </div>
  )
}
