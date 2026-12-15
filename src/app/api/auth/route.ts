import { NextRequest, NextResponse } from 'next/server'
import { authResponse } from '@/lib/authorize'
import { findClientByCredentials, isAdmin } from '@/lib/clients'
import { clientIp, loginBlocked, recordLoginFailure } from '@/lib/rate-limit'
import {
  clearSessionCookie,
  createSessionToken,
  readSession,
  setSessionCookie,
  verifySessionToken,
} from '@/lib/session'

/** GET: restore the signed-in session from its cookie (used on page load). */
export async function GET(req: NextRequest) {
  const session = readSession(req)
  const body = session && authResponse(session)
  if (!body) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  return NextResponse.json(body)
}

/** POST: sign in with username + password; sets the session cookie. */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { username?: unknown; password?: unknown } | null
  const username = typeof body?.username === 'string' ? body.username.slice(0, 200) : ''
  const password = typeof body?.password === 'string' ? body.password.slice(0, 200) : ''
  if (!username || !password) return NextResponse.json({ error: 'Username and password are required' }, { status: 400 })

  // Brute-force protection: a few failures per IP + username, then a 15-minute wait.
  const ip = clientIp(req)
  const wait = await loginBlocked(ip, username)
  if (wait > 0) {
    return NextResponse.json(
      { error: 'Too many failed sign-in attempts. Try again in 15 minutes.' },
      { status: 429, headers: { 'Retry-After': String(wait) } },
    )
  }

  const token = isAdmin(username, password)
    ? createSessionToken({ role: 'admin', username })
    : (() => {
        const client = findClientByCredentials(username, password)
        return client ? createSessionToken({ role: 'user', username, clientId: client.id }) : null
      })()

  const session = verifySessionToken(token ?? undefined)
  const auth = session && authResponse(session)
  if (!token || !auth) {
    await recordLoginFailure(ip, username)
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
  }

  const res = NextResponse.json(auth)
  setSessionCookie(res, token)
  return res
}

/** DELETE: sign out. */
export async function DELETE() {
  const res = NextResponse.json({ ok: true })
  clearSessionCookie(res)
  return res
}
