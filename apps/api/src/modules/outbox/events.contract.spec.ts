import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  documentDeletedPayload,
  envelopeSchema,
  EventType,
  ingestionCompletedPayload,
  ingestionFailedPayload,
  ingestionRequestedPayload,
  ingestionStartedPayload,
} from './events';

const FIXTURES = path.resolve(__dirname, '../../../../../packages/contracts/fixtures');

const payloadSchemas: Record<string, { parse(v: unknown): unknown }> = {
  [EventType.IngestionRequested]: ingestionRequestedPayload,
  [EventType.IngestionStarted]: ingestionStartedPayload,
  [EventType.IngestionCompleted]: ingestionCompletedPayload,
  [EventType.IngestionFailed]: ingestionFailedPayload,
  [EventType.DocumentDeleted]: documentDeletedPayload,
};

describe('event contracts (shared fixtures)', () => {
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json'));

  it('has a fixture for every event type', () => {
    expect(files.map((f) => f.replace('.json', '')).sort()).toEqual(
      Object.keys(payloadSchemas).sort(),
    );
  });

  it.each(files)('%s parses with the TypeScript models', (file) => {
    const raw: unknown = JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8'));
    const envelope = envelopeSchema.parse(raw);
    const schema = payloadSchemas[envelope.eventType];
    expect(schema).toBeDefined();
    schema?.parse(envelope.payload);
  });

  it('the completed event carries embedding tokens, and an older event without them still parses', () => {
    const raw = JSON.parse(
      readFileSync(path.join(FIXTURES, 'document.ingestion.completed.json'), 'utf8'),
    ) as { payload: Record<string, unknown> };
    expect(ingestionCompletedPayload.parse(raw.payload).embeddingTokens).toBe(2800);
    const { embeddingTokens: _dropped, ...older } = raw.payload;
    expect(ingestionCompletedPayload.parse(older).embeddingTokens).toBeUndefined();
  });
});
