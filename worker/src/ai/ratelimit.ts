/**
 * Best-effort, in-isolate rate limiting + upstream 429 cooldown.
 *
 * Cloudleaf is single-user, so one isolate usually serves all of a user's requests; the
 * hard limit is enforced by Workers AI itself (inline 300 rpm, smart 20 rpm per account)
 * and optionally by an AI Gateway rate-limit rule. This layer avoids *spending* requests
 * we know will be rejected and turns upstream 429s into a short, exponential cooldown.
 */

export interface LimitResult {
  ok: boolean
  /** Seconds until a retry may succeed (only when !ok). */
  retryAfter: number
  scope?: 'user' | 'upstream'
}

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>()
  constructor(private readonly windowMs = 60_000) {}

  /** Records a hit and returns ok, or returns !ok without recording. */
  take(key: string, limit: number, now = Date.now()): LimitResult {
    const arr = (this.hits.get(key) ?? []).filter(t => now - t < this.windowMs)
    if (arr.length >= limit) {
      this.hits.set(key, arr)
      const retryAfter = Math.max(1, Math.ceil((arr[0] + this.windowMs - now) / 1000))
      return { ok: false, retryAfter }
    }
    arr.push(now)
    this.hits.set(key, arr)
    // keep memory bounded
    if (this.hits.size > 1000) {
      const first = this.hits.keys().next().value
      if (first !== undefined) this.hits.delete(first)
    }
    return { ok: true, retryAfter: 0 }
  }

  reset(): void {
    this.hits.clear()
  }
}

/** Per-model cooldown after upstream 429s: 2s, 4s, 8s ... capped at 60s, or the server's Retry-After. */
export class UpstreamCooldown {
  private state = new Map<string, { until: number; strikes: number }>()

  check(model: string, now = Date.now()): LimitResult {
    const s = this.state.get(model)
    if (s && s.until > now) return { ok: false, retryAfter: Math.max(1, Math.ceil((s.until - now) / 1000)), scope: 'upstream' }
    return { ok: true, retryAfter: 0 }
  }

  /** Returns the cooldown (seconds) that was applied. */
  note429(model: string, retryAfter?: number, now = Date.now()): number {
    const prev = this.state.get(model)
    const strikes = (prev?.strikes ?? 0) + 1
    const backoff = Math.min(60, 2 ** strikes)
    const secs = retryAfter && retryAfter > 0 ? Math.min(300, retryAfter) : backoff
    this.state.set(model, { until: now + secs * 1000, strikes })
    return secs
  }

  noteSuccess(model: string): void {
    this.state.delete(model)
  }

  reset(): void {
    this.state.clear()
  }
}

/** Per-user request budgets per minute (kept below the account-wide upstream limits). */
export const USER_RPM = {
  inline: 120, // glm-4.7-flash: 300 rpm/account; 400 ms debounce → realistic typing ≈ 20–60 rpm
  command: 15, // deepseek v4.1 flash: 20 rpm/account shared by command + fix-error
  fix: 10,
  chat: 12, // same 20 rpm smart-model pool; the account-wide `m:<model>` window (19/min) is the real cap
} as const

export type AiKind = keyof typeof USER_RPM

export const limiter = new SlidingWindowLimiter()
export const cooldown = new UpstreamCooldown()
