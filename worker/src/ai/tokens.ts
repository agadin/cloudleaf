/**
 * Token estimation and price table for the Workers AI models Cloudleaf uses.
 * Prices from the Cloudflare Workers AI pricing page (USD per 1M tokens).
 */

import { approxTokens } from './shared'

/** Cheap token estimate. LaTeX is symbol-heavy, so we assume ~3.2 chars/token (more conservative than the usual 4). */
export const estimateTokens = approxTokens

export interface ModelPrice {
  inputPerM: number
  outputPerM: number
  cachedInputPerM: number
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  '@cf/zai-org/glm-4.7-flash': { inputPerM: 0.0605, outputPerM: 0.4, cachedInputPerM: 0.0605 },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': { inputPerM: 0.3, outputPerM: 1.2, cachedInputPerM: 0.006 },
}

/** Fallback for unknown models: price like the expensive one so the meter never under-reports. */
const FALLBACK_PRICE: ModelPrice = { inputPerM: 0.3, outputPerM: 1.2, cachedInputPerM: 0.3 }

export function priceFor(model: string): ModelPrice {
  return MODEL_PRICES[model] ?? FALLBACK_PRICE
}

/** Estimated cost in micro-USD (integer, so D1 sums stay exact). */
export function costMicroUsd(model: string, inputTokens: number, outputTokens: number, cachedInputTokens = 0): number {
  const p = priceFor(model)
  const uncached = Math.max(0, inputTokens - cachedInputTokens)
  const usd = (uncached * p.inputPerM + cachedInputTokens * p.cachedInputPerM + outputTokens * p.outputPerM) / 1_000_000
  return Math.round(usd * 1_000_000)
}

/** Upstream account-level rate limits (requests/min per model). */
export const UPSTREAM_RPM: Record<string, number> = {
  '@cf/zai-org/glm-4.7-flash': 300,
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': 20,
}
