import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { CustomerForm } from './CustomerForm.tsx';
import { PaymentDialog } from './PaymentDialog.tsx';
import { can, canWrite } from '../lib/caps.ts';
import { reminderText, telHref, whatsappTo } from '../lib/customers.ts';
import { naira, plural, shortDate } from '../lib/fmt.ts';
import { parseCustomerOverview } from '../lib/model.ts';
import type { CustomerOverview } from '../lib/model.ts';
import { documentHref, hrefFor } from '../lib/route.ts';

function ReminderEditor({ initial, phone }: { initial: string; phone: string | null }) {
  const [text, setText] = useState(initial);
  const link = whatsappTo(phone, text);
  return (
    <details className="card">
      <summary>Payment reminder draft</summary>
      <label htmlFor="cd-reminder">Read it and change it if you like. You send it yourself.</label>
      <textarea id="cd-reminder" rows={10} maxLength={1500} value={text} onChange={(e) => setText(e.target.value)} />
      {link !== null
        ? <p><a className="btn primary" href={link} target="_blank" rel="noopener noreferrer">Open WhatsApp with this message</a></p>
        : <p className="hint">There is no valid phone number on this customer, so WhatsApp cannot be opened. Copy the text above, or add a phone number first.</p>}
    </details>
  );
}

function Reminder({ o }: { o: CustomerOverview }) {
  if (o.balance === null) return null;
  const text = reminderText({ name: o.customer.name, contact: o.customer.contactPerson, overdueTotal: o.balance.overdue, invoices: o.balance.invoices });
  return text === null ? null : <ReminderEditor initial={text} phone={o.customer.phone} />;
}

function Body({ o, onChanged }: { o: CustomerOverview; onChanged: (message: string) => void }) {
  const { session } = useApp();
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState(false);
  const c = o.customer; const b = o.balance;
  const write = session !== null && canWrite(session);
  const mayEdit = write && can(session, 'customers.manage');
  const mayPay = write && can(session, 'payments.record_evidence');
  const tel = telHref(c.phone);
  return (
    <>
      <h1 tabIndex={-1}>{c.name}</h1>
      <p><a className="btn" href={hrefFor('customers')}>All customers</a></p>
      <dl className="facts">
        <div><dt>Billing address</dt><dd>{c.billingAddress}</dd></div>
        {c.contactPerson !== null && <div><dt>Contact person</dt><dd>{c.contactPerson}</dd></div>}
        {c.phone !== null && <div><dt>Phone</dt><dd>{tel !== null ? <a href={tel}>{c.phone}</a> : c.phone}</dd></div>}
        {c.email !== null && <div><dt>Email</dt><dd><a href={`mailto:${encodeURIComponent(c.email)}`}>{c.email}</a></dd></div>}
        {c.notes !== null && <div><dt>Notes</dt><dd>{c.notes}</dd></div>}
      </dl>
      <p className="row">
        {mayEdit && <button className="btn" type="button" onClick={() => setEditing(true)}>Change details</button>}
        {mayPay && <button className="btn primary" type="button" onClick={() => setPaying(true)}>Record a payment</button>}
      </p>

      <h2>What they owe</h2>
      {b === null ? <p className="hint">Balances are shown only to the Owner and to people who may see reports.</p> : (
        <>
          <dl className="tiles">
            <div><dt>Owes</dt><dd>{naira(b.owed)}</dd><dd className="hint">{plural(b.openInvoices, 'open invoice', 'open invoices')}</dd></div>
            <div><dt>Overdue</dt><dd>{naira(b.overdue)}</dd></div>
          </dl>
          {b.invoices.length === 0 ? <p className="state">Nothing is owed. There are no open invoices.</p> : (
            <>
              <ul className="cards">
                {b.invoices.map((i) => (
                  <li key={i.invoiceId} className="card">
                    <p className="row"><strong>{i.number ?? 'Invoice'}</strong><span>{naira(i.balance)} left</span></p>
                    <p className="row">
                      <span className="hint">{i.dueDate === null ? 'No due date' : `Due ${shortDate(i.dueDate)}`}</span>
                      {i.overdue && <span className="tag danger">Overdue {plural(i.daysOver, 'day', 'days')}</span>}
                    </p>
                    <p><a className="btn" href={documentHref(i.invoiceId)} aria-label={`View invoice ${i.number ?? ''} of ${c.name}`}>View invoice</a></p>
                  </li>
                ))}
              </ul>
              {b.openInvoices > b.invoices.length && <p className="hint">The oldest {b.invoices.length} of {b.openInvoices} open invoices are shown.</p>}
            </>
          )}
          <Reminder o={o} />
        </>
      )}
      <CustomerForm open={editing} mode={{ kind: 'edit', customer: c }} onClose={() => setEditing(false)} onSaved={(_id, message) => { setEditing(false); onChanged(message); }} />
      <PaymentDialog open={paying} mode={{ kind: 'new', customerId: c.id, customerName: c.name }} canConfirmNow={session?.isOwner === true} onClose={() => setPaying(false)} onDone={(message) => { setPaying(false); onChanged(message); }} />
    </>
  );
}

// One customer: the details, and (for the Owner and report readers) what they owe, the invoices behind it and a reminder the person can send on WhatsApp.
export function CustomerDetail({ id }: { id: string | null }) {
  const { rpc } = useApp();
  const [notice, setNotice] = useState('');
  const { state, reload } = useQuery((signal) => (id === null ? Promise.resolve({ ok: false as const, kind: 'error' as const, code: 'CUSTOMER_NOT_FOUND' }) : rpc('customer_overview', { p_id: id }, parseCustomerOverview, signal)), [rpc, id]);
  if (id === null) return <><h1 tabIndex={-1}>Customer not found</h1><p><a className="btn" href={hrefFor('customers')}>All customers</a></p></>;
  return (
    <>
      <p className="banner info" role="status" hidden={notice === ''}>{notice}</p>
      <QueryView state={state} onRetry={reload} isEmpty={() => false} empty="">
        {(o) => <Body o={o} onChanged={(m) => { setNotice(m); reload(); }} />}
      </QueryView>
    </>
  );
}
