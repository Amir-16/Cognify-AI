import { buildHistory, CHAT_LIMITS, type HistoryMessage, titleFrom } from './chat-rules';

const q = (content: string): HistoryMessage => ({ role: 'USER', content, status: 'COMPLETE' });
const a = (content: string, status: HistoryMessage['status'] = 'COMPLETE'): HistoryMessage => ({
  role: 'ASSISTANT',
  content,
  status,
});

describe('buildHistory', () => {
  it('keeps finished pairs, oldest first', () => {
    expect(buildHistory([q('1'), a('A1'), q('2'), a('A2')]).map((t) => t.content)).toEqual([
      '1',
      'A1',
      '2',
      'A2',
    ]);
  });

  it('skips pairs whose answer failed, was stopped, or found nothing', () => {
    const msgs = [
      q('1'),
      a('x', 'FAILED'),
      q('2'),
      a('y', 'CANCELLED'),
      q('3'),
      a('z', 'NOT_FOUND'),
    ];
    expect(buildHistory(msgs)).toEqual([]);
  });

  it('keeps only the most recent pairs', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => [
      q(`q${String(i)}`),
      a(`a${String(i)}`),
    ]).flat();
    const history = buildHistory(msgs);
    expect(history).toHaveLength(CHAT_LIMITS.historyPairs * 2);
    expect(history.at(-1)?.content).toBe('a9');
  });

  it('cuts very long turns', () => {
    const [first] = buildHistory([q('x'.repeat(10_000)), a('ok')]);
    expect(first?.content).toHaveLength(CHAT_LIMITS.historyTurnChars);
  });

  it('maps roles to the AI service vocabulary', () => {
    expect(buildHistory([q('1'), a('2')]).map((t) => t.role)).toEqual(['user', 'assistant']);
  });
});

describe('titleFrom', () => {
  it('collapses whitespace and truncates', () => {
    expect(titleFrom('  hello \n  world ')).toBe('hello world');
    const t = titleFrom('x'.repeat(200));
    expect(t).toHaveLength(CHAT_LIMITS.titleChars);
    expect(t.endsWith('…')).toBe(true);
  });
});
