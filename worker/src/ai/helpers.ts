/** Shared route helpers for the AI routes (limits, accounting, errors). */
import type { Context } from 'hono'
import type { AppEnv, Env } from '../contracts'
import type { RateLimitedBody } from './shared'
import type { AiCallError } from './ai-client'
import { cooldown, limiter, USER_RPM, type AiKind } from './ratelimit'
import { getDailySpend, recordUsage, type UsageRecord } from './usage'
import { UPSTREAM_RPM } from './tokens'
import type { AiFeature } from './providers'
import { defaultModel, deploymentProvider, providerFor, type AiResolution } from './provider-config'

export const MAX_BODY_BYTES = 200_000


export function userIdOf(c: Context<AppEnv>): string {
  const user = c.get('user') as AppEnv['Variables']['user'] | undefined
  return user?.id ?? (c.env.DEV_USER_EMAIL || 'local-dev')
}

/** Provider feature serving a route kind: inline → complete, command + fix → commands, chat → chat. */
export function featureOf(kind: AiKind): AiFeature {
  return kind === 'inline' ? 'complete' : kind === 'chat' ? 'chat' : 'commands'
}

/** Deployment-default model for a kind (no per-user override). Unchanged for Workers AI deployments. */
export function modelFor(env: Env, kind: AiKind): string {
  return defaultModel(env, deploymentProvider(env), featureOf(kind))
}

/** Effective provider (per-user override → deployment default) for the current user and route kind. */
export function aiFor(c: Context<AppEnv>, kind: AiKind): Promise<AiResolution> {
  return providerFor(c.env, userIdOf(c), featureOf(kind))
}

/** JSON error for a disabled / misconfigured feature. */
export function aiUnavailable(c: Context<AppEnv>, res: AiResolution): Response {
  const e = res.error ?? { status: 503, code: 'ai_disabled', message: 'AI is not available.' }
  return c.json({ error: e.code, message: e.message }, e.status as 400)
}

/** Fire-and-forget accounting that never breaks the response. */
export function account(c: Context<AppEnv>, rec: UsageRecord): void {
  if (!c.env.DB) return
  const p = recordUsage(c.env.DB, rec).catch(err => console.error('ai_usage write failed', String(err)))
  try {
    c.executionCtx.waitUntil(p)
  } catch {
    // no ExecutionContext (unit tests) — the promise still settles on its own
  }
}

export async function readJson<T>(c: Context<AppEnv>): Promise<T | Response> {
  const len = Number(c.req.header('content-length') ?? '0')
  if (len > MAX_BODY_BYTES) return c.json({ error: 'payload_too_large' }, 413)
  const text = await c.req.text()
  if (text.length > MAX_BODY_BYTES) return c.json({ error: 'payload_too_large' }, 413)
  try {
    return JSON.parse(text) as T
  } catch {
    return c.json({ error: 'invalid_json' }, 400)
  }
}

export function rateLimited(c: Context<AppEnv>, scope: 'user' | 'upstream', retryAfter: number): Response {
  const body: RateLimitedBody = {
    error: 'rate_limited',
    scope,
    retryAfter,
    message: scope === 'user' ? 'Too many AI requests, slow down.' : 'The AI model is rate limited, retrying shortly.',
  }
  return c.json(body, 429, { 'Retry-After': String(retryAfter) })
}

/**
 * Optional daily budget vars (strings, like every wrangler var). Not yet in the shared `Env`
 * in worker/src/contracts.ts; read through this type until they are added there.
 */
export interface AiBudgetEnv {
  /** Per-user daily cap on estimated spend, micro-USD (UTC day). */
  AI_DAILY_USER_MICROUSD?: string
  /** Account-wide daily cap on estimated spend, micro-USD (UTC day). */
  AI_DAILY_GLOBAL_MICROUSD?: string
  /** Per-user daily cap on billed model calls. */
  AI_DAILY_USER_REQUESTS?: string
  /** Account-wide daily cap on billed model calls. */
  AI_DAILY_GLOBAL_REQUESTS?: string
}

export const DAILY_BUDGET_DEFAULTS = {
  userMicroUsd: 2_000_000, // $2 per user per UTC day
  globalMicroUsd: 10_000_000, // $10 for the whole deployment per UTC day
  userRequests: 5_000,
  globalRequests: 20_000,
} as const

export type DailyBudget = { -readonly [K in keyof typeof DAILY_BUDGET_DEFAULTS]: number }

