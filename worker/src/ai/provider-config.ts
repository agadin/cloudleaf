/**
 * Which AI provider serves each feature, for each user.
 *
 * Deployment defaults (all optional wrangler vars/secrets, see wrangler.example.jsonc):
 *   AI_PROVIDER            workers-ai | openai | anthropic | none. Unset → workers-ai when the AI binding
 *                          exists (or the Mac app's cloud AI proxy), else none (AI disabled).
 *   AI_BASE_URL            base URL for openai (e.g. https://openrouter.ai/api/v1) or anthropic
 *   AI_API_KEY             secret; sent ONLY to AI_PROVIDER at AI_BASE_URL (never to a user-chosen URL)
 *   AI_MODEL_COMPLETE / AI_MODEL_CHAT / AI_MODEL_COMMANDS   per-feature model of the deployment provider
 *                          (Workers AI also keeps honouring AI_MODEL_INLINE / AI_MODEL_SMART)
 *   AI_KEY_SECRET          secret used to encrypt per-user API keys; unset → per-user keys disabled
 *   AI_ALLOW_CUSTOM_ENDPOINTS  "1" lets every user set any http(s) base URL; otherwise only admins may,
 *                          and other users are limited to the deployment base URL + official provider URLs
 *
 * Per-user overrides (migration 1300): ai_user_features (provider/base_url/model per feature) and
 * ai_user_keys (encrypted keys per provider + base URL). Missing tables/rows → deployment defaults, so a
 * deployment that sets none of the above behaves exactly as before (Workers AI, same models).
 */
import type { Env } from '../contracts'
import { authMode } from '../auth/mode'
import { decryptApiKey, keySecretConfigured } from './key-crypto'
import { ANTHROPIC_BASE_URL, OPENAI_BASE_URL, makeProvider, type AiFeature, type AiProvider, type ProviderId, PROVIDER_IDS, AI_FEATURES } from './providers'

/** The Mac app's local server proxies Workers AI to the cloud (desktop/local-server/entry.ts). */
type ProviderEnv = Env & { CLOUD_AI_PROXY?: string }

export const WORKERS_AI_DEFAULT_MODELS = {
  inline: '@cf/zai-org/glm-4.7-flash',
  smart: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
} as const

/** Built-in defaults when neither the user nor the deployment names a model (editable in Settings → AI). */
export const ANTHROPIC_DEFAULT_MODELS: Record<AiFeature, string> = {
  complete: 'claude-haiku-5-5',
  chat: 'claude-sonnet-5-5',
  commands: 'claude-sonnet-5-5',
}

/** Official endpoints any user may pick without AI_ALLOW_CUSTOM_ENDPOINTS. */
export const OFFICIAL_BASE_URLS: Record<'openai' | 'anthropic', readonly string[]> = {
  openai: [OPENAI_BASE_URL, 'https://openrouter.ai/api/v1', 'https://api.groq.com/openai/v1', 'https://api.together.xyz/v1', 'https://api.mistral.ai/v1'],
  anthropic: [ANTHROPIC_BASE_URL],
}

