import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { shortDate } from '../lib/fmt.ts';
import { parseAlerts } from '../lib/model.ts';
import { humanise } from '../lib/words.ts';

// The Owner's alerts. Reading and dismissing an alert is never blocked by the subscription state, so these buttons stay in every access mode.
export function Alerts() {
  const { rpc, expire } = useApp();
  const { state, reload } = useQuery((signal) => rpc('list_owner_alerts', { p_unread_only: false, p_limit: 50 }, parseAlerts, signal), [rpc]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');

  async function mark(fn: 'mark_alert_read' | 'mark_all_alerts_read', args: Record<string, unknown>) {
    if (busy) return;
    setBusy(true); setFailed('');
    const r = await rpc(fn, args, () => true);
    setBusy(false);
    if (r.ok) reload(); else if (r.kind === 'signin') expire(); else setFailed('Could not update the alert. Try again.');
  }

  return (
    <>
      <h1 tabIndex={-1}>Alerts</h1>
      <p className="error" role="alert" hidden={failed === ''}>{failed}</p>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.items.length === 0} empty="No alerts.">
        {(d) => (
          <>
            <div className="row">
              <p role="status">{d.unread === 0 ? 'All read' : d.unread === 1 ? '1 unread' : `${d.unread} unread`}</p>
              {d.unread > 0 && <button className="btn" type="button" disabled={busy} onClick={() => void mark('mark_all_alerts_read', {})}>Mark all as read</button>}
            </div>
            <ul className="cards">
              {d.items.map((a) => (
                <li key={a.id} className="card">
                  <p className="title"><strong>{humanise(a.kind)}</strong> <span className="tag">{a.read ? 'Read' : 'Unread'}</span></p>
                  <p className="hint">{shortDate(a.createdAt)}</p>
                  {a.facts.length > 0 && <dl className="facts">{a.facts.map(([k, v]) => <div key={k}><dt>{humanise(k)}</dt><dd>{v}</dd></div>)}</dl>}
                  {!a.read && <button className="btn" type="button" disabled={busy} onClick={() => void mark('mark_alert_read', { p_id: Number(a.id) })}>Mark as read</button>}
                </li>
              ))}
            </ul>
          </>
        )}
      </QueryView>
    </>
  );
}
