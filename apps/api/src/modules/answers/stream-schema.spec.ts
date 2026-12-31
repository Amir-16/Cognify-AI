import { parseAiEvent } from './stream-schema';

describe('parseAiEvent: operations (metering)', () => {
  const op = { kind: 'llm.generate', model: 'm', inputTokens: 10, outputTokens: 5, units: 0 };

  it('parses the metering event the AI service sends before done', () => {
    expect(parseAiEvent('operations', JSON.stringify({ operations: [op] }))).toEqual({
      type: 'operations',
      operations: [op],
    });
  });

  it.each([
    ['an unknown kind', { operations: [{ ...op, kind: 'free-lunch' }] }],
    ['negative tokens', { operations: [{ ...op, inputTokens: -1 }] }],
    ['a missing list', {}],
  ])('rejects %s instead of recording it', (_name, body) => {
    expect(parseAiEvent('operations', JSON.stringify(body))).toBeNull();
  });
});
