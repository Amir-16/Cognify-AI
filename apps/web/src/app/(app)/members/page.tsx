'use client';

import { useCallback, useEffect, useState } from 'react';
import type { SubmitEvent } from 'react';
import { useSession } from '../../../components/session-provider';
import { field } from '../../../lib/form';
import { api, errorMessage, type Invitation, type Member, type MemberRole } from '../../../lib/api';

const ROLES: MemberRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];

export default function MembersPage() {
  const { state } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const session = state.status === 'authenticated' ? state.session : null;
  const orgId = session?.activeOrganization?.id;
  const myRole = session?.activeOrganization?.role;
  const myUserId = session?.user.id;
  // UI convenience only: the API enforces members:manage / invitations:manage itself.
  const canManage = myRole === 'OWNER' || myRole === 'ADMIN';

  const fetchAll = useCallback(async () => {
    if (!orgId) return null;
    const list = await api<Member[]>('GET', '/members');
    const pending = canManage ? await api<Invitation[]>('GET', '/invitations') : [];
    return { list, pending };
  }, [orgId, canManage]);

  // Reload whenever the active organization (or our role in it) changes.
  useEffect(() => {
    let cancelled = false;
    fetchAll().then(
      (data) => {
        if (cancelled || !data) return;
        setMembers(data.list);
        setInvitations(data.pending);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fetchAll]);

  async function reload() {
    const data = await fetchAll();
    if (!data) return;
    setMembers(data.list);
    setInvitations(data.pending);
  }

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function invite(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    await run(async () => {
      const created = await api<{ acceptUrl: string }>('POST', '/invitations', {
        email: field(data, 'email'),
        role: field(data, 'role') || 'MEMBER',
      });
      setInviteLink(created.acceptUrl);
      form.reset();
    });
  }

  if (!session) return null;
  if (!session.activeOrganization) return <p>Select or create an organization first.</p>;

  return (
    <>
      <h1>Members of {session.activeOrganization.name}</h1>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <section className="card">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.userId}>
                <td>{m.fullName}</td>
                <td>{m.email}</td>
                <td>
                  {canManage ? (
                    <select
                      aria-label={`Role for ${m.email}`}
                      value={m.role}
                      onChange={(e) =>
                        void run(() =>
                          api('PATCH', `/members/${m.userId}`, { role: e.target.value }),
                        )
                      }
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r.toLowerCase()}
                        </option>
                      ))}
                    </select>
                  ) : (
                    m.role.toLowerCase()
                  )}
                </td>
                <td>
                  {(canManage || m.userId === myUserId) && (
                    <button
                      className="secondary"
                      onClick={() => {
                        if (
                          window.confirm(
                            m.userId === myUserId
                              ? 'Leave this organization?'
                              : `Remove ${m.email}?`,
                          )
                        )
                          void run(() => api('DELETE', `/members/${m.userId}`));
                      }}
                    >
                      {m.userId === myUserId ? 'Leave' : 'Remove'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {canManage && (
        <section className="card">
          <h2>Invitations</h2>
          <form onSubmit={(e) => void invite(e)} className="row">
            <input
              name="email"
              type="email"
              required
              placeholder="colleague@example.com"
              aria-label="Email to invite"
            />
            <select name="role" defaultValue="MEMBER" aria-label="Role">
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r.toLowerCase()}
                </option>
              ))}
            </select>
            <button type="submit">Invite</button>
          </form>
          {inviteLink && (
            <p>
              Share this one-time link (shown once; emails are not sent yet):
              <br />
              <code>{inviteLink}</code>
            </p>
          )}
          {invitations.length > 0 && (
            <ul className="plain">
              {invitations.map((i) => (
                <li key={i.id}>
                  {i.email} — {i.role.toLowerCase()} — expires{' '}
                  {new Date(i.expiresAt).toLocaleDateString()}{' '}
                  <button
                    className="secondary"
                    onClick={() => void run(() => api('DELETE', `/invitations/${i.id}`))}
                  >
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}
