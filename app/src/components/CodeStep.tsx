import { useState } from 'react';
import type { FormEvent } from 'react';
import { isSixDigits } from '../lib/stepup.ts';

// The "enter your code again" box. It is its own <form>, so it is placed beside a form, never inside one.
export function CodeStep({ onSubmit, onCancel }: { onSubmit: (code: string) => Promise<string | null>; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const code = String(new FormData(e.currentTarget).get('stepup-code') ?? '').trim();
    if (!isSixDigits(code)) { setFailed('Type the 6 digits from your authenticator app.'); return; }
    setBusy(true); setFailed('');
    try { const why = await onSubmit(code); if (why !== null) setFailed(why); } finally { setBusy(false); }
  }
  return (
    <form className="card" onSubmit={(e) => void submit(e)} aria-labelledby="stepup-title">
      <h3 id="stepup-title">Confirm it is you</h3>
      <p>This step needs the 6-digit code from your authenticator app. After it is confirmed, your action goes through by itself.</p>
      <label htmlFor="stepup-code">Code</label>
      <input id="stepup-code" name="stepup-code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus />
      <p className="banner danger" role="alert" hidden={failed === ''}>{failed}</p>
      <p className="row">
        <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Checking\u2026' : 'Confirm and continue'}</button>
        <button className="btn" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </p>
    </form>
  );
}
