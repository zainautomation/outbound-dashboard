'use client'

import { useEffect } from 'react'

/**
 * Last-resort screen when the dashboard crashes while rendering (for example a
 * saved snapshot from an older version). Clears the saved snapshots so the
 * next load starts clean, and offers a way back in.
 */
export default function ErrorScreen({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error)
    try {
      Object.keys(localStorage)
        .filter(k => k.startsWith('zt:snap:'))
        .forEach(k => localStorage.removeItem(k))
    } catch {
      // Storage blocked: nothing to clear.
    }
  }, [error])

  return (
    <main className="min-h-screen flex items-center justify-center p-6" style={{ background: 'var(--pearl)' }}>
      <div className="max-w-md w-full rounded-2xl border p-6 text-center" style={{ background: 'var(--surface)', borderColor: 'var(--line)' }}>
        <h1 className="font-display text-xl font-semibold mb-2" style={{ color: 'var(--ink)' }}>
          Something went wrong
        </h1>
        <p className="text-sm mb-5" style={{ color: 'var(--ink-soft)' }}>
          The dashboard hit an unexpected error. Your saved view was reset; reloading usually fixes it.
        </p>
        <div className="flex gap-2 justify-center">
          <button onClick={() => reset()} className="btn-orange press text-sm font-medium px-4 py-2 rounded-full">
            Try again
          </button>
          <button
            onClick={() => {
              window.location.hash = ''
              window.location.reload()
            }}
            className="press text-sm font-medium px-4 py-2 rounded-full border"
            style={{ borderColor: 'var(--line-strong)', color: 'var(--ink)' }}>
            Reload
          </button>
        </div>
      </div>
    </main>
  )
}
