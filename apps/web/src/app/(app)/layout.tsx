'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { OrgSwitcher } from '../../components/org-switcher';
import { useSession } from '../../components/session-provider';

/** Guards every signed-in page. The API enforces auth too; this is only for UX. */
export default function AppLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { state, logout } = useSession();

  useEffect(() => {
    if (state.status === 'anonymous') router.replace('/login');
  }, [state.status, router]);

  if (state.status !== 'authenticated') return <main className="container">Loading…</main>;
  const { session } = state;

  return (
    <>
      <header className="topbar">
        <nav>
          <strong>Cognify AI</strong>
          <Link href="/dashboard">Dashboard</Link>
          <Link href="/documents">Documents</Link>
          <Link href="/chat">Chat</Link>
          <Link href="/members">Members</Link>
        </nav>
        <div className="topbar-right">
          <OrgSwitcher />
          <span className="muted">{session.user.email}</span>
          <button
            className="secondary"
            onClick={() => {
              void logout().then(() => {
                router.replace('/login');
              });
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main className="container">{children}</main>
    </>
  );
}
