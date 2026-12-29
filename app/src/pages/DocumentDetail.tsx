import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { naira, plural, qty, shortDate, shortDateTime } from '../lib/fmt.ts';
import { documentHref, hrefFor } from '../lib/route.ts';
import { parseDocDetail } from '../lib/model.ts';
import type { DocDetail, TimelineEvent } from '../lib/model.ts';
import { DocumentActions } from './DocumentActions.tsx';
import { RecordPayment } from './RecordPayment.tsx';
import { DOC_TYPE, METHOD, PAYMENT, PAY_STATUS, STATUS, TIMELINE, humanise, label } from '../lib/words.ts';

const hasMoney = (k: string | null): k is string => k !== null && k !== '0';

function eventText(e: TimelineEvent): string {
  switch (e.kind) {
    case 'payment_confirmed': return `${naira(e.cash)} received${hasMoney(e.wht) ? `, ${naira(e.wht)} withholding tax` : ''}`;
    case 'customer_viewed': return e.count === null ? '' : `Opened ${plural(e.count, 'time', 'times')} (the time shown is the first)`;
    case 'payment_reversed': case 'voided': return e.detail ?? '';
    default: return '';
  }
}

function Facts({ d }: { d: DocDetail }) {
  const rows: Array<[string, string | null]> = [
    ['Customer', d.customer],
    ['Issued', d.issueDate === null ? null : shortDate(d.issueDate)],
    ['Due', d.dueDate === null ? null : shortDate(d.dueDate)],
    ['Valid until', d.validUntil === null ? null : shortDate(d.validUntil)],
    ['Payment terms', d.termsDays === null ? null : plural(d.termsDays, 'day', 'days')],
    ['PO reference', d.po],
    ['Created by', d.createdBy],
    ['Approved by', d.issuedBy],
  ];
  return (
    <dl className="facts">
      {rows.filter(([, v]) => v !== null).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      {d.sourceId !== null && <div><dt>From</dt><dd><a className="btn" href={documentHref(d.sourceId)}>{d.sourceNumber ?? 'the earlier document'}</a></dd></div>}
    </dl>
  );
}

function Body({ d, onChanged }: { d: DocDetail; onChanged: (message: string) => void }) {
  const t = d.totals;
  return (
    <>
      <p className="row">
        <span className="tag">{label(STATUS, d.status)}</span>
        {d.position && <span className="tag">{label(PAYMENT, d.position.state)}</span>}
        {d.position?.overdue && <span className="tag danger">Overdue</span>}
      </p>
      <Facts d={d} />
      <DocumentActions d={d} onChanged={onChanged} />
      <RecordPayment d={d} onChanged={onChanged} />
      {d.status === 'void' && <p className="banner danger" role="status"><strong>Void. </strong>{d.voidReason ?? 'No reason was recorded.'}{d.voidedAt ? ` (${shortDateTime(d.voidedAt)})` : ''}</p>}

      <h2>{d.lines.length > 0 ? 'Lines' : 'Details'}</h2>
      {d.lines.length === 0
        ? <p className="state">{d.docType === 'receipt' ? 'A receipt lists the payment, not goods or services.' : 'This document has no lines yet.'}</p>
        : (
          <ol className="lines">
            {d.lines.map((l) => (
              <li key={l.sn} className="card">
                <p className="title"><strong>{l.description}</strong></p>
                <p className="row"><span>{qty(l.qty)} &times; {naira(l.unit)}</span><span><strong>{naira(l.total)}</strong></span></p>
              </li>
            ))}
          </ol>
        )}

      {d.applied.length > 0 && (
        <>
          <h2>Paid these invoices</h2>
          <ul className="cards">
            {d.applied.map((a) => (
              <li key={a.invoiceId} className="card">
                <p className="title"><a className="btn" href={documentHref(a.invoiceId)}>{a.invoiceNumber ?? 'Invoice'}</a></p>
                <p className="row"><span>{naira(a.cash)}</span>{hasMoney(a.wht) && <span>Withholding tax {naira(a.wht)}</span>}</p>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>Totals</h2>
      {t === null
        ? <p className="state">The totals cannot be worked out yet. Check the lines and the VAT setting.</p>
        : (
          <dl className="facts totals">
            {t.subtotal !== null && d.docType !== 'receipt' && <div><dt>Subtotal</dt><dd>{naira(t.subtotal)}</dd></div>}
            {hasMoney(t.discount) && <div><dt>Discount</dt><dd>{naira(t.discount)}</dd></div>}
            {(d.vatEnabled || hasMoney(t.vat)) && <div><dt>VAT{d.vatRateBp === null ? '' : ` (${(d.vatRateBp / 100).toFixed(2).replace(/\.?0+$/, '')}%)`}</dt><dd>{naira(t.vat)}</dd></div>}
            <div><dt>Total</dt><dd><strong>{naira(t.total)}</strong></dd></div>
          </dl>
        )}

      {d.position && (
        <dl className="facts totals">
          <div><dt>Paid so far</dt><dd>{naira(d.position.settled)}</dd></div>
          <div><dt>Balance</dt><dd><strong>{naira(d.position.balance)}</strong></dd></div>
        </dl>
      )}

      {d.payments.length > 0 && (
        <>
          <h2>Payments</h2>
          <ul className="cards">
            {d.payments.map((p) => (
              <li key={p.paymentId} className="card">
                <p className="row"><strong>{naira(p.cash)}</strong><span className="tag">{label(PAY_STATUS, p.status)}</span></p>
                <p className="hint">{label(METHOD, p.method)}{p.paidOn ? ` \u00B7 paid ${shortDate(p.paidOn)}` : ''}{hasMoney(p.wht) ? ` \u00B7 withholding tax ${naira(p.wht)}` : ''}</p>
              </li>
            ))}
          </ul>
        </>
      )}

      {d.notes !== null && d.notes.trim() !== '' && <><h2>Notes</h2><p className="notes">{d.notes}</p></>}

      <h2>History</h2>
      <ol className="timeline">
        {d.timeline.map((e, i) => (
          <li key={`${e.kind}-${e.at}-${i}`}>
            <p className="row"><strong>{label(TIMELINE, e.kind) || humanise(e.kind)}</strong><span className="hint">{shortDateTime(e.at)}</span></p>
            {(e.by !== null || eventText(e) !== '') && <p className="hint">{[e.by, eventText(e)].filter((x) => x !== null && x !== '').join(' \u00B7 ')}</p>}
          </li>
        ))}
      </ol>
    </>
  );
}

export function DocumentDetail({ id }: { id: string | null }) {
  const { rpc } = useApp();
  const { state, reload } = useQuery(
    (signal) => (id === null ? Promise.resolve({ ok: false as const, kind: 'error' as const, code: 'DOCUMENT_NOT_FOUND' }) : rpc('get_document_detail', { p_id: id }, parseDocDetail, signal)),
    [rpc, id],
  );
  const [notice, setNotice] = useState('');
  const changed = (message: string) => { setNotice(message); reload(); };
  const title = state.status === 'ready' ? `${label(DOC_TYPE, state.data.docType)} ${state.data.number ?? '(draft)'}` : 'Document';
  const missing = state.status === 'error' && state.code === 'DOCUMENT_NOT_FOUND';
  return (
    <>
      <p><a className="btn" href={hrefFor('documents')}>&larr; All documents</a></p>
      <h1 tabIndex={-1}>{title}</h1>
      <p className="banner info" role="status" hidden={notice === ''}>{notice}</p>
      {missing
        ? <p className="state" role="alert">This document does not exist, or you cannot see it.</p>
        : <QueryView state={state} onRetry={reload} isEmpty={() => false} empty="">{(d) => <Body d={d} onChanged={changed} />}</QueryView>}
    </>
  );
}
