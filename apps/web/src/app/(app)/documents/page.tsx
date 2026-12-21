'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useSession } from '../../../components/session-provider';
import { api, errorMessage, type DocumentItem, type DocumentPage } from '../../../lib/api';
import { STATUS_LABEL, formatBytes, isInFlight, uploadDocument } from '../../../lib/documents';

const POLL_MS = 3000;

export default function DocumentsPage() {
  const { state } = useSession();
  const [items, setItems] = useState<DocumentItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const loadedMore = useRef(false);

  const session = state.status === 'authenticated' ? state.session : null;
  const orgId = session?.activeOrganization?.id;
  const role = session?.activeOrganization?.role;
  // UI convenience only: the API enforces documents:write itself.
  const canWrite = role === 'OWNER' || role === 'ADMIN' || role === 'MEMBER';

  /** Refresh the first page; pages added with "Load more" are kept below it. */
  const refresh = useCallback(async () => {
    const page = await api<DocumentPage>('GET', '/documents?limit=25');
    const fresh = new Set(page.items.map((d) => d.id));
    setItems((prev) => [...page.items, ...prev.filter((d) => !fresh.has(d.id))]);
    if (!loadedMore.current) setNextCursor(page.nextCursor);
  }, []);

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    api<DocumentPage>('GET', '/documents?limit=25').then(
      (page) => {
        if (cancelled) return;
        setItems(page.items);
        loadedMore.current = false;
        setNextCursor(page.nextCursor);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  // Poll only while something is still being processed.
  const anyInFlight = items.some((d) => isInFlight(d.status));
  useEffect(() => {
    if (!anyInFlight) return;
    const timer = setInterval(() => {
      refresh().catch((err: unknown) => {
        setError(errorMessage(err));
      });
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [anyInFlight, refresh]);

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    for (const file of files) {
      setUploading(file.name);
      await run(() => uploadDocument(file));
    }
    setUploading(null);
  }

  async function loadMore() {
    if (!nextCursor) return;
    loadedMore.current = true;
    await run(async () => {
      const page = await api<DocumentPage>('GET', `/documents?limit=25&cursor=${nextCursor}`);
      setItems((prev) => [...prev, ...page.items]);
      setNextCursor(page.nextCursor);
    });
  }

  if (!session) return null;
  if (!session.activeOrganization) return <p>Select or create an organization first.</p>;

  return (
    <>
      <h1>Documents</h1>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {canWrite && (
        <section className="card">
          <label>
            Upload PDF, DOCX, TXT or CSV files
            <input
              type="file"
              multiple
              accept=".pdf,.docx,.txt,.csv"
              disabled={uploading !== null}
              onChange={(e) => void onFiles(e)}
            />
          </label>
          {uploading && <p className="muted">Uploading {uploading}…</p>}
        </section>
      )}

      <section className="card">
        {items.length === 0 ? (
          <p className="muted">No documents yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Status</th>
                <th>Uploaded</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr key={d.id}>
                  <td>{d.filename}</td>
                  <td>{formatBytes(d.sizeBytes)}</td>
                  <td>
                    {STATUS_LABEL[d.status]}
                    {d.status === 'READY' && d.chunkCount !== null && (
                      <span className="muted"> · {d.chunkCount} chunks</span>
                    )}
                    {d.status === 'FAILED' && d.failureReason && (
                      <div className="error">{d.failureReason}</div>
                    )}
                  </td>
                  <td>{new Date(d.createdAt).toLocaleString()}</td>
                  <td>
                    {canWrite && d.status === 'FAILED' && (
                      <button
                        className="secondary"
                        onClick={() => void run(() => api('POST', `/documents/${d.id}/retry`))}
                      >
                        Retry
                      </button>
                    )}{' '}
                    {canWrite && (
                      <button
                        className="secondary"
                        onClick={() => {
                          if (window.confirm(`Delete ${d.filename}?`))
                            void run(() => api('DELETE', `/documents/${d.id}`));
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {nextCursor && (
          <button className="secondary" onClick={() => void loadMore()}>
            Load more
          </button>
        )}
      </section>
    </>
  );
}
