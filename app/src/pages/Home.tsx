import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { can } from '../lib/caps.ts';
import { naira, plural, shortDate } from '../lib/fmt.ts';
import { parseDashboard } from '../lib/model.ts';
import type { Dashboard } from '../lib/model.ts';

function Numbers({ d }: { d: Dashboard }) {
  return (
    <dl className="tiles">
      <div><dt>Owed to you</dt><dd>{naira(d.owed)}</dd><dd className="hint">{plural(d.owedInvoices, 'open invoice', 'open invoices')}</dd></div>
      <div><dt>Overdue</dt><dd>{naira(d.overdue)}</dd><dd className="hint">{plural(d.overdueInvoices, 'invoice', 'invoices')} past the due date</dd></div>
      <div><dt>Waiting for approval</dt><dd>{d.awaitingApproval}</dd><dd className="hint">quotations and invoices</dd></div>
      <div className="wide"><dd className="hint">As of {shortDate(d.asOf)}</dd></div>
    </dl>
  );
}

export function Home() {
  const { session, rpc } = useApp();
  const wants = session !== null && can(session, 'reports.view');
  const { state, reload } = useQuery(async (signal) => (wants ? rpc('dashboard_summary', {}, parseDashboard, signal) : { ok: false as const, kind: 'denied' as const, code: null }), [wants]);
  return (
    <>
      <h1 tabIndex={-1}>Home</h1>
      <p>Welcome, {session?.fullName}.</p>
      {wants ? (
        <QueryView state={state} onRetry={reload} isEmpty={() => false} empty="">{(d) => <Numbers d={d} />}</QueryView>
      ) : (
        <p className="hint">Use the menu to open your documents and waybills.</p>
      )}
    </>
  );
}
