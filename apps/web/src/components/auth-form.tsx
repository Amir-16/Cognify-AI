'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { api, errorMessage, type Session } from '../lib/api';
import { field } from '../lib/form';
import { useSession } from './session-provider';

export function AuthForm({
  mode,
  next = '/dashboard',
}: {
  mode: 'login' | 'signup';
  next?: string;
}) {
  const router = useRouter();
  const { setSession } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => field(form, name);
    setBusy(true);
    setError(null);
    try {
      const organizationName = text('organizationName').trim();
      const session = await api<Session>(
        'POST',
        mode === 'login' ? '/auth/login' : '/auth/signup',
        mode === 'login'
          ? { email: text('email'), password: text('password') }
          : {
              email: text('email'),
              password: text('password'),
              fullName: text('fullName'),
              ...(organizationName && { organizationName }),
            },
      );
      setSession(session);
      router.replace(next);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="card form">
      <h1>{mode === 'login' ? 'Sign in' : 'Create your account'}</h1>
      {mode === 'signup' && (
        <>
          <label>
            Full name
            <input name="fullName" required maxLength={100} autoComplete="name" />
          </label>
          <label>
            Organization name (optional)
            <input name="organizationName" minLength={2} maxLength={100} />
          </label>
        </>
      )}
      <label>
        Email
        <input name="email" type="email" required autoComplete="email" />
      </label>
      <label>
        Password
        <input
          name="password"
          type="password"
          required
          minLength={mode === 'signup' ? 12 : 1}
          maxLength={128}
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
        />
        {mode === 'signup' && <small>At least 12 characters.</small>}
      </label>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy}>
        {busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Sign up'}
      </button>
    </form>
  );
}
