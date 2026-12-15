import { createHash, timingSafeEqual } from 'crypto'
import { detectProvider, isProviderId } from './providers'
import type { ClientSummary, ProviderId } from './types'

export interface Client extends ClientSummary {
  mcpUrl: string
  /** HeyReach MCP URL for LinkedIn outreach, when configured. */
  linkedinMcpUrl?: string
  username: string
  password: string
}

/** Env values are trimmed — a stray space in a NAME reaches the UI otherwise. */
function env(key: string): string | undefined {
  return process.env[key]?.trim() || undefined
}

/**
 * Clients are declared entirely through env vars, so onboarding one needs no
 * code change: CLIENT_{ID}_NAME / _MCP_URL / _USERNAME / _PASSWORD, plus an
 * optional _PROVIDER ('instantly' | 'smartlead') when the MCP host is
 * ambiguous, and an optional _LINKEDIN_MCP_URL (HeyReach). Entries missing any required key are skipped rather than
 * half-configured.
 */
export function getClients(): Client[] {
  const ids = Object.keys(process.env)
    .filter(k => k.startsWith('CLIENT_') && k.endsWith('_NAME'))
    .map(k => k.slice('CLIENT_'.length, -'_NAME'.length))

  return ids.flatMap(id => {
    const name = env(`CLIENT_${id}_NAME`)
    const mcpUrl = env(`CLIENT_${id}_MCP_URL`)
    const username = env(`CLIENT_${id}_USERNAME`)
    const password = env(`CLIENT_${id}_PASSWORD`)
    if (!name || !mcpUrl || !username || !password) return []

    const configured = env(`CLIENT_${id}_PROVIDER`)?.toLowerCase()
    const provider: ProviderId =
      configured && isProviderId(configured) ? configured : detectProvider(mcpUrl)

    const linkedinMcpUrl = env(`CLIENT_${id}_LINKEDIN_MCP_URL`)

    return [
      {
        id: id.toLowerCase(),
        name,
        mcpUrl,
        linkedinMcpUrl,
        hasLinkedIn: Boolean(linkedinMcpUrl),
        username,
        password,
        provider,
      },
    ]
  })
}

export function toSummary(client: Client): ClientSummary {
  return { id: client.id, name: client.name, provider: client.provider, hasLinkedIn: client.hasLinkedIn }
}

/**
 * Returns null when ADMIN_USERNAME/ADMIN_PASSWORD are unset. There is
 * deliberately no default — a fallback would grant admin access to a
 * misconfigured deployment.
 */
export function getAdminCredentials(): { username: string; password: string } | null {
  const username = env('ADMIN_USERNAME')
  const password = env('ADMIN_PASSWORD')
  return username && password ? { username, password } : null
}

/** Constant-time string comparison (hashing first makes the lengths equal). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb)
}

export function isAdmin(username: string, password: string): boolean {
  const admin = getAdminCredentials()
  if (admin === null) return false
  const userOk = safeEqual(username, admin.username)
  const passOk = safeEqual(password, admin.password)
  return userOk && passOk
}

export function findClientByCredentials(username: string, password: string): Client | null {
  let match: Client | null = null
  for (const c of getClients()) {
    const userOk = safeEqual(username, c.username)
    const passOk = safeEqual(password, c.password)
    if (userOk && passOk && !match) match = c
  }
  return match
}
