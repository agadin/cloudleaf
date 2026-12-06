/** Usage accounting in D1 table `ai_usage` (worker/migrations/0100_ai_usage.sql). */
import type { UsageBucket, UsageResponse } from './shared'
import { costMicroUsd, providerCostMicroUsd } from './tokens'
import type { AiKind } from './ratelimit'

export interface UsageRecord {
  userId: string
  model: string
  kind: AiKind
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  /** A billed model call was made. */
  request?: boolean
  cacheHit?: boolean
  rateLimited?: boolean
  /** Provider that served the call (default workers-ai). */
  provider?: string
  /** Loopback/private endpoint (cost 0). */
  local?: boolean
}

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

const UPSERT_COUNTERS = `requests = requests + excluded.requests,
         cache_hits = cache_hits + excluded.cache_hits,
         rate_limited = rate_limited + excluded.rate_limited,
         input_tokens = input_tokens + excluded.input_tokens,
         cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cost_microusd = cost_microusd + excluded.cost_microusd`

export async function recordUsage(db: D1Database, rec: UsageRecord, now = new Date()): Promise<void> {
  const input = Math.max(0, Math.round(rec.inputTokens ?? 0))
  const cached = Math.max(0, Math.round(rec.cachedInputTokens ?? 0))
  const output = Math.max(0, Math.round(rec.outputTokens ?? 0))
  const provider = rec.provider || 'workers-ai'
  let cost = 0
  let unpriced = 0
  if (rec.request) {
    if (provider === 'workers-ai') cost = costMicroUsd(rec.model, input, output, cached)
    else {
      const c = providerCostMicroUsd(rec.model, !!rec.local, input, output, cached)
      if (c === null) unpriced = 1
      else cost = c
    }
  }
  const base = [
    rec.userId,
    utcDay(now),
    rec.model,
    rec.kind,
    rec.request ? 1 : 0,
    rec.cacheHit ? 1 : 0,
    rec.rateLimited ? 1 : 0,
    rec.request ? input : 0,
    rec.request ? cached : 0,
    rec.request ? output : 0,
    cost,
  ]
  const legacy = () =>
    db
      .prepare(
        `INSERT INTO ai_usage (user_id, day, model, kind, requests, cache_hits, rate_limited, input_tokens, cached_input_tokens, output_tokens, cost_microusd)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (user_id, day, model, kind) DO UPDATE SET
         ${UPSERT_COUNTERS}`,
      )
      .bind(...base)
      .run()
  // Workers AI rows rely on the column default (provider = 'workers-ai'): same statement as before migration 1300.
  if (provider === 'workers-ai') {
    await legacy()
    return
  }
  try {
    await db
      .prepare(
        `INSERT INTO ai_usage (user_id, day, model, kind, requests, cache_hits, rate_limited, input_tokens, cached_input_tokens, output_tokens, cost_microusd, provider, unpriced_requests)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       ON CONFLICT (user_id, day, model, kind) DO UPDATE SET
         ${UPSERT_COUNTERS},
         provider = excluded.provider,
         unpriced_requests = unpriced_requests + excluded.unpriced_requests`,
      )
      .bind(...base, provider, unpriced)
      .run()
  } catch (err) {
    if (!/no column|has no column|no such column/i.test(String(err))) throw err
    await legacy() // migration 1300 not applied yet
  }
}

interface Row {
  model: string
  provider?: string
  unpriced_requests?: number
  requests: number
  cache_hits: number
  rate_limited: number
  input_tokens: number
  output_tokens: number
  cost_microusd: number
}

function emptyBucket(): UsageBucket {
  return { requests: 0, cacheHits: 0, rateLimited: 0, inputTokens: 0, outputTokens: 0, usd: 0 }
}
function addRow(b: UsageBucket, r: Row): UsageBucket {
  return {
    requests: b.requests + (r.requests ?? 0),
    cacheHits: b.cacheHits + (r.cache_hits ?? 0),
    rateLimited: b.rateLimited + (r.rate_limited ?? 0),
    inputTokens: b.inputTokens + (r.input_tokens ?? 0),
    outputTokens: b.outputTokens + (r.output_tokens ?? 0),
    usd: Math.round((b.usd + (r.cost_microusd ?? 0) / 1_000_000) * 1_000_000) / 1_000_000,
    ...(b.unpricedRequests || r.unpriced_requests ? { unpricedRequests: (b.unpricedRequests ?? 0) + (r.unpriced_requests ?? 0) } : {}),
  }
}

