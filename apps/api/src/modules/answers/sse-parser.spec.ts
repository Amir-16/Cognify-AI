import { Readable } from 'node:stream';
import { parseSse, type RawSseEvent } from './sse-parser';
import { parseAiEvent } from './stream-schema';

async function collectBytes(chunks: Uint8Array[]): Promise<RawSseEvent[]> {
  const out: RawSseEvent[] = [];
  for await (const e of parseSse(Readable.from(chunks))) out.push(e);
  return out;
}

function collect(chunks: string[]): Promise<RawSseEvent[]> {
  const enc = new TextEncoder();
  return collectBytes(chunks.map((c) => enc.encode(c)));
}

describe('parseSse', () => {
  it('parses events and ignores comments', async () => {
    const events = await collect([': ping\n\nevent: token\ndata: {"text":"hi"}\n\n']);
    expect(events).toEqual([{ event: 'token', data: '{"text":"hi"}' }]);
  });

  it('handles an event split across network chunks, even mid-character', async () => {
    const bytes = new TextEncoder().encode('event: token\ndata: {"text":"héllo"}\n\n');
    const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
    const out = await collectBytes([bytes.slice(0, cut), bytes.slice(cut)]);
    expect(out).toEqual([{ event: 'token', data: '{"text":"héllo"}' }]);
  });

  it('drops a truncated final event instead of guessing', async () => {
    const events = await collect(['event: token\ndata: {"text":"a"}\n\nevent: token\ndata: {"te']);
    expect(events).toHaveLength(1);
  });

  it('accepts CRLF line endings', async () => {
    expect(await collect(['event: done\r\ndata: {}\r\n\r\n'])).toEqual([
      { event: 'done', data: '{}' },
    ]);
  });
});

describe('parseAiEvent', () => {
  it('validates the payload shape', () => {
    expect(parseAiEvent('token', '{"text":"x"}')).toEqual({ type: 'token', text: 'x' });
    expect(parseAiEvent('token', '{"text":5}')).toBeNull();
    expect(parseAiEvent('token', 'not json')).toBeNull();
    expect(parseAiEvent('surprise', '{}')).toBeNull();
  });

  it('handles a CRLF split across two chunks', async () => {
    expect(await collect(['event: done\r\ndata: {}\r', '\n\r\n'])).toEqual([
      { event: 'done', data: '{}' },
    ]);
  });
});
