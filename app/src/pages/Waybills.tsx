import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useDebounced, usePaging, useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { Pager } from '../components/Pager.tsx';
import { shortDate } from '../lib/fmt.ts';
import { parseWaybillPage } from '../lib/model.ts';
import { STATUS, label } from '../lib/words.ts';

const LIMIT = 20;

export function Waybills() {
  const { rpc } = useApp();
  const [query, setQuery] = useState(''); const [status, setStatus] = useState(''); const [overdue, setOverdue] = useState(false);   const q = useDebounced(query.trim(), 300);
  const { offset, setOffset } = usePaging(JSON.stringify([q, status, overdue]));
  const { state, reload } = useQuery((signal) => rpc('list_waybills', {
    p_query: q === '' ? null : q, p_status: status === '' ? null : status, p_overdue_only: overdue, p_limit: LIMIT, p_offset: offset,
  }, parseWaybillPage, signal), [rpc, q, status, overdue, offset]);

  return (
    <>
      <h1 tabIndex={-1}>Waybills</h1>
      <p className="hint">A waybill never shows prices or amounts.</p>
      <form className="filters" role="search" onSubmit={(e) => e.preventDefault()}>
        <label htmlFor="wb-q">Search number, customer or driver</label>
        <input id="wb-q" type="search" value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} />
        <label htmlFor="wb-status">Status</label>
        <select id="wb-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {['draft', 'pending_approval', 'issued', 'delivered', 'cancelled'].map((k) => <option key={k} value={k}>{STATUS[k]}</option>)}
        </select>
        <div className="check"><input id="wb-overdue" type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} /><label htmlFor="wb-overdue">Late deliveries only</label></div>
      </form>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.items.length === 0} empty={q || status || overdue ? 'No waybills match these filters.' : 'No waybills yet.'}>
        {(d) => (
          <>
            <ul className="cards">
              {d.items.map((w) => (
                <li key={w.id} className="card">
                  <p className="title"><strong>Waybill</strong> {w.number ?? 'Draft'}</p>
                  <p>{w.customer}{w.deliverTo ? ` \u2192 ${w.deliverTo}` : ''}</p>
                  <p className="row"><span className="tag">{label(STATUS, w.status)}</span>{w.overdue && <span className="tag danger">Late</span>}<span>{w.lines === 1 ? '1 item' : `${w.lines} items`}</span></p>
                  <p className="hint">Delivery {shortDate(w.deliveryDate)}{w.sourceNumber ? ` \u00B7 from ${w.sourceNumber}` : ''}</p>
                  {w.receiver && <p className="hint">Received by {w.receiver} on {shortDate(w.deliveredAt)}</p>}
                </li>
              ))}
            </ul>
            <Pager total={d.total} limit={d.limit} offset={d.offset} onOffset={setOffset} />
          </>
        )}
      </QueryView>
    </>
  );
}
