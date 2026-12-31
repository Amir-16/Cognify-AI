/**
 * Shadow pricing (guidelines §8.6): every event gets a cost in millionths of a US dollar, even
 * while everything runs on a free tier, so the dashboard shows what usage WOULD cost.
 *
 * The table is versioned. Each event stores the version it was priced with, so changing a
 * price never silently rewrites history: bump PRICE_VERSION and old rows keep their old cost.
 * Prices are per million tokens. They are estimates from public list prices, to be re-checked
 * before they are used for real billing.
 */
export const PRICE_VERSION = '2026-12';

interface TokenPrice {
  /** Micro-USD per 1,000,000 input tokens. */
  inputPerMillion: number;
  /** Micro-USD per 1,000,000 output tokens. */
  outputPerMillion: number;
}

const FREE: TokenPrice = { inputPerMillion: 0, outputPerMillion: 0 };

const LLM_PRICES: Record<string, TokenPrice> = {
  'gemini-2.5-flash': { inputPerMillion: 300_000, outputPerMillion: 2_500_000 },
  'gemini-2.5-flash-lite': { inputPerMillion: 100_000, outputPerMillion: 400_000 },
  'gemini-2.5-pro': { inputPerMillion: 1_250_000, outputPerMillion: 10_000_000 },
  'fake-llm': FREE,
};

/** A model we have no price for is billed like the default Flash model, never as free. */
const UNKNOWN_LLM_PRICE: TokenPrice = LLM_PRICES['gemini-2.5-flash'] ?? FREE;

export type UsageEventType =
  | 'chat.question'
  | 'llm.generate'
  | 'llm.condense'
  | 'embedding.query'
  | 'embedding.document'
  | 'rerank';

export function isLlmEvent(type: string): boolean {
  return type.startsWith('llm.');
}

/** Micro-USD for one event. Local models (embedding, rerank) cost no money today: 0. */
export function costMicrosUsd(
  type: UsageEventType,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  if (!isLlmEvent(type)) return 0;
  const price = LLM_PRICES[model] ?? UNKNOWN_LLM_PRICE;
  return Math.round(
    (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000,
  );
}

export function providerFor(type: UsageEventType, model: string): string {
  if (type === 'chat.question') return 'internal';
  if (!isLlmEvent(type)) return 'local';
  if (model.startsWith('gemini')) return 'google';
  return model === 'fake-llm' ? 'fake' : 'unknown';
}
