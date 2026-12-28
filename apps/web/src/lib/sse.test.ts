import { describe, expect, it } from 'vitest';
import { SseParser } from './sse';

const enc = (s: string) => new TextEncoder().encode(s);

describe('SseParser', () => {
  it('parses events and skips comments', () => {
    const p = new SseParser();
    expect(p.push(enc(': ping\n\nevent: token\ndata: {"text":"hi"}\n\n'))).toEqual([
      { event: 'token', data: '{"text":"hi"}' },
    ]);
  });

  it('waits for the rest of an event split across chunks, even inside a character', () => {
    const p = new SseParser();
    const bytes = enc('event: token\ndata: {"text":"héllo"}\n\n');
    const cut = bytes.indexOf(0xc3) + 1;
    expect(p.push(bytes.slice(0, cut))).toEqual([]);
    expect(p.push(bytes.slice(cut))).toEqual([{ event: 'token', data: '{"text":"héllo"}' }]);
  });

  it('returns several events from one chunk and handles CRLF', () => {
    const p = new SseParser();
    const out = p.push(enc('event: a\r\ndata: 1\r\n\r\nevent: b\r\ndata: 2\r\n\r\n'));
    expect(out.map((e) => e.event)).toEqual(['a', 'b']);
  });

  it('handles a CRLF split across two chunks', () => {
    const p = new SseParser();
    expect(p.push(enc('event: a\r\ndata: 1\r'))).toEqual([]);
    expect(p.push(enc('\n\r\n'))).toEqual([{ event: 'a', data: '1' }]);
  });
});
