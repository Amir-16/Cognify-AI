import { describe, expect, it } from 'vitest';
import { splitAnswer } from './citations';

describe('splitAnswer', () => {
  it('turns valid markers into citation parts and keeps text as text', () => {
    expect(splitAnswer('Thirty days [1] and free [2, 1].', new Set([1, 2]))).toEqual([
      { kind: 'text', text: 'Thirty days ' },
      { kind: 'cite', number: 1 },
      { kind: 'text', text: ' and free ' },
      { kind: 'cite', number: 2 },
      { kind: 'cite', number: 1 },
      { kind: 'text', text: '.' },
    ]);
  });

  it('leaves markers that point at no citation as plain text', () => {
    expect(splitAnswer('See [7].', new Set([1]))).toEqual([{ kind: 'text', text: 'See [7].' }]);
  });

  it('never produces markup: HTML in the answer stays an ordinary string', () => {
    const parts = splitAnswer('<img src=x onerror=alert(1)> [1]', new Set([1]));
    expect(parts[0]).toEqual({ kind: 'text', text: '<img src=x onerror=alert(1)> ' });
  });
});
