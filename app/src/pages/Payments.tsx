import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { usePaging, useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { Pager } from '../components/Pager.tsx';
import { PaymentDialog } from './PaymentDialog.tsx';
import type { PaymentMode } from './PaymentDialog.tsx';
import { can, canWrite } from '../lib/caps.ts';
import { naira, plural, shortDate, shortDateTime } from '../lib/fmt.ts';
import { parsePendingPayments } from '../lib/model.ts';
import type { PendingPayment } from '../lib/model.ts';
import { METHOD, label } from '../lib/words.ts';

const LIMIT = 20;

// Payments someone has recorded as evidence that wait for the Owner (or an approver) to check the money and place it on invoices.
export function Payments() {
  const { rpc, session } = useApp();
  const { offset, setOffset } = usePaging('pending');
  const { state, reload } = useQuery((signal) => rpc('list_pending_payments', { p_limit: LIMIT, p_offset: offset }, parsePendingPayments, signal), [rpc, offset]);
  const [target, setTarget] = useState<PendingPayment | null>(null);
  const [recording, setRecording] = useState(false);
  const [notice, setNotice] = useState('');
  const holdsConfirm = session !== null && can(session, 'payments.confirm');
  const mayConfirm = session !== null && canWrite(session) && holdsConfirm;
  const mayRecord = session !== null && canWrite(session) && can(session, 'payments.record_evidence') && can(session, 'customers.manage');
  const mode: PaymentMode | null = recording ? { kind: 'pick' } : target === null ? null
    : { kind: 'confirm', paymentId: target.paymentId, customerId: target.customerId, customerName: target.customer, amount: target.amount, method: target.method, paidOn: target.paidOn, reference: target.reference };

  return (
    <>
      <h1 tabIndex={-1}>Payments</h1>
      <p className="hint">Money that has been recorded but not yet confirmed. Confirming checks the money against the bank, places it on invoices and issues the receipt. {mayRecord ? '' : 'To record a new payment, open the invoice.'}</p>
      {mayRecord && <p><button className="btn primary" type="button" onClick={() => setRecording(true)}>Record a payment</button></p>}
      <p className="banner info" role="status" hidden={notice === ''}>{notice}</p>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.items.length === 0} empty="No payments are waiting to be confirmed.">
        {(d) => (
          <>
            <p className="hint">{plural(d.total, 'payment waits', 'payments wait')} to be confirmed.</p>
            <ul className="cards">
              {d.items.map((p) => (
                <li key={p.paymentId} className="card">
                  <p className="row"><strong>{naira(p.amount)}</strong><span className="tag">Waiting to be checked</span></p>
                  <p>{p.customer}</p>
                  <p className="hint">{label(METHOD, p.method)} &middot; paid {shortDate(p.paidOn)}{p.reference ? ` \u00B7 reference ${p.reference}` : ''}</p>
                  <p className="hint">Recorded {shortDateTime(p.recordedAt)}{p.recordedBy ? ` by ${p.recordedBy}` : ''}</p>
                  {mayConfirm && (session?.isOwner || !p.mine)
                    ? <button className="btn primary" type="button" aria-label={`Confirm ${naira(p.amount)} from ${p.customer}`} onClick={() => setTarget(p)}>Confirm</button>
                    : <p className="hint">{!holdsConfirm ? 'Waiting for the Owner to confirm.' : session !== null && !canWrite(session) ? 'Confirming is switched off while your subscription is read-only.' : 'You recorded this one. Another approver or the Owner must confirm it.'}</p>}
                </li>
              ))}
            </ul>
            <Pager total={d.total} limit={d.limit} offset={d.offset} onOffset={setOffset} />
          </>
        )}
      </QueryView>
      <PaymentDialog open={target !== null || recording} mode={mode} canConfirmNow={recording && session?.isOwner === true} onClose={() => { setTarget(null); setRecording(false); }} onDone={(m) => { setTarget(null); setRecording(false); setNotice(m); reload(); }} />
    </>
  );
}
