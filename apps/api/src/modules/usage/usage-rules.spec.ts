import { costMicrosUsd, isLlmEvent, PRICE_VERSION, providerFor } from './pricing';
import { PLANS, resolvePlan } from './plans';
import { parseMonth, periodOf, secondsUntil } from './usage-period';
import { draft, eventsForOperations, llmTokens } from './usage-events';

describe('shadow pricing', () => {
  it('prices LLM tokens per million, split into input and output', () => {
    // gemini-2.5-flash: $0.30 in, $2.50 out per 1M tokens (see pricing.ts).
    expect(costMicrosUsd('llm.generate', 'gemini-2.5-flash', 1_000_000, 0)).toBe(300_000);
    expect(costMicrosUsd('llm.generate', 'gemini-2.5-flash', 0, 1_000_000)).toBe(2_500_000);
    // A typical question: 2,000 prompt tokens + 300 answer tokens = $0.00135.
    expect(costMicrosUsd('llm.generate', 'gemini-2.5-flash', 2_000, 300)).toBe(1_350);
  });

  it('rounds to whole micro-dollars and never returns a fraction', () => {
    expect(Number.isInteger(costMicrosUsd('llm.condense', 'gemini-2.5-flash', 7, 3))).toBe(true);
  });

  it('bills an unknown LLM model like the default Flash model, never as free', () => {
    expect(costMicrosUsd('llm.generate', 'gemini-9-hyper', 1_000_000, 0)).toBe(300_000);
  });

  it('the fake LLM and every local model cost nothing', () => {
    expect(costMicrosUsd('llm.generate', 'fake-llm', 1_000_000, 1_000_000)).toBe(0);
    expect(costMicrosUsd('embedding.query', 'BAAI/bge-small-en-v1.5', 1_000_000, 0)).toBe(0);
    expect(costMicrosUsd('rerank', 'cross-encoder', 0, 0)).toBe(0);
    expect(costMicrosUsd('chat.question', 'n/a', 0, 0)).toBe(0);
  });

  it('names the provider', () => {
    expect(providerFor('llm.generate', 'gemini-2.5-flash')).toBe('google');
    expect(providerFor('llm.generate', 'fake-llm')).toBe('fake');
    expect(providerFor('llm.generate', 'something-else')).toBe('unknown');
    expect(providerFor('embedding.document', 'bge')).toBe('local');
    expect(providerFor('chat.question', 'n/a')).toBe('internal');
    expect(isLlmEvent('llm.condense') && !isLlmEvent('rerank')).toBe(true);
  });
});

describe('plans', () => {
  it('falls back to free for an unknown plan name, never to unlimited', () => {
    expect(resolvePlan('enterprise-gold').name).toBe('free');
    expect(resolvePlan('__proto__').name).toBe('free');
    expect(resolvePlan('constructor').name).toBe('free');
  });

  it('pro is strictly more generous than free in every dimension', () => {
    for (const key of Object.keys(PLANS.free) as (keyof typeof PLANS.free)[]) {
      expect(PLANS.pro[key]).toBeGreaterThan(PLANS.free[key]);
    }
  });
});

describe('usage periods (calendar months, UTC)', () => {
  it('covers exactly one month and resets on the first of the next', () => {
    const p = periodOf(new Date('2026-12-31T23:59:59Z'));
    expect(p.start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(p.end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(p.key).toBe('202612');
  });

  it('is not shifted by the server time zone: 00:00 UTC on the 1st belongs to the new month', () => {
    expect(periodOf(new Date('2027-01-01T00:00:00Z')).key).toBe('202701');
    expect(periodOf(new Date('2026-12-31T23:59:59.999Z')).key).toBe('202612');
  });

  it('parses YYYY-MM and rejects everything else', () => {
    expect(parseMonth('2026-02')?.end.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    for (const bad of ['2026-13', '2026-00', '26-01', '2026-1', '2026-01-01', 'abc', '']) {
      expect(parseMonth(bad)).toBeNull();
    }
  });

  it('counts the seconds until the reset, at least one', () => {
    const end = new Date('2027-01-01T00:00:00Z');
    expect(secondsUntil(end, new Date('2026-12-31T23:00:00Z'))).toBe(3600);
    expect(secondsUntil(end, new Date('2027-01-02T00:00:00Z'))).toBe(1);
  });
});

describe('usage events from AI operations', () => {
  const ops = [
    {
      kind: 'llm.condense',
      model: 'gemini-2.5-flash',
      inputTokens: 100,
      outputTokens: 20,
      units: 0,
    },
    { kind: 'embedding.query', model: 'bge', inputTokens: 12, outputTokens: 0, units: 0 },
    { kind: 'rerank', model: 'ce', inputTokens: 0, outputTokens: 0, units: 20 },
    {
      kind: 'llm.generate',
      model: 'gemini-2.5-flash',
      inputTokens: 2_000,
      outputTokens: 300,
      units: 0,
    },
  ] as const;

  it('adds one question marker plus one event per operation, priced and versioned', () => {
    const events = eventsForOperations(ops, {
      countQuestion: true,
      questionModel: 'gemini-2.5-flash',
    });
    expect(events.map((e) => e.eventType)).toEqual([
      'chat.question',
      'llm.condense',
      'embedding.query',
      'rerank',
      'llm.generate',
    ]);
    expect(events.every((e) => e.priceVersion === PRICE_VERSION)).toBe(true);
    expect(events.find((e) => e.eventType === 'llm.generate')?.costMicrosUsd).toBe(1_350n);
    expect(events.find((e) => e.eventType === 'rerank')?.units).toBe(20);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  });

  it('records the work of a failed answer but not the question', () => {
    const events = eventsForOperations(ops.slice(0, 3), {
      countQuestion: false,
      questionModel: 'n/a',
    });
    expect(events.some((e) => e.eventType === 'chat.question')).toBe(false);
    expect(events).toHaveLength(3);
  });

  it('counts only LLM input + output toward the token quota', () => {
    const events = eventsForOperations(ops, { countQuestion: true, questionModel: 'x' });
    expect(llmTokens(events)).toBe(100 + 20 + 2_000 + 300); // not the 12 embedding tokens
    expect(llmTokens([draft('embedding.document', 'bge', { input: 5_000 })])).toBe(0);
  });
});
