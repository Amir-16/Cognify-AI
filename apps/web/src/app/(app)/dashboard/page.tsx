'use client';

import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { useSession } from '../../../components/session-provider';
import { field } from '../../../lib/form';
import { api, errorMessage, type OrganizationMembership, type Session } from '../../../lib/api';

export default function DashboardPage() {
  const { state, setSession } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (state.status !== 'authenticated') return null;
  const { session } = state;

  async function createOrganization(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = field(new FormData(form), 'name');
    setBusy(true);
    setError(null);
    try {
      const org = await api<Pick<OrganizationMembership, 'id' | 'name'>>('POST', '/organizations', {
        name,
      });
      setSession(
        await api<Session>('POST', '/auth/switch-organization', { organizationId: org.id }),
      );
      form.reset();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Welcome, {session.user.fullName}</h1>
      <section className="card">
        <h2>Active organization</h2>
        {session.activeOrganization ? (
          <p>
            <strong>{session.activeOrganization.name}</strong> — your role:{' '}
            {session.activeOrganization.role.toLowerCase()}
          </p>
        ) : (
          <p>
            You are not a member of any organization yet. Create one below or accept an invitation.
          </p>
        )}
        <p className="muted">Document upload and chat arrive in the next phases.</p>
      </section>

      <section className="card">
        <h2>Create another organization</h2>
        <form onSubmit={(e) => void createOrganization(e)} className="row">
          <input
            name="name"
            required
            minLength={2}
            maxLength={100}
            placeholder="Organization name"
            aria-label="Organization name"
          />
          <button type="submit" disabled={busy}>
            Create
          </button>
        </form>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </section>
    </>
  );
}
