'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, type Session } from '../lib/api';

type State =
  { status: 'loading' } | { status: 'anonymous' } | { status: 'authenticated'; session: Session };

interface SessionContextValue {
  state: State;
  /** Replace the session (after login, signup, org switch). */
  setSession: (session: Session | null) => void;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: 'loading' });

  useEffect(() => {
    api<Session>('GET', '/auth/me').then(
      (session) => {
        setState({ status: 'authenticated', session });
      },
      () => {
        // 401 means "not signed in"; an unreachable API looks the same to the user.
        setState({ status: 'anonymous' });
      },
    );
  }, []);

  const setSession = useCallback((session: Session | null) => {
    setState(session ? { status: 'authenticated', session } : { status: 'anonymous' });
  }, []);

  const logout = useCallback(async () => {
    await api<undefined>('POST', '/auth/logout').catch(() => undefined);
    setState({ status: 'anonymous' });
  }, []);

  const value = useMemo(() => ({ state, setSession, logout }), [state, setSession, logout]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside <SessionProvider>');
  return ctx;
}
