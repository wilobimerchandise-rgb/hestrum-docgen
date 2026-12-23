import { useApp } from '../state/session.tsx';

// Full-page states that replace the whole app: the subscription page (Playbook 9.7), no access, and could-not-load.
export function FullPage({ kind }: { kind: 'blocked' | 'denied' | 'failed' }) {
  const { banner, signOut, message } = useApp();
  return (
    <main className="signin" id="main" tabIndex={-1}>
      <h1>Hestrum DocGen</h1>
      {kind === 'blocked' && (
        <>
          <h2>{banner?.reason === 'PAUSED' ? 'Access is paused' : 'Your subscription has expired'}</h2>
          <p>Your subscription has expired. Your data is safe. Export it or renew to continue.</p>
          {banner?.reason === 'PAUSED' && <p>Reason code: {banner.reason}</p>}
        </>
      )}
      {kind === 'denied' && (
        <>
          <h2>No access</h2>
          <p>This account is not active for this business. Ask the Owner to check your access.</p>
        </>
      )}
      {kind === 'failed' && (
        <>
          <h2>Could not open the app</h2>
          <p role="alert">{message || 'Something went wrong. Try again.'}</p>
        </>
      )}
      <button className="btn" type="button" onClick={signOut}>{kind === 'failed' ? 'Back to sign in' : 'Sign out'}</button>
    </main>
  );
}
