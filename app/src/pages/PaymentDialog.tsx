import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { useStepUp } from '../state/stepup.tsx';
import { QueryView } from '../components/QueryView.tsx';
import { Modal } from '../components/Modal.tsx';
import { SharePanel } from './DocumentActions.tsx';
import { can, canWrite } from '../lib/caps.ts';
import { useDebounced } from '../state/query.ts';
import { lagosDay, naira, shortDate } from '../lib/fmt.ts';
import { parseConfirmed, parseCustomerHits, parseOpenInvoices, parsePaymentId } from '../lib/model.ts';
import type { CustomerHit, OpenInvoiceRow } from '../lib/model.ts';
import { ALLOCATION_WORDS, checkAllocation, koboToInput, leftToPlace, nairaToKobo, spread } from '../lib/payments.ts';
import type { Allocation } from '../lib/payments.ts';
import { METHOD, actionError } from '../lib/words.ts';

export type PaymentMode =
  | { kind: 'new'; customerId: string; customerName: string }
  | { kind: 'pick' }
  | { kind: 'confirm'; paymentId: string; customerId: string; customerName: string; amount: string; method: string; paidOn: string; reference: string | null };

interface Typed { cash: string; wht: string; }

// One form for both jobs. "new" records the money a customer paid, and (for the Owner) confirms it in the same step. "confirm" places a payment someone
// else already recorded. The sum of cash given to invoices must equal the payment; the server checks every rule again and decides.
export interface Confirmation { message: string; receiptId: string; receiptNumber: string; }
type Resolved = Exclude<PaymentMode, { kind: 'pick' }>;

