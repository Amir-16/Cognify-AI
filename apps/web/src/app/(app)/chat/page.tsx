'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import { useSession } from '../../../components/session-provider';
import { api, ApiError, errorMessage, openStream } from '../../../lib/api';
import {
  applyChatEvent,
  chatErrorMessage,
  parseChatEvent,
  withPendingTurn,
  type ChatCitation,
  type ChatMessage,
  type ConversationDetail,
  type ConversationItem,
  type ConversationPage,
} from '../../../lib/chat';
import { splitAnswer } from '../../../lib/citations';
import { SseParser } from '../../../lib/sse';

function citationText(c: ChatCitation): string {
  return c.pageNumber === null ? c.filename : `${c.filename}, page ${String(c.pageNumber)}`;
}

export default function ChatPage() {
  const { state } = useSession();
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ChatCitation | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const session = state.status === 'authenticated' ? state.session : null;
  const hasOrg = session?.activeOrganization != null;

  const refreshList = useCallback(async () => {
    try {
      setConversations((await api<ConversationPage>('GET', '/conversations?limit=50')).items);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  // Initial load (promise callbacks, not a synchronous setState inside the effect).
  useEffect(() => {
    if (!hasOrg) return;
    let cancelled = false;
    api<ConversationPage>('GET', '/conversations?limit=50').then(
      (page) => {
        if (!cancelled) setConversations(page.items);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hasOrg]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  // Leaving the page stops the answer: the server saves what was produced as "stopped".
  useEffect(() => () => abortRef.current?.abort(), []);

  async function open(id: string) {
    if (streaming) return;
    setError(null);
    setPreview(null);
    try {
      const detail = await api<ConversationDetail>('GET', `/conversations/${id}`);
      setActiveId(id);
      setMessages(detail.messages);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  function startNew() {
    if (streaming) return;
    setActiveId(null);
    setMessages([]);
    setPreview(null);
    setError(null);
  }

  async function remove(id: string) {
    try {
      await api('DELETE', `/conversations/${id}`);
      if (id === activeId) startNew();
      await refreshList();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  /** Reads the SSE body, feeding each event into the message list. */
  async function consume(res: Response, signal: AbortSignal) {
    if (!res.body) throw new Error('No response body');
    const reader = res.body.getReader();
    const parser = new SseParser();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const raw of parser.push(value)) {
          const event = parseChatEvent(raw.event, raw.data);
          if (!event) continue;
          if (event.type === 'done') finished = true;
          setMessages((prev) => applyChatEvent(prev, event));
        }
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    }
    if (!finished) {
      // Stopped by the user, or the connection dropped before the server said "done".
      const status = signal.aborted ? 'CANCELLED' : 'FAILED';
      const code = signal.aborted ? null : 'ai_stream_broken';
      setMessages((prev) => {
        const last = prev.at(-1);
        return last?.status === 'STREAMING'
          ? [...prev.slice(0, -1), { ...last, status, errorCode: code }]
          : prev;
      });
    }
  }

  async function run(conversationId: string, path: string, body: unknown, before: ChatMessage[]) {
    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    setError(null);
    try {
      const res = await openStream(path, body, controller.signal);
      await consume(res, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        // Failed before streaming began (busy, validation, offline): undo the optimistic turn.
        setMessages(before);
        setError(
          err instanceof ApiError || err instanceof Error ? err.message : 'Something went wrong.',
        );
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setActiveId(conversationId);
      void refreshList();
    }
  }

  async function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (!question || streaming) return;
    setError(null);
    let id = activeId;
    try {
      id ??= (await api<ConversationItem>('POST', '/conversations')).id;
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    const before = messages;
    setDraft('');
    setActiveId(id);
    setMessages(withPendingTurn(before, question));
    await run(id, `/conversations/${id}/messages`, { content: question }, before);
  }

  async function retry(message: ChatMessage) {
    if (!activeId || streaming) return;
    const before = messages;
    const user = messages.at(-2);
    if (!user) return;
    setMessages([...messages.slice(0, -1), ...withPendingTurn([], '').slice(1)]);
    await run(activeId, `/conversations/${activeId}/messages/${message.id}/retry`, {}, before);
  }

  if (!session) return null;
  if (!hasOrg) return <p>Select or create an organization first.</p>;

  const lastIndex = messages.length - 1;

  return (
    <div className="chat">
      <aside className="chat-list" aria-label="Conversations">
        <button type="button" onClick={startNew} disabled={streaming}>
          New chat
        </button>
        <ul className="plain">
          {conversations.map((c) => (
            <li key={c.id} className={c.id === activeId ? 'active' : undefined}>
              <button
                type="button"
                className="linklike"
                onClick={() => void open(c.id)}
                disabled={streaming}
              >
                {c.title ?? 'New chat'}
              </button>
              <button
                type="button"
                className="secondary small"
                aria-label={`Delete ${c.title ?? 'conversation'}`}
                onClick={() => void remove(c.id)}
                disabled={streaming}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <section className="chat-main">
        <div className="chat-messages" aria-live="polite">
          {messages.length === 0 && (
            <p className="muted">Ask a question about your documents. Follow-ups are understood.</p>
          )}
          {messages.map((m, i) => {
            const valid = new Set(m.citations.map((c) => c.number));
            const failed = m.status === 'FAILED' || m.status === 'CANCELLED';
            return (
              <article key={m.id} className={`msg ${m.role === 'USER' ? 'user' : 'assistant'}`}>
                {/* Parts are React text nodes: model output is never rendered as HTML. */}
                <p>
                  {m.role === 'USER'
                    ? m.content
                    : splitAnswer(m.content, valid).map((part, k) =>
                        part.kind === 'text' ? (
                          <span key={k}>{part.text}</span>
                        ) : (
                          <sup key={k}>
                            <button
                              type="button"
                              className="linklike"
                              onClick={() => {
                                setPreview(
                                  m.citations.find((c) => c.number === part.number) ?? null,
                                );
                              }}
                            >
                              [{part.number}]
                            </button>
                          </sup>
                        ),
                      )}
                  {m.status === 'STREAMING' && <span className="cursor" aria-label="Answering" />}
                </p>
                {m.status === 'NOT_FOUND' && (
                  <p className="muted">Try rephrasing, or upload the document that covers it.</p>
                )}
                {failed && (
                  <p role="alert" className="error">
                    {m.status === 'CANCELLED' ? 'Stopped.' : chatErrorMessage(m.errorCode)}{' '}
                    {i === lastIndex && !streaming && !m.id.startsWith('pending') && (
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => void retry(m)}
                      >
                        Retry
                      </button>
                    )}
                  </p>
                )}
                {m.citations.length > 0 && (
                  <ul className="plain sources">
                    {m.citations.map((c) => (
                      <li key={c.number}>
                        <button
                          type="button"
                          className="linklike"
                          onClick={() => {
                            setPreview(c);
                          }}
                        >
                          [{c.number}] {citationText(c)}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            );
          })}
          <div ref={bottomRef} />
        </div>

        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}

        <form onSubmit={(e) => void send(e)} className="row">
          <input
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
            }}
            maxLength={2000}
            placeholder="Ask about your documents…"
            aria-label="Your message"
            disabled={streaming}
          />
          {streaming ? (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                abortRef.current?.abort();
              }}
            >
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!draft.trim()}>
              Send
            </button>
          )}
        </form>
      </section>

      {preview && (
        <aside className="chat-preview card" aria-label="Source preview">
          <h2>{preview.filename}</h2>
          <p className="muted">
            {preview.pageNumber === null ? 'Page unknown' : `Page ${String(preview.pageNumber)}`}
            {preview.sectionTitle ? ` · ${preview.sectionTitle}` : ''}
          </p>
          <blockquote>{preview.snippet}</blockquote>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setPreview(null);
            }}
          >
            Close
          </button>
        </aside>
      )}
    </div>
  );
}
