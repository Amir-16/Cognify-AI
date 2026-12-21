'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useSession } from '../../components/session-provider';
import { api, errorMessage, type Session } from '../../lib/api';

/** The token lives in the URL fragment (#token=…), which browsers never send to any server. */
function readToken(): string {
  return new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
}

export default function InvitePage() {
  const router = useRouter();
  const { state, setSession } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const { organizationId } = await api<{ organizationId: string }>(
        'POST',
        '/invitations/accept',
        {
          token: readToken(),
        },
      );
      // Move into the new organization so the dashboard shows it straight away.
      setSession(await api<Session>('POST', '/auth/switch-organization', { organizationId }));
      router.replace('/dashboard');
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <main className="container narrow">
      <div className="card">
        <h1>Join an organization</h1>
        {state.status === 'loading' && <p>Loading…</p>}
        {state.status === 'anonymous' && (
          <p>
            <Link href="/login">Sign in</Link> or <Link href="/signup">create an account</Link> with
            the invited email address, then open this invitation link again.
          </p>
        )}
        {state.status === 'authenticated' && (
          <>
            <p>
              You are signed in as <strong>{state.session.user.email}</strong>.
            </p>
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
            <button onClick={() => void accept()} disabled={busy}>
              {busy ? 'Joining…' : 'Accept invitation'}
            </button>
          </>
        )}
      </div>
    </main>
  );
}
