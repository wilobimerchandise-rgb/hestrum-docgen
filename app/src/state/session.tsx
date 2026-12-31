import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createAuth } from '../../../web/signature/auth.js';
import { createRpc } from '../lib/rpc.ts';
import type { Rpc } from '../lib/rpc.ts';
import { parseBanner, parseSession } from '../lib/model.ts';
import type { Banner, Session } from '../lib/model.ts';
import type { Config } from '../config.ts';

// The sign-in lives in memory only. It is never written to localStorage, sessionStorage or a cookie, so a reload asks for the password again and
// nothing is left on a shared phone. Signing out, or the server refusing the token, clears everything the app holds.
export type CodeOutcome = 'ok' | 'bad_code' | 'offline' | 'error' | 'no_factor';
export type Phase = 'signed_out' | 'needs_code' | 'loading' | 'ready' | 'denied' | 'failed';

interface Ctx {
  phase: Phase; session: Session | null; banner: Banner | null; online: boolean; rpc: Rpc; config: Config; message: string;
  signIn(email: string, password: string): Promise<void>; confirm(code: string): Promise<void>; signOut(): void; expire(): void;
  /** Proves again, with a new authenticator code, that the person is here. Keeps the sign-in and the screen as they are. */
  reverify(code: string): Promise<CodeOutcome>;
  /** The sign-in token for the one call that is not a database function (the PDF link). It is read from memory each time and never stored. */
  token(): Promise<string | null>;
}
const SessionContext = createContext<Ctx | null>(null);

export function useApp(): Ctx {
  const c = useContext(SessionContext);
  if (c === null) throw new Error('SessionProvider is missing');
  return c;
}

export function SessionProvider({ config, children }: { config: Config; children: ReactNode }) {
  const auth = useMemo(() => createAuth({ authUrl: `${new URL(config.supabaseUrl).origin}/auth/v1`, anonKey: config.anonKey }), [config]);
  const rpc = useMemo(() => createRpc({ supabaseUrl: config.supabaseUrl, anonKey: config.anonKey, token: () => auth.accessToken() }), [config, auth]);
  const [phase, setPhase] = useState<Phase>('signed_out');
  const [session, setSession] = useState<Session | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [online, setOnline] = useState<boolean>(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [message, setMessage] = useState('');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const up = () => setOnline(true); const down = () => setOnline(false);
    window.addEventListener('online', up); window.addEventListener('offline', down);
    return () => { alive.current = false; window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);

  const wipe = useCallback(() => { auth.signOut(); setSession(null); setBanner(null); }, [auth]);

  const load = useCallback(async () => {
    setPhase('loading'); setMessage('');
    const s = await rpc('get_my_session', {}, parseSession);
    if (!alive.current) return;
    if (!s.ok) {
      if (s.kind === 'signin') { wipe(); setPhase('signed_out'); setMessage('Please sign in again.'); return; }
      if (s.kind === 'denied') { wipe(); setPhase('denied'); return; }
      setPhase('failed'); setMessage(s.kind === 'offline' ? 'You are offline. Connect to the internet to sign in.' : 'Could not load your account. Try again.');
      return;
    }
    const b = await rpc('subscription_banner', {}, parseBanner);
    if (!alive.current) return;
    setSession(s.data); setBanner(b.ok ? b.data : null); setPhase('ready');
  }, [rpc, wipe]);

  const signIn = useCallback(async (email: string, password: string) => {
    setMessage('');
    const r = await auth.signIn(email, password);
    if (r.kind === 'needs_code') { setPhase('needs_code'); return; }
    if (r.kind === 'ok') { await load(); return; }
    setMessage(r.kind === 'bad_credentials' ? 'Email or password is not right.' : r.kind === 'offline' ? 'You are offline. Connect to the internet to sign in.' : 'Could not sign in. Try again.');
  }, [auth, load]);

  const confirm = useCallback(async (code: string) => {
    setMessage('');
    const r = await auth.confirmCode(code);
    if (r.kind === 'ok') { await load(); return; }
    setMessage(r.kind === 'bad_code' ? 'That code is not right. Try the newest code.' : r.kind === 'offline' ? 'You are offline. Connect to the internet and try again.' : 'Could not check the code. Try again.');
  }, [auth, load]);

  const signOut = useCallback(() => { wipe(); setPhase('signed_out'); setMessage(''); }, [wipe]);
  const expire = useCallback(() => { wipe(); setPhase('signed_out'); setMessage('Please sign in again.'); }, [wipe]);

  const reverify = useCallback(async (code: string): Promise<CodeOutcome> => {
    if (!auth.needsCode()) return 'no_factor';
    const r = await auth.confirmCode(code);
    return r.kind === 'ok' ? 'ok' : r.kind === 'bad_code' ? 'bad_code' : r.kind === 'offline' ? 'offline' : 'error';
  }, [auth]);

  const token = useCallback(() => auth.accessToken(), [auth]);
  const value = useMemo<Ctx>(() => ({ phase, session, banner, online, rpc, config, message, signIn, confirm, signOut, expire, reverify, token }),
    [phase, session, banner, online, rpc, config, message, signIn, confirm, signOut, expire, reverify, token]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