const SUM_SQL_V2 = `SELECT model, provider, SUM(requests) AS requests, SUM(cache_hits) AS cache_hits, SUM(rate_limited) AS rate_limited,
  SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_microusd) AS cost_microusd, SUM(unpriced_requests) AS unpriced_requests
  FROM ai_usage WHERE user_id = ?1 AND day >= ?2 AND day <= ?3 GROUP BY model, provider`

const SUM_SQL = `SELECT model, SUM(requests) AS requests, SUM(cache_hits) AS cache_hits, SUM(rate_limited) AS rate_limited,
  SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_microusd) AS cost_microusd
  FROM ai_usage WHERE user_id = ?1 AND day >= ?2 AND day <= ?3 GROUP BY model`

export async function getUsage(db: D1Database, userId: string, models: { inline: string; smart: string }, now = new Date()): Promise<UsageResponse> {
  const day = utcDay(now)
  const month = day.slice(0, 7)
  const run = (sql: string) => db.batch<Row>([db.prepare(sql).bind(userId, day, day), db.prepare(sql).bind(userId, `${month}-01`, `${month}-31`)])
  let todayRes: D1Result<Row>, monthRes: D1Result<Row>
  try {
    ;[todayRes, monthRes] = await run(SUM_SQL_V2)
  } catch {
    ;[todayRes, monthRes] = await run(SUM_SQL) // before migration 1300
  }
  const todayRows = todayRes.results ?? []
  const monthRows = monthRes.results ?? []
  type Entry = UsageResponse['byModel'][number]
  const byModel = new Map<string, Entry>()
  const entry = (r: Row) => {
    const p = r.provider && r.provider !== 'workers-ai' ? r.provider : undefined
    const k = `${p ?? ''}\u0000${r.model}`
    let e = byModel.get(k)
    if (!e) byModel.set(k, (e = { model: r.model, ...(p ? { provider: p } : {}), today: emptyBucket(), thisMonth: emptyBucket() }))
    return e
  }
  let today = emptyBucket()
  let thisMonth = emptyBucket()
  for (const r of todayRows) {
    today = addRow(today, r)
    const e = entry(r)
    e.today = addRow(e.today, r)
  }
  for (const r of monthRows) {
    thisMonth = addRow(thisMonth, r)
    const e = entry(r)
    e.thisMonth = addRow(e.thisMonth, r)
  }
  return { day, month, today, thisMonth, byModel: [...byModel.values()], models }
}

export interface DailySpend {
  userCostMicroUsd: number
  userRequests: number
  globalCostMicroUsd: number
  globalRequests: number
}

/**
 * Today's (UTC) billed spend for one user and for everyone, in one round trip.
 * `WHERE day = ?` is served by index ai_usage_day (migration 1000); the table holds one row per
 * user × day × model × kind, so a day is a handful of rows.
 */
export async function getDailySpend(db: D1Database, userId: string, now = new Date()): Promise<DailySpend> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN user_id = ?1 THEN cost_microusd END), 0) AS user_cost,
              COALESCE(SUM(CASE WHEN user_id = ?1 THEN requests END), 0) AS user_requests,
              COALESCE(SUM(cost_microusd), 0) AS global_cost,
              COALESCE(SUM(requests), 0) AS global_requests
         FROM ai_usage WHERE day = ?2`,
    )
    .bind(userId, utcDay(now))
    .first<{ user_cost: number; user_requests: number; global_cost: number; global_requests: number }>()
  return {
    userCostMicroUsd: Number(row?.user_cost ?? 0),
    userRequests: Number(row?.user_requests ?? 0),
    globalCostMicroUsd: Number(row?.global_cost ?? 0),
    globalRequests: Number(row?.global_requests ?? 0),
  }
}
