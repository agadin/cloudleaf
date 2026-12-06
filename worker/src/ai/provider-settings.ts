/**
 * Settings → AI → Providers API (mounted by worker/src/api/routes/cloudleaf-settings.ts):
 *   GET  /api/cloudleaf/settings/ai-providers        effective config per feature + available providers
 *   PUT  /api/cloudleaf/settings/ai-providers        { features: { <feature>: { provider?, baseUrl?, model?, apiKey?, clearKey? } } }
 *   POST /api/cloudleaf/settings/ai-providers/test   { feature, provider?, baseUrl?, model?, apiKey? } → { ok, latencyMs, ... }
 * Stored API keys are write-only: responses carry only `hasKey` and the last 4 characters.
 */
import type { Context } from 'hono'
import type { AppEnv, Env } from '../contracts'
import { classifyError } from './ai-client'
import { encryptApiKey, keyHint, keySecretConfigured, AI_KEY_SECRET_MISSING } from './key-crypto'
import { limiter } from './ratelimit'
import { AI_FEATURES, PROVIDER_IDS, PROVIDER_LABELS, type AiFeature, type ProviderId } from './providers'
import {
  BASE_URL_PRESETS,
  CUSTOM_ENDPOINT_DENIED,
  allowedWithoutPrivilege,
  customEndpointsAllowed,
  defaultBaseUrl,
  defaultModel,
  deploymentProvider,
  invalidateUserAiConfig,
  isAiAdmin,
  isFeature,
  isProviderId,
  loadUserAiConfig,
  normalizeBaseUrl,
  providerFor,
  resolveFeature,
  workersAiAvailable,
  type FeatureOverride,
} from './provider-config'

type C = Context<AppEnv>

export class ProviderSettingsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

const isHttp = (p: ProviderId): p is 'openai' | 'anthropic' => p === 'openai' || p === 'anthropic'

export async function aiProvidersPayload(env: Env, userId: string) {
  const [cfg, admin] = await Promise.all([loadUserAiConfig(env.DB, userId, true), isAiAdmin(env, userId)])
  const dep = deploymentProvider(env)
  const features = {} as Record<AiFeature, unknown>
  for (const f of AI_FEATURES) {
    const r = resolveFeature(env, f, cfg)
    const o = cfg.features[f]
    features[f] = {
      provider: r.provider,
      baseUrl: r.baseUrl,
      model: r.model,
      local: r.local,
      override: { provider: o?.provider ?? '', baseUrl: o?.baseUrl ?? '', model: o?.model ?? '' },
      key: { hasKey: r.keySource !== 'none', source: r.keySource, last4: r.keySource === 'user' ? r.keyLast4 : '' },
      defaults: { model: defaultModel(env, r.provider, f), baseUrl: defaultBaseUrl(env, r.provider) },
    }
  }
  return {
    deployment: {
      provider: dep,
      baseUrl: defaultBaseUrl(env, dep),
      models: Object.fromEntries(AI_FEATURES.map(f => [f, defaultModel(env, dep, f)])),
      hasKey: !!env.AI_API_KEY,
    },
    providers: PROVIDER_IDS.map(id => ({
      id,
      label: PROVIDER_LABELS[id],
      available: id !== 'workers-ai' || workersAiAvailable(env),
      defaultModels: Object.fromEntries(AI_FEATURES.map(f => [f, defaultModel(env, id, f)])),
      defaultBaseUrl: defaultBaseUrl(env, id),
    })),
    features,
    keysEnabled: keySecretConfigured(env.AI_KEY_SECRET),
    keysDisabledReason: keySecretConfigured(env.AI_KEY_SECRET) ? null : AI_KEY_SECRET_MISSING,
    customEndpoints: customEndpointsAllowed(env, admin),
    presets: BASE_URL_PRESETS,
  }
}
export type AiProvidersPayload = Awaited<ReturnType<typeof aiProvidersPayload>>

interface FeaturePatch {
  provider?: unknown
  baseUrl?: unknown
  model?: unknown
  apiKey?: unknown
  clearKey?: unknown
}

const MODEL_RE = /^[^\s]{1,200}$/
const KEY_RE = /^[\x21-\x7e]{8,512}$/

