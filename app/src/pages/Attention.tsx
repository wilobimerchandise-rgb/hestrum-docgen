import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { canWrite } from '../lib/caps.ts';
import { shortDate } from '../lib/fmt.ts';
import { parseAttention } from '../lib/model.ts';
import { KIND, describeAttention, label } from '../lib/words.ts';

export function Attention() {
  const { rpc, session, expire } = useApp();
  const { state, reload } = useQuery((signal) => rpc('list_sync_attention', { p_limit: 100 }, parseAttention, signal), [rpc]);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState('');
  const write = session !== null && canWrite(session);

  async function dealt(id: string) {
    if (busy !== null) return;
    setBusy(id); setFailed('');
    const r = await rpc('resolve_sync_intent', { p_intent_id: id, p_note: 'Marked as dealt with in the app' }, () => true);
    setBusy(null);
    if (r.ok) reload(); else if (r.kind === 'signin') expire(); else setFailed('Could not mark this as dealt with. Try again.');
  }

  return (
    <>
      <h1 tabIndex={-1}>Needs attention</h1>
      <p className="hint">Work done offline that the server could not accept as it was. Nothing here has been lost.</p>
      <p className="error" role="alert" hidden={failed === ''}>{failed}</p>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.length === 0} empty="Nothing needs attention.">
        {(items) => (
          <ul className="cards">
            {items.map((a) => (
              <li key={a.id} className="card">
                <p className="title"><strong>{label(KIND, a.kind)}</strong></p>
                <p>{describeAttention(a.code)}</p>
                <p className="hint">{a.userName} &middot; received {shortDate(a.receivedAt)} &middot; {a.status === 'rejected' ? 'Refused' : 'Held for you'}</p>
                {write && <button className="btn" type="button" disabled={busy !== null} onClick={() => void dealt(a.id)}>{busy === a.id ? 'Saving\u2026' : 'Mark as dealt with'}</button>}
              </li>
            ))}
          </ul>
        )}
      </QueryView>
    </>
  );
}