/** Presets offered by the settings UI (local ones need an admin or AI_ALLOW_CUSTOM_ENDPOINTS). */
export const BASE_URL_PRESETS = [
  { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: OPENAI_BASE_URL, model: 'gpt-4.1-mini' },
  { id: 'openrouter', label: 'OpenRouter', provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-haiku-5-5' },
  { id: 'groq', label: 'Groq', provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant' },
  { id: 'ollama', label: 'Ollama (local)', provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b' },
  { id: 'lmstudio', label: 'LM Studio (local)', provider: 'openai', baseUrl: 'http://localhost:1234/v1', model: '' },
  { id: 'anthropic', label: 'Anthropic', provider: 'anthropic', baseUrl: ANTHROPIC_BASE_URL, model: '' },
] as const

const FEATURE_ENV: Record<AiFeature, 'AI_MODEL_COMPLETE' | 'AI_MODEL_CHAT' | 'AI_MODEL_COMMANDS'> = {
  complete: 'AI_MODEL_COMPLETE',
  chat: 'AI_MODEL_CHAT',
  commands: 'AI_MODEL_COMMANDS',
}

export const isProviderId = (v: unknown): v is ProviderId => typeof v === 'string' && (PROVIDER_IDS as readonly string[]).includes(v)
export const isFeature = (v: unknown): v is AiFeature => typeof v === 'string' && (AI_FEATURES as readonly string[]).includes(v)

export function workersAiAvailable(env: ProviderEnv): boolean {
  return !!env.AI || !!env.CLOUD_AI_PROXY
}

/** The deployment-wide provider (AI_PROVIDER, else workers-ai if bound, else none). */
export function deploymentProvider(env: ProviderEnv): ProviderId {
  const raw = (env.AI_PROVIDER ?? '').trim().toLowerCase()
  if (raw && isProviderId(raw)) return raw
  if (raw) console.error(`AI_PROVIDER "${raw}" is not one of ${PROVIDER_IDS.join(', ')}; using the default`)
  return workersAiAvailable(env) ? 'workers-ai' : 'none'
}

// ---------------------------------------------------------------------------
// URLs and the SSRF guard

/** Normalised http(s) base URL (no trailing slash, query, fragment or credentials) or an error message. */
export function normalizeBaseUrl(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const s = raw.trim()
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { ok: false, message: 'Base URL is not a valid URL.' }
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, message: 'Base URL must start with https:// or http://.' }
  if (u.username || u.password) return { ok: false, message: 'Base URL must not contain credentials; use the API key field.' }
  if (u.search || u.hash) return { ok: false, message: 'Base URL must not contain a query string or fragment.' }
  return { ok: true, url: `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '') }
}

const normOrEmpty = (raw: string | undefined) => {
  if (!raw?.trim()) return ''
  const n = normalizeBaseUrl(raw)
  return n.ok ? n.url : ''
}

/** Loopback / private-network / .local hosts (Ollama, LM Studio, llama.cpp…): free, no price. */
export function isLocalUrl(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'host.docker.internal' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host)
  )
}

export function customEndpointsAllowed(env: ProviderEnv, privileged: boolean): boolean {
  return privileged || (env.AI_ALLOW_CUSTOM_ENDPOINTS ?? '').trim() === '1'
}

/** Base URLs anyone may use for a provider: the official ones + the deployment's own. */
export function allowedWithoutPrivilege(env: ProviderEnv, provider: 'openai' | 'anthropic', url: string): boolean {
  if (OFFICIAL_BASE_URLS[provider].includes(url)) return true
  const dep = normOrEmpty(env.AI_BASE_URL)
  return !!dep && dep === url && deploymentProvider(env) === provider
}

export const CUSTOM_ENDPOINT_DENIED =
  'Custom AI endpoints are disabled on this deployment. Use the official provider URL, or ask the admin to set AI_ALLOW_CUSTOM_ENDPOINTS=1.'

// ---------------------------------------------------------------------------
// Admin check (password mode: auth_credentials.is_admin; Access mode: users.is_admin, default 1)

export async function isAiAdmin(env: Env, userId: string): Promise<boolean> {
  try {
    if (authMode(env) === 'password') {
      return !!(await env.DB.prepare('SELECT 1 AS x FROM auth_credentials WHERE user_id = ? AND is_admin = 1').bind(userId).first())
    }
    const row = await env.DB.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first<{ is_admin: number }>()
    // unknown user row (dev login without a users table) = the single owner
    return row ? row.is_admin === 1 : true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Per-user overrides (cached briefly per isolate: inline completion runs on every pause in typing)

export interface FeatureOverride {
  provider: ProviderId | ''
  baseUrl: string
  model: string
}
export interface StoredKey {
  provider: string
  baseUrl: string
  ciphertext: string
  last4: string
}
export interface UserAiConfig {
  features: Partial<Record<AiFeature, FeatureOverride>>
  keys: StoredKey[]
}

const CONFIG_TTL_MS = 30_000
const configCache = new Map<string, { exp: number; v: UserAiConfig }>()

export function invalidateUserAiConfig(userId?: string): void {
  if (userId) configCache.delete(userId)
  else configCache.clear()
}

export async function loadUserAiConfig(db: D1Database | undefined, userId: string, fresh = false): Promise<UserAiConfig> {
  const hit = configCache.get(userId)
  if (!fresh && hit && hit.exp > Date.now()) return hit.v
  const v: UserAiConfig = { features: {}, keys: [] }
  if (db) {
    try {
      const [f, k] = await db.batch([
        db.prepare('SELECT feature, provider, base_url, model FROM ai_user_features WHERE user_id = ?').bind(userId),
        db.prepare('SELECT provider, base_url, ciphertext, last4 FROM ai_user_keys WHERE user_id = ?').bind(userId),
      ])
      for (const r of (f.results ?? []) as { feature: string; provider: string; base_url: string; model: string }[]) {
        if (!isFeature(r.feature)) continue
        v.features[r.feature] = { provider: isProviderId(r.provider) ? r.provider : '', baseUrl: r.base_url ?? '', model: r.model ?? '' }
      }
      for (const r of (k.results ?? []) as { provider: string; base_url: string; ciphertext: string; last4: string }[]) {
        v.keys.push({ provider: r.provider, baseUrl: r.base_url, ciphertext: r.ciphertext, last4: r.last4 ?? '' })
      }
    } catch {
      // migration 1300 not applied (or no DB): deployment defaults only
    }
  }
  configCache.set(userId, { exp: Date.now() + CONFIG_TTL_MS, v })
  if (configCache.size > 500) configCache.delete(configCache.keys().next().value!)
  return v
}

// ---------------------------------------------------------------------------
// Resolution

export function defaultBaseUrl(env: ProviderEnv, provider: ProviderId): string {
  if (provider !== 'openai' && provider !== 'anthropic') return ''
  const dep = normOrEmpty(env.AI_BASE_URL)
  if (dep && deploymentProvider(env) === provider) return dep
  return provider === 'anthropic' ? ANTHROPIC_BASE_URL : OPENAI_BASE_URL
}

export function defaultModel(env: ProviderEnv, provider: ProviderId, feature: AiFeature): string {
  const fromEnv = provider === deploymentProvider(env) ? (env[FEATURE_ENV[feature]] ?? '').trim() : ''
  switch (provider) {
    case 'workers-ai':
      // identical to the pre-provider modelFor(): AI_MODEL_INLINE / AI_MODEL_SMART, then the built-ins
      return fromEnv || (feature === 'complete' ? env.AI_MODEL_INLINE || WORKERS_AI_DEFAULT_MODELS.inline : env.AI_MODEL_SMART || WORKERS_AI_DEFAULT_MODELS.smart)
    case 'anthropic':
      return fromEnv || ANTHROPIC_DEFAULT_MODELS[feature]
    case 'openai':
      return fromEnv
    default:
      return ''
  }
}

export interface ResolvedFeature {
  feature: AiFeature
  provider: ProviderId
  baseUrl: string
  model: string
  /** Where the API key comes from. */
  keySource: 'user' | 'deployment' | 'none'
  keyLast4: string
  /** Loopback/private endpoint: cost 0. */
  local: boolean
  /** Which fields the user overrides. */
  overridden: { provider: boolean; baseUrl: boolean; model: boolean }
}

/** Effective provider/base URL/model/key source for one feature (pure; no decryption, no URL policy). */
export function resolveFeature(env: ProviderEnv, feature: AiFeature, cfg: UserAiConfig, draft?: Partial<FeatureOverride>): ResolvedFeature {
  const none: FeatureOverride = { provider: '', baseUrl: '', model: '' }
  const stored = cfg.features[feature] ?? none
  // a draft with another provider must not inherit the stored provider's URL/model
  const base = draft?.provider !== undefined && draft.provider !== stored.provider ? none : stored
  const o: FeatureOverride = { ...base, ...(draft ?? {}) }
  const provider: ProviderId = o.provider || deploymentProvider(env)
  const http = provider === 'openai' || provider === 'anthropic'
  const baseUrl = http ? normOrEmpty(o.baseUrl) || defaultBaseUrl(env, provider) : ''
  const model = o.model?.trim() || defaultModel(env, provider, feature)
  let keySource: ResolvedFeature['keySource'] = 'none'
  let keyLast4 = ''
  if (http) {
    const k = cfg.keys.find(k => k.provider === provider && k.baseUrl === baseUrl)
    if (k) {
      keySource = 'user'
      keyLast4 = k.last4
    } else if (env.AI_API_KEY && deploymentProvider(env) === provider && normOrEmpty(env.AI_BASE_URL || defaultBaseUrl(env, provider)) === baseUrl) {
      keySource = 'deployment'
    }
  }
  return {
    feature,
    provider,
    baseUrl,
    model,
    keySource,
    keyLast4,
    local: http && isLocalUrl(baseUrl),
    overridden: { provider: !!o.provider, baseUrl: http && !!o.baseUrl, model: !!o.model?.trim() },
  }
}

export interface AiResolution {
  resolved: ResolvedFeature
  /** null when the feature is disabled or misconfigured (see error). */
  ai: AiProvider | null
  error?: { status: number; code: 'ai_disabled' | 'ai_misconfigured'; message: string }
}

/**
 * The provider instance for a request. Applies the SSRF policy to the stored base URL on every call
 * (the deployment's policy may have changed since it was saved) and decrypts the user's key.
 */
export async function providerFor(
  env: ProviderEnv,
  userId: string,
  feature: AiFeature,
  opts: { draft?: Partial<FeatureOverride>; draftKey?: string; fetch?: typeof fetch; fresh?: boolean } = {},
): Promise<AiResolution> {
  const cfg = await loadUserAiConfig(env.DB, userId, opts.fresh)
  const r = resolveFeature(env, feature, cfg, opts.draft)
  const fail = (code: 'ai_disabled' | 'ai_misconfigured', message: string, status = 503): AiResolution => ({ resolved: r, ai: null, error: { status, code, message } })

  if (r.provider === 'none') return fail('ai_disabled', 'AI is turned off for this feature (Settings → AI).')
  if (r.provider === 'workers-ai') {
    if (!env.AI) return fail('ai_disabled', 'Cloudflare Workers AI is not available on this server. Choose another provider in Settings → AI.')
    return { resolved: r, ai: makeProvider(env, 'workers-ai', { baseUrl: '', model: r.model }) }
  }
  if (!r.model) return fail('ai_misconfigured', 'No model is set for this AI feature. Enter one in Settings → AI.', 400)
  if (!allowedWithoutPrivilege(env, r.provider, r.baseUrl) && !customEndpointsAllowed(env, await isAiAdmin(env, userId))) {
    return fail('ai_misconfigured', CUSTOM_ENDPOINT_DENIED, 403)
  }
  let apiKey: string | undefined = opts.draftKey || undefined
  if (!apiKey && r.keySource === 'user') {
    const k = cfg.keys.find(k => k.provider === r.provider && k.baseUrl === r.baseUrl)!
    try {
      apiKey = await decryptApiKey(env.AI_KEY_SECRET, userId, k.provider, k.baseUrl, k.ciphertext)
    } catch {
      return fail(
        'ai_misconfigured',
        keySecretConfigured(env.AI_KEY_SECRET)
          ? 'Your stored API key could not be decrypted (AI_KEY_SECRET changed?). Enter it again in Settings → AI.'
          : 'Your stored API key cannot be used: AI_KEY_SECRET is not set on this deployment.',
        400,
      )
    }
  } else if (!apiKey && r.keySource === 'deployment') apiKey = env.AI_API_KEY
  if (!apiKey && r.provider === 'anthropic') return fail('ai_misconfigured', 'An Anthropic API key is required. Add one in Settings → AI.', 400)
  return { resolved: r, ai: makeProvider(env, r.provider, { baseUrl: r.baseUrl, model: r.model, apiKey, fetch: opts.fetch }) }
}

/** Upstream requests/min budget for the in-isolate limiter (Workers AI keeps its documented table). */
export function upstreamRpmFor(r: ResolvedFeature): number | undefined {
  if (r.provider === 'workers-ai') return undefined
  return r.local ? 600 : 120
}
