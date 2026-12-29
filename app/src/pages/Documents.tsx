import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useDebounced, usePaging, useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { Pager } from '../components/Pager.tsx';
import { naira, shortDate } from '../lib/fmt.ts';
import { parseDocPage } from '../lib/model.ts';
import { documentHref } from '../lib/route.ts';
import { DOC_TYPE, PAYMENT, STATUS, label } from '../lib/words.ts';

const LIMIT = 20;

export function Documents() {
  const { rpc } = useApp();
  const [query, setQuery] = useState(''); const [type, setType] = useState(''); const [status, setStatus] = useState(''); const [overdue, setOverdue] = useState(false);
    const q = useDebounced(query.trim(), 300);
  const { offset, setOffset } = usePaging(JSON.stringify([q, type, status, overdue]));
  const { state, reload } = useQuery((signal) => rpc('list_documents', {
    p_query: q === '' ? null : q, p_doc_type: type === '' ? null : type, p_status: status === '' ? null : status, p_overdue_only: overdue, p_limit: LIMIT, p_offset: offset,
  }, parseDocPage, signal), [rpc, q, type, status, overdue, offset]);

  return (
    <>
      <h1 tabIndex={-1}>Documents</h1>
      <form className="filters" role="search" onSubmit={(e) => e.preventDefault()}>
        <label htmlFor="doc-q">Search number, customer or PO</label>
        <input id="doc-q" type="search" value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} />
        <label htmlFor="doc-type">Type</label>
        <select id="doc-type" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {Object.entries(DOC_TYPE).filter(([k]) => k !== 'waybill').map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <label htmlFor="doc-status">Status</label>
        <select id="doc-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {['draft', 'pending_approval', 'issued', 'accepted', 'declined', 'void'].map((k) => <option key={k} value={k}>{STATUS[k]}</option>)}
        </select>
        <div className="check"><input id="doc-overdue" type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} /><label htmlFor="doc-overdue">Overdue invoices only</label></div>
      </form>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.items.length === 0} empty={q || type || status || overdue ? 'No documents match these filters.' : 'No documents yet.'}>
        {(d) => (
          <>
            <ul className="cards">
              {d.items.map((r) => (
                <li key={r.id} className="card">
                  <p className="title"><strong>{label(DOC_TYPE, r.docType)}</strong> {r.number ?? 'Draft'}</p>
                  <p>{r.customer}</p>
                  <p className="row"><span>{naira(r.total)}</span>{r.balance !== null && <span>Balance {naira(r.balance)}</span>}</p>
                  <p className="row">
                    <span className="tag">{label(STATUS, r.status)}</span>
                    {r.paymentState && <span className="tag">{label(PAYMENT, r.paymentState)}</span>}
                    {r.overdue && <span className="tag danger">Overdue</span>}
                  </p>
                  <p className="hint">Issued {shortDate(r.issueDate)}{r.dueDate ? ` \u00B7 due ${shortDate(r.dueDate)}` : ''}{r.createdBy ? ` \u00B7 by ${r.createdBy}` : ''}</p>
                  <p><a className="btn" href={documentHref(r.id)} aria-label={`View details of ${label(DOC_TYPE, r.docType)} ${r.number ?? 'draft'} for ${r.customer}`}>View details</a></p>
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