/** Positive integer from an env string, else the default (unset, empty, 0, negative or garbage never disables a cap). */
function capFrom(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return raw && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function dailyBudget(env: Env & AiBudgetEnv): DailyBudget {
  return {
    userMicroUsd: capFrom(env.AI_DAILY_USER_MICROUSD, DAILY_BUDGET_DEFAULTS.userMicroUsd),
    globalMicroUsd: capFrom(env.AI_DAILY_GLOBAL_MICROUSD, DAILY_BUDGET_DEFAULTS.globalMicroUsd),
    userRequests: capFrom(env.AI_DAILY_USER_REQUESTS, DAILY_BUDGET_DEFAULTS.userRequests),
    globalRequests: capFrom(env.AI_DAILY_GLOBAL_REQUESTS, DAILY_BUDGET_DEFAULTS.globalRequests),
  }
}

/** Seconds until the next UTC midnight, when the daily budget resets. */
export function secondsUntilUtcMidnight(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000))
}

function budgetExceeded(c: Context<AppEnv>, cap: 'user' | 'global', retryAfter: number): Response {
  const body: RateLimitedBody & { cap: string } = {
    error: 'rate_limited',
    scope: 'user',
    cap: cap === 'user' ? 'daily_user' : 'daily_global',
    retryAfter,
    message:
      cap === 'user'
        ? 'Daily AI budget reached for your account. It resets at 00:00 UTC.'
        : 'Daily AI budget reached for this Cloudleaf deployment. It resets at 00:00 UTC.',
  }
  return c.json(body, 429, { 'Retry-After': String(retryAfter) })
}

/**
 * Durable daily budget from D1 `ai_usage` (shared by every isolate). Returns a 429/503 Response
 * or null. Fails closed: if the spend can't be read, no billed call is made.
 * Best-effort under concurrency: requests already in flight when the cap is crossed still finish.
 */
export async function checkDailyBudget(c: Context<AppEnv>, userId: string, now = new Date()): Promise<Response | null> {
  if (!c.env.DB) return null // no DB binding → no accounting at all (unit tests without D1)
  const budget = dailyBudget(c.env as Env & AiBudgetEnv)
  let spend
  try {
    spend = await getDailySpend(c.env.DB, userId, now)
  } catch (err) {
    console.error('ai_usage budget read failed', String(err))
    return c.json({ error: 'usage_unavailable', message: 'AI usage budget could not be checked; try again shortly.' }, 503)
  }
  const retryAfter = secondsUntilUtcMidnight(now)
  if (spend.globalCostMicroUsd >= budget.globalMicroUsd || spend.globalRequests >= budget.globalRequests) {
    return budgetExceeded(c, 'global', retryAfter)
  }
  if (spend.userCostMicroUsd >= budget.userMicroUsd || spend.userRequests >= budget.userRequests) {
    return budgetExceeded(c, 'user', retryAfter)
  }
  return null
}

/**
 * Run cooldown + per-minute (in-isolate, fast first gate) + durable daily budget (D1) checks.
 * Returns a 429 Response or null.
 */
export async function checkLimits(c: Context<AppEnv>, userId: string, kind: AiKind, model: string, upstreamRpm?: number): Promise<Response | null> {
  const cd = cooldown.check(model)
  if (!cd.ok) return rateLimited(c, 'upstream', cd.retryAfter)
  const u = limiter.take(`u:${userId}:${kind}`, USER_RPM[kind])
  if (!u.ok) return rateLimited(c, 'user', u.retryAfter)
  const acct = limiter.take(`m:${model}`, Math.max(1, (upstreamRpm ?? UPSTREAM_RPM[model] ?? 20) - 1))
  if (!acct.ok) return rateLimited(c, 'upstream', acct.retryAfter)
  return checkDailyBudget(c, userId)
}

export function handleAiError(
  c: Context<AppEnv>,
  err: AiCallError,
  model: string,
  userId: string,
  kind: AiKind,
  via?: Pick<UsageRecord, 'provider' | 'local'>,
): Response {
  if (err.status === 429) {
    const secs = cooldown.note429(model, err.retryAfter)
    account(c, { userId, model, kind, rateLimited: true, ...via })
    return rateLimited(c, 'upstream', secs)
  }
  if (err.status === 499) return new Response(null, { status: 499 })
  console.error('ai call failed', kind, model, err.message)
  return c.json({ error: 'ai_error', message: err.message.slice(0, 300) }, err.status === 400 ? 400 : 502)
}

