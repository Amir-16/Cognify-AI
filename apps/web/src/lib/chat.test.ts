import { describe, expect, it } from 'vitest';
import {
  applyChatEvent,
  chatErrorMessage,
  parseChatEvent,
  withPendingTurn,
  type ChatCitation,
  type ChatStreamEvent,
} from './chat';

const cite: ChatCitation = {
  number: 1,
  documentId: 'd',
  chunkId: 'c',
  filename: 'policy.pdf',
  pageNumber: 3,
  sectionTitle: null,
  snippet: 'Refunds within 30 days.',
  score: 4,
};

function run(events: ChatStreamEvent[]) {
  return events.reduce(applyChatEvent, withPendingTurn([], 'refunds?'));
}

describe('applyChatEvent', () => {
  it('gives the optimistic messages their real ids on start', () => {
    const [user, assistant] = run([
      { type: 'start', conversationId: 'c', userMessageId: 'u1', assistantMessageId: 'a1' },
    ]);
    expect([user?.id, assistant?.id]).toEqual(['u1', 'a1']);
  });

  it('appends tokens, then replaces the text with the validated answer', () => {
    const msgs = run([
      { type: 'token', text: 'Thirty days [1] and [7]' },
      { type: 'citations', answer: 'Thirty days [1]', citations: [cite] },
      { type: 'done', status: 'COMPLETE' },
    ]);
    expect(msgs[1]).toMatchObject({
      content: 'Thirty days [1]',
      status: 'COMPLETE',
      citations: [cite],
    });
  });

  it('keeps partial text when the stream fails', () => {
    const msgs = run([
      { type: 'token', text: 'Refunds ta' },
      { type: 'error', code: 'llm_unavailable', message: 'x' },
      { type: 'done', status: 'FAILED' },
    ]);
    expect(msgs[1]).toMatchObject({
      content: 'Refunds ta',
      status: 'FAILED',
      errorCode: 'llm_unavailable',
    });
  });

  it('replaces streamed text with the "not found" message', () => {
    const msgs = run([
      { type: 'token', text: 'maybe' },
      { type: 'no_answer', answer: 'I could not find that.' },
      { type: 'done', status: 'NOT_FOUND' },
    ]);
    expect(msgs[1]).toMatchObject({ content: 'I could not find that.', status: 'NOT_FOUND' });
  });
});

describe('parseChatEvent', () => {
  it('accepts known events and ignores unknown or malformed ones', () => {
    expect(parseChatEvent('token', '{"text":"x"}')).toEqual({ type: 'token', text: 'x' });
    expect(parseChatEvent('surprise', '{}')).toBeNull();
    expect(parseChatEvent('token', '{oops')).toBeNull();
  });
});

describe('chatErrorMessage', () => {
  it('never exposes raw codes', () => {
    expect(chatErrorMessage('llm_unavailable')).not.toContain('llm_unavailable');
    expect(chatErrorMessage(null)).toBeTruthy();
  });
});
