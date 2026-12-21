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
  });

  it('rejects an unexpected shape', () => {
    expect(() => aiAnswerSchema.parse({ status: 'maybe', answer: 1 })).toThrow();
  });
});
