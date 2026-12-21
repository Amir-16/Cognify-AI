'use client';

import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { useSession } from '../../../components/session-provider';
import { api, errorMessage, type Answer } from '../../../lib/api';
import { citationLabel, splitAnswer } from '../../../lib/citations';
import { field } from '../../../lib/form';

export default function AskPage() {
  const { state } = useSession();
  const [asked, setAsked] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const session = state.status === 'authenticated' ? state.session : null;

  async function ask(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = field(new FormData(event.currentTarget), 'question').trim();
    if (!question) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    setAsked(question);
    try {
      setAnswer(await api<Answer>('POST', '/answers', { question }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!session) return null;
  if (!session.activeOrganization) return <p>Select or create an organization first.</p>;

  const valid = new Set(answer?.citations.map((c) => c.number));

  return (
    <>
      <h1>Ask your documents</h1>
      <section className="card">
        <form onSubmit={(e) => void ask(e)} className="row">
          <input
            name="question"
            required
            maxLength={2000}
            placeholder="e.g. How long do customers have to return a product?"
            aria-label="Your question"
          />
          <button type="submit" disabled={busy}>
            {busy ? 'Searching…' : 'Ask'}
          </button>
        </form>
      </section>

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {answer && (
        <section className="card" aria-live="polite">
          <p className="muted">{asked}</p>
          {answer.status === 'not_found' ? (
            <p>{answer.answer} Try rephrasing, or upload the document that covers it.</p>
          ) : (
            <>
              {/* Parts are React text nodes: model output is never rendered as HTML. */}
              <p>
                {splitAnswer(answer.answer, valid).map((part, i) =>
                  part.kind === 'text' ? (
                    <span key={i}>{part.text}</span>
                  ) : (
                    <sup key={i}>
                      <a href={`#source-${String(part.number)}`}>[{part.number}]</a>
                    </sup>
                  ),
                )}
              </p>
              <h2>Sources</h2>
              <ol className="plain">
                {answer.citations.map((c) => (
                  <li key={c.chunkId} id={`source-${String(c.number)}`}>
                    <strong>[{c.number}]</strong> {citationLabel(c)}
                    <blockquote className="muted">{c.snippet}</blockquote>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      )}
    </>
  );
}
