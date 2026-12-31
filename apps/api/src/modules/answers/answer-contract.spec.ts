import { readFileSync } from 'node:fs';
import path from 'node:path';
import { aiAnswerSchema } from './answer-schema';

const FIXTURE = path.resolve(
  __dirname,
  '../../../../../packages/contracts/http/answer-response.json',
);

describe('AI answer contract (shared fixture)', () => {
  it('parses the golden response the Python service is tested against', () => {
    const parsed = aiAnswerSchema.parse(JSON.parse(readFileSync(FIXTURE, 'utf8')));
    expect(parsed.status).toBe('answered');
    expect(parsed.citations[0]?.filename).toBe('refund-policy.pdf');
    expect(parsed.operations.map((o) => o.kind)).toEqual([
      'embedding.query',
      'rerank',
      'llm.generate',
    ]);
  });

  it('accepts an older AI service that sends no operations (rolling deploy)', () => {
    const golden = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;
    delete golden.operations;
    expect(aiAnswerSchema.parse(golden).operations).toEqual([]);
  });

  it('rejects an unexpected shape', () => {
    expect(() => aiAnswerSchema.parse({ status: 'maybe', answer: 1 })).toThrow();
  });
});
