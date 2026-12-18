import { createHmac, scryptSync, timingSafeEqual } from 'crypto'
import type { NextRequest, NextResponse } from 'next/server'
import { getAdminCredentials, getClients } from './clients'

/**
 * Login survives a page refresh through a signed, httpOnly session cookie.
 * The browser never holds the password after sign-in; every data route
 * resolves the caller from this cookie instead.
 *
 * The cookie is `base64url(payload).base64url(hmac)`. The signing secret is
 * SESSION_SECRET when set (set it in production); otherwise it is derived
 * from every configured credential with scrypt, so a cookie cannot be used as
 * a fast offline oracle for guessing passwords.
 *
 * Each cookie carries a fingerprint of the password it was issued for
 * (`pv`), so changing a password signs that user out everywhere.
 */

export const SESSION_COOKIE = 'zt_session'
const MAX_AGE_SECONDS = 7 * 24 * 60 * 60

type Identity = { role: 'admin'; username: string } | { role: 'user'; username: string; clientId: string }

export type SessionClaims = Identity & { exp: number; pv?: string }

let derived: { material: string; key: string } | undefined

function secret(): string {
  const configured = process.env.SESSION_SECRET?.trim()
  if (configured) return configured
  const admin = getAdminCredentials()
  const material = [
    admin ? `${admin.username}:${admin.password}` : '',
    ...getClients().map(c => `${c.id}:${c.username}:${c.password}`),
  ].join('|')
  if (derived?.material !== material) {
    derived = { material, key: scryptSync(material, 'zutomate-session', 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 << 20 }).toString('hex') }
  }
  return derived.key
}

/** Short HMAC of the current password: a password change invalidates old cookies. */
function passwordVersion(identity: Identity): string | null {
  const password =
    identity.role === 'admin'
      ? getAdminCredentials()?.password
      : getClients().find(c => c.id === identity.clientId)?.password
  if (!password) return null
  return createHmac('sha256', secret()).update(`pv|${identity.username}|${password}`).digest('base64url').slice(0, 16)
}

function sign(data: string): string {
  return createHmac('sha256', secret()).update(data).digest('base64url')
}

/**
 * Signs a value for a link that must work without a session (e.g. an image
 * Slack fetches). `purpose` keeps these signatures apart from session tokens.
 */
export function signValue(purpose: string, value: string): string {
  return sign(`${purpose}|${value}`).slice(0, 32)
}

export function createSessionToken(claims: Identity): string {
  const payload = { ...claims, exp: Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS, pv: passwordVersion(claims) ?? undefined }
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${data}.${sign(data)}`
}

/** Returns the claims of a valid, unexpired token whose identity still exists. */
export function verifySessionToken(token: string | undefined): SessionClaims | null {
  if (!token) return null
  const [data, signature] = token.split('.')
  if (!data || !signature) return null

  const expected = Buffer.from(sign(data))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null

  let claims: SessionClaims
  try {
    claims = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof claims.exp !== 'number' || claims.exp < Date.now() / 1000) return null

  // A removed client, renamed admin or changed password loses access even with a valid signature.
  let identityOk: boolean
  if (claims.role === 'admin') {
    const admin = getAdminCredentials()
    identityOk = Boolean(admin && admin.username === claims.username)
  } else {
    const client = getClients().find(c => c.id === claims.clientId)
    identityOk = Boolean(client && client.username === claims.username)
  }
  if (!identityOk) return null
  const pv = passwordVersion(claims)
  if (!pv || typeof claims.pv !== 'string' || claims.pv.length !== pv.length) return null
  return timingSafeEqual(Buffer.from(claims.pv), Buffer.from(pv)) ? claims : null
}

export function readSession(req: NextRequest): SessionClaims | null {
  return verifySessionToken(req.cookies.get(SESSION_COOKIE)?.value)
}

export function setSessionCookie(res: NextResponse, token: string): void {
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: MAX_AGE_SECONDS,
  })
}

export function clearSessionCookie(res: NextResponse): void {
  res.cookies.set(SESSION_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 })
}
