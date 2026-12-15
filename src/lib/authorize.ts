import type { NextRequest } from 'next/server'
import { Client, getClients, toSummary } from './clients'
import { readSession, type SessionClaims } from './session'
import type { AuthResponse } from './types'

/**
 * MCP URLs embed the client's API key, and errors surface in the browser —
 * strip every configured URL out before anything is logged or returned.
 */
export function redact(message: string): string {
  let safe = message
  const secrets: (string | undefined)[] = []
  for (const { mcpUrl, linkedinMcpUrl } of getClients()) {
    secrets.push(mcpUrl, linkedinMcpUrl, ...urlSecrets(mcpUrl), ...urlSecrets(linkedinMcpUrl))
  }
  // Other server-only secrets, in case a library ever echoes one.
  for (const name of ['GROQ_API_KEY', 'OPENROUTER_API_KEY', 'SLACK_WEBHOOK_URL', 'CRON_SECRET', 'ALERTS_WEBHOOK_SECRET', 'SESSION_SECRET', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']) {
    secrets.push(process.env[name]?.trim())
  }
  // Longest first, so a full URL is replaced before the key inside it.
  for (const secret of secrets.filter((s): s is string => Boolean(s && s.length >= 12)).sort((a, b) => b.length - a.length)) {
    safe = safe.split(secret).join('[redacted]')
  }
  return safe
}

/**
 * A key can also leak on its own: in the query (HeyReach's xMcpKey,
 * Smartlead's api key) or as a path segment (Instantly's /mcp/KEY), raw or
 * URL-decoded.
 */
function urlSecrets(url: string | undefined): string[] {
  if (!url) return []
  const [base, query = ''] = url.split('?')
  const path = base.replace(/^[a-z]+:\/\/[^/]+/i, '').split('/')
  const parts = [...path, ...query.split('&').map(pair => (pair.includes('=') ? pair.split(/=(.*)/)[1] : pair))]
  return parts.flatMap(raw => {
    if (!raw || raw.length < 16) return []
    try {
      return [raw, decodeURIComponent(raw)]
    } catch {
      return [raw]
    }
  })
}

/**
 * Resolves the client whose data the caller may read, or null. Admins may
 * read any client; a client user is pinned to their own workspace regardless
 * of the clientId they ask for.
 */
export function authorizeClient(req: NextRequest, clientId: string): Client | null {
  const session = readSession(req)
  if (!session) return null
  const id = session.role === 'admin' ? clientId : session.clientId
  if (session.role === 'user' && clientId !== session.clientId) return null
  return getClients().find(c => c.id === id) ?? null
}

/** Admin-only routes: returns every client, or null when not an admin. */
export function authorizeAdmin(req: NextRequest): Client[] | null {
  return readSession(req)?.role === 'admin' ? getClients() : null
}

/** What the browser needs to render a signed-in session. */
export function authResponse(session: SessionClaims): AuthResponse | null {
  if (session.role === 'admin') {
    return { role: 'admin', username: session.username, clients: getClients().map(toSummary) }
  }
  const client = getClients().find(c => c.id === session.clientId)
  return client
    ? { role: 'user', username: session.username, clientId: client.id, client: toSummary(client) }
    : null
}
