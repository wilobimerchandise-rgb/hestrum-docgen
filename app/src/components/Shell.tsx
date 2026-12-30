import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useApp } from '../state/session.tsx';
import { visibleNav } from '../lib/caps.ts';
import { hrefFor } from '../lib/route.ts';
import type { RouteName } from '../lib/route.ts';
import { daysBetween, lagosDay, plural, shortDate } from '../lib/fmt.ts';

function AccessBanner() {
  const { banner } = useApp();
  if (banner === null || !banner.show || banner.mode === 'blocked') return null;
  let text: string;
  if (banner.mode === 'read_only') {
    const left = banner.graceEndsOn === null ? 0 : Math.max(0, daysBetween(lagosDay(Date.now()), banner.graceEndsOn));
    text = `Plan expired. Read-only for ${plural(left, 'day', 'days')} left. Renew to continue creating invoices.`;
  } else {
    text = `Renews on ${shortDate(banner.endsOn)}.`;
  }
  return <p className={`banner ${banner.level}`} role="status"><strong>{banner.mode === 'read_only' ? 'Read-only. ' : 'Reminder. '}</strong>{text}</p>;
}

export function Shell({ route, children }: { route: RouteName; children: ReactNode }) {
  const { session, online, signOut } = useApp();
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => { mainRef.current?.querySelector('h1')?.focus(); }, [route]);
  if (session === null) return null;
  const nav = visibleNav(session);
  const current: RouteName = route === 'document' ? 'documents' : route === 'customer' || route === 'customers-import' ? 'customers' : route;
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top">
        <p className="brand">Hestrum DocGen</p>
        <p className="who">{session.fullName}{session.roleName ? ` \u00B7 ${session.roleName}` : ''}</p>
        <button className="btn" type="button" onClick={signOut}>Sign out</button>
      </header>
      <nav className="nav" aria-label="Main">
        <ul>
          {nav.map((n) => (
            <li key={n.route}><a className="btn" href={hrefFor(n.route)} aria-current={n.route === current ? 'page' : undefined}>{n.label}</a></li>
          ))}
        </ul>
      </nav>
      {!online && <p className="banner warning" role="status"><strong>Offline. </strong>You are offline. Lists will refresh when you reconnect.</p>}
      <AccessBanner />
      <main id="main" ref={mainRef} tabIndex={-1}>{children}</main>
    </>
  );
}
