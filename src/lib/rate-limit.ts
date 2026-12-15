import type { NextRequest } from 'next/server'
import { count, hit } from './alerts/store'

/*
 * Rate limits shared by every server instance (Redis when configured; per
 * instance memory otherwise). A store outage never locks users out: limits
 * then fail open and the error is logged.
 */

/** The caller's IP as Vercel reports it (first x-forwarded-for hop). */
export function clientIp(req: NextRequest): string {
  return (req.headers.get('x-forwarded-for')?.split(',')[0] ?? req.headers.get('x-real-ip') ?? 'unknown').trim()
}

const LOGIN_WINDOW_SECONDS = 15 * 60
/** Failed sign-ins allowed per IP + username, and per IP across usernames, per window. */
const LOGIN_MAX_PER_USER = 5
const LOGIN_MAX_PER_IP = 25

function loginKeys(ip: string, username: string): [string, string] {
  return [`rl:login:ip:${ip}`, `rl:login:user:${ip}:${username.toLowerCase().slice(0, 100)}`]
}

/** Seconds to wait before another attempt, or 0 when allowed. */
export async function loginBlocked(ip: string, username: string): Promise<number> {
  try {
    const [ipKey, userKey] = loginKeys(ip, username)
    const [byIp, byUser] = await Promise.all([count(ipKey), count(userKey)])
    return byIp >= LOGIN_MAX_PER_IP || byUser >= LOGIN_MAX_PER_USER ? LOGIN_WINDOW_SECONDS : 0
  } catch (err) {
    console.error('Login rate limit unavailable:', err instanceof Error ? err.message : err)
    return 0
  }
}

export async function recordLoginFailure(ip: string, username: string): Promise<void> {
  const [ipKey, userKey] = loginKeys(ip, username)
  await Promise.all([hit(ipKey, LOGIN_WINDOW_SECONDS), hit(userKey, LOGIN_WINDOW_SECONDS)]).catch(() => {})
}

/** Fixed-window limiter: true when the call is allowed. */
export async function allow(key: string, max: number, windowSeconds: number): Promise<boolean> {
  try {
    return (await hit(`rl:${key}`, windowSeconds)) <= max
  } catch (err) {
    console.error('Rate limit unavailable:', err instanceof Error ? err.message : err)
    return true
  }
}
