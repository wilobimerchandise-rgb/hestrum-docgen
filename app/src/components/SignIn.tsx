import { useState } from 'react';
import type { FormEvent } from 'react';
import { useApp } from '../state/session.tsx';

export function SignIn() {
  const { phase, message, signIn, confirm, online } = useApp();
  const [busy, setBusy] = useState(false);
  const code = phase === 'needs_code';

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      if (code) await confirm(String(form.get('code') ?? ''));
      else await signIn(String(form.get('email') ?? ''), String(form.get('password') ?? ''));
    } finally { setBusy(false); }
  }

  return (
    <main className="signin" id="main" tabIndex={-1}>
      <h1>Hestrum DocGen</h1>
      <h2>{code ? 'Confirm it is you' : 'Sign in'}</h2>
      {!online && <p className="notice" role="status">You are offline. Connect to the internet to sign in.</p>}
      <form onSubmit={(e) => void submit(e)} key={code ? 'code' : 'password'}>
        {code ? (
          <>
            <p>Enter the 6-digit code from your authenticator app.</p>
            <label htmlFor="code">Code</label>
            <input id="code" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus />
          </>
        ) : (
          <>
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" autoComplete="username" required autoFocus />
            <label htmlFor="password">Password</label>
            <input id="password" name="password" type="password" autoComplete="current-password" required />
          </>
        )}
        <button className="btn primary" type="submit" disabled={busy || !online}>{busy ? 'Please wait\u2026' : code ? 'Confirm' : 'Sign in'}</button>
        <p className="error" role="alert" hidden={message === ''}>{message}</p>
      </form>
    </main>
  );
}
