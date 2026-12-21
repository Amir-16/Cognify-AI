import type { Citation } from './api';

export type AnswerPart = { kind: 'text'; text: string } | { kind: 'cite'; number: number };

/**
 * Splits an answer into plain text and citation markers like [1] or [1][2].
 * The result is rendered as React text nodes, never as HTML, so a model (or a document
 * it quotes) cannot inject markup.
 */
export function splitAnswer(answer: string, validNumbers: ReadonlySet<number>): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const match of answer.matchAll(/\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g)) {
    const numbers = (match[1] ?? '').split(',').map((n) => Number(n.trim()));
    if (!numbers.every((n) => validNumbers.has(n))) continue; // leave odd markers as text
    if (match.index > last) parts.push({ kind: 'text', text: answer.slice(last, match.index) });
    for (const number of numbers) parts.push({ kind: 'cite', number });
    last = match.index + match[0].length;
  }
  if (last < answer.length) parts.push({ kind: 'text', text: answer.slice(last) });
  return parts;
}

export function citationLabel(c: Citation): string {
  return c.pageNumber === null ? c.filename : `${c.filename}, page ${String(c.pageNumber)}`;
}
