/*
 * Provider-independent LLM layer for free / open-weight models. Every provider
 * here speaks the OpenAI chat-completions API, so switching is config only:
 *
 *   groq        GROQ_API_KEY        GROQ_MODEL        (default openai/gpt-oss-20b)
 *   openrouter  OPENROUTER_API_KEY  OPENROUTER_MODEL  (default openai/gpt-oss-20b:free)
 *   ollama      OLLAMA_BASE_URL     OLLAMA_MODEL      (default qwen2.5:3b)
 *
 * Ollama runs on your own machine: it is used in local development (or when
 * OLLAMA_BASE_URL points at a reachable server). Vercel cannot reach
 * localhost, so production uses Groq / OpenRouter.
 *
 * AI_PROVIDERS sets the order (e.g. "ollama,groq"); by default every
 * configured provider is tried as groq → openrouter → ollama, and a rate limit,
 * 5xx or timeout moves on to the next one. Keys never leave the server.
 */

export type AiProvider = 'groq' | 'openrouter' | 'ollama'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatOptions {
  messages: ChatMessage[]
  /** Ask for a single JSON object back. */
  json?: boolean
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  /** Epoch ms by which the whole fallthrough must finish (set internally). */
  deadline?: number
}

export interface ChatResult {
  text: string
  provider: AiProvider
  model: string
}

interface ProviderConfig {
  id: AiProvider
  baseUrl: string
  apiKey?: string
  model: string
  /** Runs on this machine (often CPU-only): allow it more time. */
  local?: boolean
}

const env = (k: string) => process.env[k]?.trim() || undefined

function providerConfig(id: AiProvider): ProviderConfig | null {
  switch (id) {
    case 'groq': {
      const apiKey = env('GROQ_API_KEY')
      return apiKey ? { id, apiKey, baseUrl: 'https://api.groq.com/openai/v1', model: env('GROQ_MODEL') ?? 'openai/gpt-oss-20b' } : null
    }
    case 'openrouter': {
      const apiKey = env('OPENROUTER_API_KEY')
      return apiKey
        ? { id, apiKey, baseUrl: 'https://openrouter.ai/api/v1', model: env('OPENROUTER_MODEL') ?? 'openai/gpt-oss-20b:free' }
        : null
    }
    case 'ollama': {
      const configured = env('OLLAMA_BASE_URL')
      // Without an explicit URL, Ollama is only assumed in local development.
      if (!configured && process.env.NODE_ENV === 'production') return null
      const base = (configured ?? 'http://localhost:11434').replace(/\/$/, '').replace(/\/v1$/, '')
      return { id, baseUrl: `${base}/v1`, model: env('OLLAMA_MODEL') ?? 'qwen2.5:3b', local: true }
    }
  }
}

const DEFAULT_ORDER: AiProvider[] = ['groq', 'openrouter', 'ollama']

function isProvider(v: string): v is AiProvider {
  return v === 'groq' || v === 'openrouter' || v === 'ollama'
}

export function configuredProviders(): ProviderConfig[] {
  const order = env('AI_PROVIDERS')
    ?.split(',')
    .map(s => s.trim().toLowerCase())
    .filter(isProvider)
  return (order?.length ? order : DEFAULT_ORDER).map(providerConfig).filter((p): p is ProviderConfig => p !== null)
}

export function aiConfigured(): boolean {
  return configuredProviders().length > 0
}

class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
  }
}

/** Reasoning models (Qwen 3, DeepSeek R1) may inline their thinking; keep only the answer. */
function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

/** Models that reason before answering (gpt-oss, Qwen 3, DeepSeek R1). */
const REASONING_MODEL = /gpt-oss|qwen3|deepseek-r1|reason/i

async function callProvider(p: ProviderConfig, opts: ChatOptions): Promise<ChatResult> {
  const reasoning = REASONING_MODEL.test(p.model)
  let res: Response
  try {
    res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: p.model,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.3,
        // Reasoning models spend tokens thinking before they answer: keep the
        // thinking short and leave room for it, or the answer comes back empty.
        max_tokens: (opts.maxTokens ?? 800) + (reasoning ? 1500 : 0),
        ...(reasoning && p.id !== 'ollama' ? { reasoning_effort: 'low' } : {}),
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? (p.local ? 120_000 : 30_000), remainingMs(opts))),
    })
  } catch (err) {
    throw new ProviderError(`${p.id}: ${err instanceof Error ? err.message : 'unreachable'}`, true)
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    // Every provider failure falls through to the next one: a revoked key (401),
    // an unpaid account (402) or a missing model (404) are all provider-specific.
    throw new ProviderError(`${p.id} ${res.status}: ${detail}`, true)
  }
  const data = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; model?: string }
  const text = stripThinking(data.choices?.[0]?.message?.content ?? '')
  if (!text) throw new ProviderError(`${p.id}: empty answer`, true)
  return { text, provider: p.id, model: data.model ?? p.model }
}

/** All providers together must answer within this, below the 60s route limit. */
const TOTAL_BUDGET_MS = 50_000

function remainingMs(opts: ChatOptions): number {
  return Math.max(1_000, (opts.deadline ?? Date.now() + TOTAL_BUDGET_MS) - Date.now())
}

type Attempt<T> = (p: ProviderConfig, opts: ChatOptions) => Promise<T>

async function firstAnswer<T>(opts: ChatOptions, attempt: Attempt<T>): Promise<T> {
  const providers = configuredProviders()
  if (providers.length === 0) {
    throw new Error('No AI provider configured: set GROQ_API_KEY (or OPENROUTER_API_KEY, or run Ollama locally)')
  }
  const deadline = Date.now() + Math.min(opts.timeoutMs ? opts.timeoutMs * providers.length : TOTAL_BUDGET_MS, TOTAL_BUDGET_MS)
  const errors: string[] = []
  for (const p of providers) {
    if (Date.now() > deadline - 1_000) break
    try {
      return await attempt(p, { ...opts, deadline })
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }
  throw new Error(`AI request failed (${errors.join(' | ') || 'out of time'})`)
}

/** One chat completion from the first provider that answers. */
export function chat(opts: ChatOptions): Promise<ChatResult> {
  return firstAnswer(opts, callProvider)
}

function parseJsonObject<T>(text: string, provider: string): T {
  const raw = text.replace(/^```(?:json)?\s*|\s*```$/g, '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) throw new ProviderError(`${provider} did not return JSON`, true)
  try {
    return JSON.parse(raw.slice(start, end + 1)) as T
  } catch {
    throw new ProviderError(`${provider} returned malformed JSON`, true)
  }
}

/**
 * Chat that must return a JSON object; tolerates prose or code fences around
 * it. A provider that answers with broken JSON counts as failed, so the next
 * provider is tried.
 */
export function chatJson<T>(opts: ChatOptions): Promise<{ data: T } & Omit<ChatResult, 'text'>> {
  return firstAnswer({ ...opts, json: true }, async (p, o) => {
    const result = await callProvider(p, o)
    return { data: parseJsonObject<T>(result.text, result.provider), provider: result.provider, model: result.model }
  })
}
