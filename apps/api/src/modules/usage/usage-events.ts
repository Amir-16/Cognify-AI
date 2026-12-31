import { uuidv7 } from '../../common/ids/uuid-v7';
import { type AiOperation } from '../answers/ports/ai-service.port';
import { costMicrosUsd, PRICE_VERSION, providerFor, type UsageEventType } from './pricing';

/** A row ready for `usage_events` (organization id and the rest are filled in by the caller). */
export interface UsageEventDraft {
  id: string;
  eventType: UsageEventType;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  units: number;
  costMicrosUsd: bigint;
  priceVersion: string;
}

export function draft(
  eventType: UsageEventType,
  model: string,
  tokens: { input?: number; output?: number; units?: number } = {},
): UsageEventDraft {
  const inputTokens = tokens.input ?? 0;
  const outputTokens = tokens.output ?? 0;
  return {
    id: uuidv7(),
    eventType,
    provider: providerFor(eventType, model),
    model,
    inputTokens,
    outputTokens,
    units: tokens.units ?? 0,
    costMicrosUsd: BigInt(costMicrosUsd(eventType, model, inputTokens, outputTokens)),
    priceVersion: PRICE_VERSION,
  };
}

/**
 * Turns what the AI service reported into usage rows.
 *
 * `countQuestion` is false for an answer that FAILED on our side (provider outage, broken
 * stream): the user got nothing, so it must not use up their monthly questions. The work that
 * was done (embedding, rerank, a condense call) is still recorded, because it was real.
 */
export function eventsForOperations(
  operations: readonly AiOperation[],
  options: { countQuestion: boolean; questionModel: string },
): UsageEventDraft[] {
  const events = operations.map((op) =>
    draft(op.kind, op.model, { input: op.inputTokens, output: op.outputTokens, units: op.units }),
  );
  return options.countQuestion
    ? [draft('chat.question', options.questionModel), ...events]
    : events;
}

/** What counts against the monthly TOKEN quota: LLM input + output of these events. */
export function llmTokens(events: readonly UsageEventDraft[]): number {
  return events
    .filter((e) => e.eventType.startsWith('llm.'))
    .reduce((sum, e) => sum + e.inputTokens + e.outputTokens, 0);
}
