import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { usePaging, useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { Pager } from '../components/Pager.tsx';
import { DocumentActions } from './DocumentActions.tsx';
import { naira, plural, shortDate } from '../lib/fmt.ts';
import { parseDocPage } from '../lib/model.ts';
import { documentHref } from '../lib/route.ts';
import { DOC_TYPE, label } from '../lib/words.ts';

const LIMIT = 20;

// The documents waiting for approval, in the server's order (most recently changed first). Each card can be opened for a full review, approved, or returned with a comment.
// The buttons are the same ones as on the detail page and the server checks every one again.
export function Approvals() {
  const { rpc } = useApp();
  const { offset, setOffset } = usePaging('pending_approval');
  const { state, reload } = useQuery((signal) => rpc('list_documents', { p_status: 'pending_approval', p_limit: LIMIT, p_offset: offset }, parseDocPage, signal), [rpc, offset]);
  const [notice, setNotice] = useState('');
  const changed = (message: string) => { setNotice(message); reload(); };

  return (
    <>
      <h1 tabIndex={-1}>Approvals</h1>
      <p className="hint">Quotations and invoices that someone has submitted and that wait for a decision. Open one to check every line before you decide.</p>
      <p className="banner info" role="status" hidden={notice === ''}>{notice}</p>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.items.length === 0} empty="Nothing is waiting for approval.">
        {(d) => (
          <>
            <p className="hint">{plural(d.total, 'document waits', 'documents wait')} for approval.</p>
            <ul className="cards">
              {d.items.map((r) => (
                <li key={r.id} className="card">
                  <p className="title"><strong>{label(DOC_TYPE, r.docType)}</strong> {r.number ?? 'Draft'}</p>
                  <p>{r.customer}</p>
                  <p className="row"><span><strong>{naira(r.total)}</strong></span>{r.dueDate && <span>Due {shortDate(r.dueDate)}</span>}</p>
                  <p className="hint">{r.createdBy ? `Made by ${r.createdBy}` : 'Maker not shown'}</p>
                  <p><a className="btn" href={documentHref(r.id)} aria-label={`Review ${label(DOC_TYPE, r.docType)} ${r.number ?? 'draft'} for ${r.customer}`}>Review</a></p>
                  <DocumentActions d={r} only={['approve', 'return']} who={r.customer} onChanged={changed} />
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
