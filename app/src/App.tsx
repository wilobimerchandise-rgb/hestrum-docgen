import { useSyncExternalStore } from 'react';
import { useApp } from './state/session.tsx';
import { SignIn } from './components/SignIn.tsx';
import { FullPage } from './components/FullPage.tsx';
import { Shell } from './components/Shell.tsx';
import { Home } from './pages/Home.tsx';
import { Documents } from './pages/Documents.tsx';
import { Approvals } from './pages/Approvals.tsx';
import { Customers } from './pages/Customers.tsx';
import { CustomerImport } from './pages/CustomerImport.tsx';
import { CustomerDetail } from './pages/CustomerDetail.tsx';
import { Payments } from './pages/Payments.tsx';
import { Waybills } from './pages/Waybills.tsx';
import { Attention } from './pages/Attention.tsx';
import { Alerts } from './pages/Alerts.tsx';
import { Settings } from './pages/Settings.tsx';
import { DocumentDetail } from './pages/DocumentDetail.tsx';
import { allowed, NAV } from './lib/caps.ts';
import { customerIdFromHash, documentIdFromHash, parseRoute } from './lib/route.ts';
import type { RouteName } from './lib/route.ts';

const subscribe = (fn: () => void) => { window.addEventListener('hashchange', fn); return () => window.removeEventListener('hashchange', fn); };
const hash = () => window.location.hash;

export function App() {
  const { phase, session } = useApp();
  const here = useSyncExternalStore(subscribe, hash, () => '');
  const route: RouteName = parseRoute(here);

  if (phase === 'signed_out' || phase === 'needs_code') return <SignIn />;
  if (phase === 'loading') return <main id="main" tabIndex={-1}><p className="state" role="status">Loading&hellip;</p></main>;
  if (phase === 'denied') return <FullPage kind="denied" />;
  if (phase === 'failed' || session === null) return <FullPage kind="failed" />;
  if (session.mode === 'blocked') return <FullPage kind="blocked" />;

  const gate = NAV.find((n) => n.route === (route === 'customer' || route === 'customers-import' ? 'customers' : route));
  const permitted = route === 'notfound' || gate === undefined || allowed(session, gate.needs);
  return (
    <Shell route={route}>
      {!permitted ? <><h1 tabIndex={-1}>Not available</h1><p>You do not have access to this page.</p></>
        : route === 'home' ? <Home />
        : route === 'documents' ? <Documents />
        : route === 'document' ? <DocumentDetail id={documentIdFromHash(here)} />
        : route === 'approvals' ? <Approvals />
        : route === 'customers' ? <Customers />
        : route === 'customers-import' ? <CustomerImport />
        : route === 'customer' ? <CustomerDetail id={customerIdFromHash(here)} />
        : route === 'payments' ? <Payments />
        : route === 'waybills' ? <Waybills />
        : route === 'attention' ? <Attention />
        : route === 'alerts' ? <Alerts />
        : route === 'settings' ? <Settings />
        : <><h1 tabIndex={-1}>Page not found</h1><p>That page does not exist. Use the menu above.</p></>}
    </Shell>
  );
}