function PaymentForm({ mode, canConfirmNow, onBusy, onClose, onDone, onConfirmed }: { mode: Resolved; canConfirmNow: boolean; onBusy: (b: boolean) => void; onClose: () => void; onDone: (message: string) => void; onConfirmed: (c: Confirmation) => void }) {
  const { rpc, expire } = useApp();
  const { guard, prompt } = useStepUp();
  const { state, reload } = useQuery((signal) => rpc('list_open_invoices', { p_customer_id: mode.customerId }, parseOpenInvoices, signal), [rpc, mode.customerId]);
  const today = lagosDay(Date.now());
  const key = useRef(crypto.randomUUID());
  const recorded = useRef<string | null>(null);
  const alive = useRef(true);
  const [amountText, setAmountText] = useState('');
  const [method, setMethod] = useState('transfer');
  const [paidOn, setPaidOn] = useState(today);
  const [reference, setReference] = useState('');
  const [confirmNow, setConfirmNow] = useState(canConfirmNow);
  const [typed, setTyped] = useState<Record<string, Typed>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [locked, setLocked] = useState(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { onBusy(busy); }, [busy, onBusy]);

  const isNew = mode.kind === 'new';
  const amount = isNew ? nairaToKobo(amountText) : mode.amount;
  const amountOk = amount !== null && amount !== '0';
  const showAlloc = !isNew || confirmNow;

  function readRows(invoices: readonly OpenInvoiceRow[]): { rows: Allocation[]; bad: boolean } {
    const rows: Allocation[] = []; let bad = false;
    for (const inv of invoices) {
      const t = typed[inv.invoiceId]; if (t === undefined) continue;
      const cash = t.cash.trim() === '' ? '0' : nairaToKobo(t.cash); const wht = t.wht.trim() === '' ? '0' : nairaToKobo(t.wht);
      if (cash === null || wht === null) { bad = true; continue; }
      if (cash === '0' && wht === '0') continue;
      rows.push({ invoiceId: inv.invoiceId, cash, wht });
    }
    return { rows, bad };
  }

  function problemFor(invoices: readonly OpenInvoiceRow[]): string | null {
    if (!amountOk || amount === null) return null;
    const { rows, bad } = readRows(invoices);
    if (bad) return 'An amount is not valid. Use naira and at most two decimals.';
    const p = checkAllocation(amount, rows, invoices);
    return p === null ? null : ALLOCATION_WORDS[p];
  }

  function fill(invoices: readonly OpenInvoiceRow[]) {
    if (!amountOk || amount === null) return;
    const out: Record<string, Typed> = {};
    for (const r of spread(amount, invoices).rows) out[r.invoiceId] = { cash: koboToInput(r.cash), wht: '' };
    setTyped(out);
  }

  async function submit(e: FormEvent, invoices: readonly OpenInvoiceRow[]) {
    e.preventDefault();
    if (busy || !amountOk || amount === null) return;
    if (showAlloc && (problemFor(invoices) !== null || note.trim() === '')) return;
    setBusy(true); setFailed('');
    const fail = (r: { kind: string; code: string | null }) => {
      if (r.kind === 'signin') { expire(); return; }
      const why = actionError(r.kind, r.code);
      setFailed(recorded.current !== null && isNew ? `The payment was recorded and is waiting, but it could not be confirmed. ${why} You can try again here, or confirm it later from Payments.` : why);
    };
    let id = isNew ? recorded.current : mode.paymentId;
    if (id === null && mode.kind === 'new') {
      const r = await rpc('record_payment', { p_key: key.current, p_customer_id: mode.customerId, p_amount_kobo: amount, p_method: method, p_paid_on: paidOn,
        p_reference: reference.trim() === '' ? null : reference.trim(), p_evidence_path: null }, parsePaymentId);
      if (!alive.current) return;
      if (!r.ok) { setBusy(false); fail(r); return; }
      id = r.data; recorded.current = id; setLocked(true);
    }
    if (!showAlloc || id === null) { setBusy(false); onDone(`Payment of ${naira(amount)} recorded. It waits for the Owner to confirm.`); return; }
    const { rows } = readRows(invoices);
    const payId = id;
    const c = await guard(() => rpc('confirm_payment', { p_payment_id: payId, p_allocations: rows.map((x) => ({ invoice_id: x.invoiceId, cash_kobo: x.cash, wht_kobo: x.wht })), p_note: note.trim() }, parseConfirmed));;
    if (!alive.current) return;
    setBusy(false);
    if (c.ok) { onConfirmed({ message: `Payment of ${naira(amount)} confirmed. Receipt ${c.data.receiptNumber} was issued.`, receiptId: c.data.receiptId, receiptNumber: c.data.receiptNumber }); return; }
    fail(c);
  }

  return (
    <>
    <QueryView state={state} onRetry={reload} isEmpty={() => false} empty="">
      {(invoices) => {
        const problem = showAlloc ? problemFor(invoices) : null;
        const { rows } = readRows(invoices);
        const left = amountOk && amount !== null ? leftToPlace(amount, rows) : null;
        const ready = amountOk && (!showAlloc || (problem === null && note.trim() !== ''));
        return (
          <form onSubmit={(e) => void submit(e, invoices)}>
            <p className="hint">Customer: <strong>{mode.customerName}</strong></p>
            {isNew ? (
              <>
                <label htmlFor="pay-amount">Amount received (&#8358;)</label>
                <input id="pay-amount" type="text" inputMode="decimal" autoComplete="off" required value={amountText} disabled={locked} onChange={(e) => setAmountText(e.target.value)} aria-describedby="pay-amount-hint" />
                <p id="pay-amount-hint" className="hint">{amountText.trim() === '' ? 'For example 150000 or 150,000.50' : amount === null || amount === '0' ? 'This is not an amount of money.' : `That is ${naira(amount)}.`}</p>
                <label htmlFor="pay-method">How it was paid</label>
                <select id="pay-method" value={method} disabled={locked} onChange={(e) => setMethod(e.target.value)}>
                  {Object.entries(METHOD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <label htmlFor="pay-date">Date paid</label>
                <input id="pay-date" type="date" required max={today} value={paidOn} disabled={locked} onChange={(e) => setPaidOn(e.target.value)} />
                <label htmlFor="pay-ref">Bank reference (if any)</label>
                <input id="pay-ref" type="text" maxLength={100} autoComplete="off" value={reference} disabled={locked} onChange={(e) => setReference(e.target.value)} />
                {canConfirmNow && <div className="check"><input id="pay-now" type="checkbox" checked={confirmNow} disabled={locked} onChange={(e) => setConfirmNow(e.target.checked)} /><label htmlFor="pay-now">I have checked the money. Confirm it now and issue the receipt.</label></div>}
                {!canConfirmNow && <p className="hint">This records the payment as evidence. The Owner checks the money and confirms it.</p>}
              </>
            ) : (
              <dl className="facts">
                <div><dt>Amount</dt><dd><strong>{naira(mode.amount)}</strong></dd></div>
                <div><dt>How</dt><dd>{METHOD[mode.method] ?? mode.method}, paid {shortDate(mode.paidOn)}</dd></div>
                {mode.reference !== null && <div><dt>Reference</dt><dd>{mode.reference}</dd></div>}
              </dl>
            )}

            {showAlloc && (
              <>
                <h3>Which invoices does it pay?</h3>
                {invoices.length === 0 ? <p className="state">This customer has no open invoices to pay.</p> : (
                  <>
                    <p><button className="btn" type="button" disabled={busy || !amountOk} onClick={() => fill(invoices)}>Fill in automatically, oldest first</button></p>
                    <ul className="cards">
                      {invoices.map((inv, i) => {
                        const t = typed[inv.invoiceId] ?? { cash: '', wht: '' };
                        const set = (patch: Partial<Typed>) => setTyped((s) => ({ ...s, [inv.invoiceId]: { ...t, ...patch } }));
                        return (
                          <li key={inv.invoiceId} className="card">
                            <p className="row"><strong>{inv.number ?? 'Invoice'}</strong>{inv.overdue && <span className="tag danger">Overdue</span>}</p>
                            <p className="hint">Owes {naira(inv.balance)} of {naira(inv.total)}{inv.dueDate ? ` \u00B7 due ${shortDate(inv.dueDate)}` : ''}</p>
                            <label htmlFor={`pay-cash-${i}`}>Cash to this invoice (&#8358;)</label>
                            <input id={`pay-cash-${i}`} type="text" inputMode="decimal" autoComplete="off" value={t.cash} onChange={(e) => set({ cash: e.target.value })} />
                            <label htmlFor={`pay-wht-${i}`}>Tax the customer withheld (&#8358;)</label>
                            <input id={`pay-wht-${i}`} type="text" inputMode="decimal" autoComplete="off" value={t.wht} onChange={(e) => set({ wht: e.target.value })} />
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
                <p className={problem === null && left === '0' ? 'hint' : 'error'} role="status">
                  {left === null ? 'Enter the amount first.' : problem !== null ? problem : `Everything is placed: ${naira(amount)} goes to ${rows.length === 1 ? '1 invoice' : `${rows.length} invoices`}.`}
                </p>
                <label htmlFor="pay-note">How did you check the money?</label>
                <input id="pay-note" type="text" required maxLength={300} autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} />
              </>
            )}
            <p className="error" role="alert" hidden={failed === ''}>{failed}</p>
            <p className="row">
              <button className="btn primary" type="submit" disabled={busy || !ready}>{busy ? 'Saving\u2026' : showAlloc ? 'Confirm payment' : 'Record payment'}</button>
              <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
            </p>
          </form>
        );
      }}
    </QueryView>
    {prompt}
    </>
  );
}

// Step one when no invoice is open: find the customer. Two letters or more of the name, or three digits of the phone number, as the server requires.
function CustomerPicker({ onPick, onClose }: { onPick: (c: CustomerHit) => void; onClose: () => void }) {
  const { rpc } = useApp();
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 300);
  const ready = q.length >= 2;
  const { state, reload } = useQuery((signal) => (ready ? rpc('search_customers', { p_query: q, p_limit: 20, p_offset: 0 }, parseCustomerHits, signal) : Promise.resolve({ ok: true as const, data: [] as CustomerHit[] })), [rpc, q, ready]);
  return (
    <>
      <label htmlFor="cust-q">Who paid? Type part of the name or phone number</label>
      <input id="cust-q" type="search" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
      {!ready ? <p className="hint">Type at least 2 letters.</p> : (
        <QueryView state={state} onRetry={reload} isEmpty={(d) => d.length === 0} empty="No customer matches. Check the spelling.">
          {(hits) => (
            <ul className="cards">
              {hits.map((h) => (
                <li key={h.id} className="card">
                  <button className="btn" type="button" onClick={() => onPick(h)}>{h.name}{h.phone ? ` \u00B7 ${h.phone}` : ''}</button>
                </li>
              ))}
            </ul>
          )}
        </QueryView>
      )}
      <p><button className="btn" type="button" onClick={onClose}>Cancel</button></p>
    </>
  );
}

export function PaymentDialog({ open, mode, canConfirmNow, onClose, onDone }: { open: boolean; mode: PaymentMode | null; canConfirmNow: boolean; onClose: () => void; onDone: (message: string) => void }) {
  const { session } = useApp();
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<CustomerHit | null>(null);
  const [confirmed, setConfirmed] = useState<Confirmation | null>(null);
  useEffect(() => { if (!open) { setPicked(null); setConfirmed(null); setBusy(false); } }, [open]);
  const resolved: Resolved | null = mode === null ? null : mode.kind === 'pick' ? (picked === null ? null : { kind: 'new', customerId: picked.id, customerName: picked.name }) : mode;
  // Closing after a confirmation (button, Escape or Done) reports it, so the page shows the notice and reloads; closing before that is a plain cancel.
  const finish = () => { if (confirmed !== null) onDone(confirmed.message); else onClose(); };
  const mayShare = session !== null && canWrite(session) && can(session, 'documents.share');
  const title = confirmed !== null ? 'Payment confirmed' : mode?.kind === 'confirm' ? 'Confirm this payment' : mode?.kind === 'pick' && picked === null ? 'Record a payment: choose the customer' : 'Record a payment';
  return (
    <Modal open={open && mode !== null} title={title} busy={busy} onClose={finish}>
      {confirmed !== null ? (
        <>
          <p role="status">{confirmed.message}</p>
          {mayShare
            ? <SharePanel d={{ id: confirmed.receiptId, docType: 'receipt', number: confirmed.receiptNumber, status: 'issued' }} onClose={finish} />
            : <p><button className="btn primary" type="button" onClick={finish}>Done</button></p>}
        </>
      ) : mode !== null && resolved === null ? <CustomerPicker onPick={setPicked} onClose={onClose} />
        : resolved !== null && <PaymentForm mode={resolved} canConfirmNow={canConfirmNow} onBusy={setBusy} onClose={onClose} onDone={onDone} onConfirmed={setConfirmed} />}
    </Modal>
  );
}