/** Validates the base URL for a provider against the SSRF policy. '' = provider default. */
async function checkUrl(env: Env, userId: string, provider: ProviderId, raw: unknown, admin?: boolean): Promise<string> {
  if (!isHttp(provider) || raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string') throw new ProviderSettingsError(400, 'baseUrl must be a string')
  const n = normalizeBaseUrl(raw)
  if (!n.ok) throw new ProviderSettingsError(400, n.message)
  if (!allowedWithoutPrivilege(env, provider, n.url) && !customEndpointsAllowed(env, admin ?? (await isAiAdmin(env, userId)))) {
    throw new ProviderSettingsError(403, CUSTOM_ENDPOINT_DENIED)
  }
  return n.url
}

export async function updateAiProviders(env: Env, userId: string, body: unknown): Promise<void> {
  const features = (body as { features?: Record<string, FeaturePatch> })?.features
  if (!features || typeof features !== 'object') throw new ProviderSettingsError(400, 'features required')
  const cfg = await loadUserAiConfig(env.DB, userId, true)
  const admin = await isAiAdmin(env, userId)
  const stmts: D1PreparedStatement[] = []
  const now = Date.now()
  for (const [feature, patch] of Object.entries(features)) {
    if (!isFeature(feature)) throw new ProviderSettingsError(400, `Unknown AI feature: ${feature}`)
    if (!patch || typeof patch !== 'object') throw new ProviderSettingsError(400, `Invalid settings for ${feature}`)
    const cur: FeatureOverride = { ...(cfg.features[feature] ?? { provider: '', baseUrl: '', model: '' }) }
    const next: FeatureOverride = { ...cur }
    if (patch.provider !== undefined) {
      if (patch.provider !== '' && !isProviderId(patch.provider)) throw new ProviderSettingsError(400, `Unknown provider: ${String(patch.provider)}`)
      next.provider = patch.provider as ProviderId | ''
      if (next.provider !== cur.provider) {
        // a different provider: base URL and model of the old one no longer apply
        next.baseUrl = ''
        next.model = ''
      }
    }
    const effective: ProviderId = next.provider || deploymentProvider(env)
    if (effective === 'workers-ai' && next.provider === 'workers-ai' && !workersAiAvailable(env)) {
      throw new ProviderSettingsError(400, 'Cloudflare Workers AI is not available on this server.')
    }
    if (patch.baseUrl !== undefined) next.baseUrl = await checkUrl(env, userId, effective, patch.baseUrl, admin)
    if (!isHttp(effective)) next.baseUrl = ''
    if (patch.model !== undefined) {
      if (patch.model === '' || patch.model === null) next.model = ''
      else if (typeof patch.model === 'string' && MODEL_RE.test(patch.model.trim())) next.model = patch.model.trim()
      else throw new ProviderSettingsError(400, 'Model must be a single word without spaces (max 200 characters).')
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO ai_user_features (user_id, feature, provider, base_url, model, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (user_id, feature) DO UPDATE SET provider = excluded.provider, base_url = excluded.base_url, model = excluded.model, updated_at = excluded.updated_at`,
      ).bind(userId, feature, next.provider, next.baseUrl, next.model, now),
    )

    // keys belong to the effective endpoint (provider + base URL), shared by features using it
    if (patch.apiKey !== undefined || patch.clearKey) {
      if (!isHttp(effective)) throw new ProviderSettingsError(400, 'API keys only apply to the OpenAI-compatible and Anthropic providers.')
      const endpoint = resolveFeature(env, feature, { ...cfg, features: { ...cfg.features, [feature]: next } }).baseUrl
      if (patch.clearKey) {
        stmts.push(env.DB.prepare('DELETE FROM ai_user_keys WHERE user_id = ? AND provider = ? AND base_url = ?').bind(userId, effective, endpoint))
      }
      if (typeof patch.apiKey === 'string' && patch.apiKey !== '') {
        const apiKey = patch.apiKey.trim()
        if (!KEY_RE.test(apiKey)) throw new ProviderSettingsError(400, 'The API key looks malformed.')
        if (!keySecretConfigured(env.AI_KEY_SECRET)) throw new ProviderSettingsError(400, AI_KEY_SECRET_MISSING)
        const ciphertext = await encryptApiKey(env.AI_KEY_SECRET, userId, effective, endpoint, apiKey)
        stmts.push(
          env.DB.prepare(
            `INSERT INTO ai_user_keys (user_id, provider, base_url, ciphertext, last4, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (user_id, provider, base_url) DO UPDATE SET ciphertext = excluded.ciphertext, last4 = excluded.last4, updated_at = excluded.updated_at`,
          ).bind(userId, effective, endpoint, ciphertext, keyHint(apiKey), now),
        )
      } else if (patch.apiKey !== undefined && patch.apiKey !== '' && patch.apiKey !== null) {
        throw new ProviderSettingsError(400, 'apiKey must be a string')
      }
    }
  }
  if (stmts.length) await env.DB.batch(stmts)
  invalidateUserAiConfig(userId)
}

const TEST_TIMEOUT_MS = 20_000

/** One tiny request through the effective (or draft, unsaved) config of a feature. Never echoes the key. */
export async function testAiProvider(env: Env, userId: string, body: unknown) {
  const b = (body ?? {}) as { feature?: unknown; provider?: unknown; baseUrl?: unknown; model?: unknown; apiKey?: unknown }
  const feature = isFeature(b.feature) ? b.feature : 'chat'
  const lim = limiter.take(`t:${userId}`, 10)
  if (!lim.ok) throw new ProviderSettingsError(429, `Too many tests; try again in ${lim.retryAfter} s.`)

  const draft: Partial<FeatureOverride> = {}
  if (b.provider !== undefined && b.provider !== null) {
    if (b.provider !== '' && !isProviderId(b.provider)) throw new ProviderSettingsError(400, 'Unknown provider')
    draft.provider = b.provider as ProviderId | ''
  }
  const cfg = await loadUserAiConfig(env.DB, userId, true)
  const effective = (draft.provider !== undefined ? draft.provider : cfg.features[feature]?.provider) || deploymentProvider(env)
  if (typeof b.baseUrl === 'string' && b.baseUrl) draft.baseUrl = await checkUrl(env, userId, effective, b.baseUrl)
  if (typeof b.model === 'string' && b.model.trim()) {
    if (!MODEL_RE.test(b.model.trim())) throw new ProviderSettingsError(400, 'Invalid model name')
    draft.model = b.model.trim()
  }
  const draftKey = typeof b.apiKey === 'string' && b.apiKey.trim() ? b.apiKey.trim() : undefined
  const res = await providerFor(env, userId, feature, { draft, draftKey, fresh: true })
  const base = { provider: res.resolved.provider, model: res.resolved.model, baseUrl: res.resolved.baseUrl }
  if (!res.ai) return { ok: false, ...base, latencyMs: 0, error: res.error?.message ?? 'AI is not available' }
  const t0 = Date.now()
  try {
    const out = await res.ai.complete([{ role: 'user', content: 'Reply with the single word: ok' }], {
      maxTokens: 64,
      temperature: 0,
      reasoningEffort: 'none',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      skipCache: true,
      metadata: { kind: 'test' },
    })
    return { ok: true, ...base, latencyMs: Date.now() - t0, sample: out.text.trim().slice(0, 60), usage: out.usage }
  } catch (err) {
    const e = classifyError(err)
    return { ok: false, ...base, latencyMs: Date.now() - t0, error: e.message.slice(0, 300) }
  }
}

/** Route handlers (errors → JSON { message }). */
export const providerSettingsHandlers = {
  get: async (c: C) => c.json(await aiProvidersPayload(c.env, c.var.user.id)),
  put: async (c: C) => {
    try {
      await updateAiProviders(c.env, c.var.user.id, await c.req.json().catch(() => null))
      return c.json(await aiProvidersPayload(c.env, c.var.user.id))
    } catch (err) {
      if (err instanceof ProviderSettingsError) return c.json({ message: err.message }, err.status as 400)
      throw err
    }
  },
  test: async (c: C) => {
    try {
      return c.json(await testAiProvider(c.env, c.var.user.id, await c.req.json().catch(() => null)))
    } catch (err) {
      if (err instanceof ProviderSettingsError) return c.json({ message: err.message }, err.status as 400)
      throw err
    }
  },
}
