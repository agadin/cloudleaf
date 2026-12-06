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

/**
 * Editable price table for openai/anthropic providers (USD per 1M tokens, list prices; verify before relying
 * on them). Keys are model ids as sent to the provider. A model missing here is recorded with tokens only and
 * its cost is shown as "—". Local endpoints (Ollama, LM Studio, …) always cost 0.
 */
export const PROVIDER_MODEL_PRICES: Record<string, ModelPrice> = {
  // Anthropic (https://www.anthropic.com/pricing)
  'claude-haiku-5-5': { inputPerM: 0.1, outputPerM: 0.5, cachedInputPerM: 0.01 },
  'claude-sonnet-5-5': { inputPerM: 2, outputPerM: 10, cachedInputPerM: 0.1 },
  'claude-opus-5-5': { inputPerM: 4, outputPerM: 20, cachedInputPerM: 0.2 },
  'claude-sonnet-5': { inputPerM: 2, outputPerM: 10, cachedInputPerM: 0.2 },
  'claude-haiku-4-5': { inputPerM: 1, outputPerM: 5, cachedInputPerM: 0.1 },
  // OpenAI (https://openai.com/api/pricing)
  'gpt-4.1-mini': { inputPerM: 0.4, outputPerM: 1.6, cachedInputPerM: 0.1 },
  'gpt-4.1': { inputPerM: 2, outputPerM: 8, cachedInputPerM: 0.5 },
  'gpt-4o-mini': { inputPerM: 0.15, outputPerM: 0.6, cachedInputPerM: 0.075 },
  'gpt-4o': { inputPerM: 2.5, outputPerM: 10, cachedInputPerM: 1.25 },
}

/**
 * Cost in micro-USD for a non-Workers-AI call, or null when the model has no price (tokens only).
 * OpenRouter-style "vendor/model" ids fall back to the bare model id.
 */
export function providerCostMicroUsd(model: string, local: boolean, inputTokens: number, outputTokens: number, cachedInputTokens = 0): number | null {
  if (local) return 0
  const p = PROVIDER_MODEL_PRICES[model] ?? PROVIDER_MODEL_PRICES[model.split('/').pop() ?? '']
  if (!p) return null
  const uncached = Math.max(0, inputTokens - cachedInputTokens)
  const usd = (uncached * p.inputPerM + cachedInputTokens * p.cachedInputPerM + outputTokens * p.outputPerM) / 1_000_000
  return Math.round(usd * 1_000_000)
}
