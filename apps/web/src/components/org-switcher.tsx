'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, errorMessage, type Session } from '../lib/api';
import { useSession } from './session-provider';

export function OrgSwitcher() {
  const router = useRouter();
  const { state, setSession } = useSession();
  const [error, setError] = useState<string | null>(null);
  if (state.status !== 'authenticated') return null;
  const { session } = state;

  async function switchTo(organizationId: string) {
    setError(null);
    try {
      setSession(await api<Session>('POST', '/auth/switch-organization', { organizationId }));
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <label className="inline">
      <span className="sr-only">Active organization</span>
      <select
        value={session.activeOrganization?.id ?? ''}
        onChange={(e) => void switchTo(e.target.value)}
        aria-label="Active organization"
      >
        {session.organizations.map((org) => (
          <option key={org.id} value={org.id}>
            {org.name} ({org.role.toLowerCase()})
          </option>
        ))}
      </select>
      {error && (
        <span role="alert" className="error">
          {error}
        </span>
      )}
    </label>
  );
}
