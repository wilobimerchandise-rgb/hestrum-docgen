import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useApp } from '../state/session.tsx';
import { Modal } from '../components/Modal.tsx';
import { EMPTY_FIELDS, LIMITS, fieldsProblem, fieldsToArgs, ngPhone, sameCustomer } from '../lib/customers.ts';
import type { CustomerFields } from '../lib/customers.ts';
import { parseCustomerHits, parseCustomerId } from '../lib/model.ts';
import type { CustomerFull, CustomerHit } from '../lib/model.ts';
import { customerHref } from '../lib/route.ts';
import { actionError, customerError } from '../lib/words.ts';

export type CustomerFormMode = { kind: 'new' } | { kind: 'edit'; customer: CustomerFull };

const fromCustomer = (c: CustomerFull): CustomerFields => ({
  name: c.name, address: c.billingAddress, contact: c.contactPerson ?? '', phone: c.phone ?? '', email: c.email ?? '', notes: c.notes ?? '',
});

// Add or change a customer. Before a NEW customer is saved, the form looks for one with the same name or the same phone number and shows it, so the same
// customer is not added twice by accident; the person can still choose "Add anyway". The server checks every field again and decides.
function Form({ mode, onBusy, onClose, onSaved }: { mode: CustomerFormMode; onBusy: (b: boolean) => void; onClose: () => void; onSaved: (id: string, message: string) => void }) {
  const { rpc, expire } = useApp();
  const [f, setF] = useState<CustomerFields>(mode.kind === 'edit' ? fromCustomer(mode.customer) : EMPTY_FIELDS);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [dupes, setDupes] = useState<CustomerHit[]>([]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { onBusy(busy); }, [busy, onBusy]);
  const set = (k: keyof CustomerFields) => (e: { target: { value: string } }) => { setF((old) => ({ ...old, [k]: e.target.value })); setDupes([]); };

  async function findSame(): Promise<CustomerHit[] | string> {
    const found = new Map<string, CustomerHit>();
    const queries = [f.name.trim().replace(/\s+/g, ' '), ngPhone(f.phone) === null ? '' : f.phone.trim()].filter((q) => q.length >= 2);
    for (const q of queries) {
      const r = await rpc('search_customers', { p_query: q, p_limit: 20, p_offset: 0 }, parseCustomerHits);
      if (!alive.current) return [];
      if (!r.ok) { if (r.kind === 'signin') expire(); return `Could not check whether this customer already exists. ${actionError(r.kind, r.code)}`; }
      for (const h of r.data) if (sameCustomer({ name: f.name, phone: ngPhone(f.phone) }, h)) found.set(h.id, h);
    }
    return [...found.values()];
  }

  async function save() {
    const args = fieldsToArgs(f);
    if (mode.kind === 'edit') {
      const r = await rpc('update_customer', { p_id: mode.customer.id, ...args }, () => true);
      if (!alive.current) return;
      setBusy(false);
      if (r.ok) { onSaved(mode.customer.id, 'Customer details saved.'); return; }
      if (r.kind === 'signin') { expire(); return; }
      setFailed(customerError(r.kind, r.code));
      return;
    }
    const r = await rpc('create_customer', args, parseCustomerId);
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) { onSaved(r.data, `${f.name.trim()} was added.`); return; }
    if (r.kind === 'signin') { expire(); return; }
    const unsure = r.code === null && (r.kind === 'offline' || r.kind === 'error' || r.kind === 'invalid');
    setFailed(`${customerError(r.kind, r.code)}${unsure ? ' The customer may have been saved. Search for the name before you try again.' : ''}`);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const problem = fieldsProblem(f);
    if (problem !== null) { setFailed(problem); return; }
    setBusy(true); setFailed('');
    if (mode.kind === 'new' && dupes.length === 0) {
      const same = await findSame();
      if (!alive.current) return;
      if (typeof same === 'string') { setBusy(false); setFailed(same); return; }
      if (same.length > 0) { setBusy(false); setDupes(same); return; }
    }
    await save();
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <label htmlFor="cu-name">Name</label>
      <input id="cu-name" type="text" required maxLength={LIMITS.name} autoComplete="off" value={f.name} onChange={set('name')} />
      <label htmlFor="cu-address">Billing address</label>
      <textarea id="cu-address" required rows={3} maxLength={LIMITS.address} value={f.address} onChange={set('address')} />
      <label htmlFor="cu-contact">Contact person (optional)</label>
      <input id="cu-contact" type="text" maxLength={LIMITS.contact} autoComplete="off" value={f.contact} onChange={set('contact')} />
      <label htmlFor="cu-phone">Phone (optional)</label>
      <input id="cu-phone" type="tel" inputMode="tel" maxLength={LIMITS.phone} autoComplete="off" value={f.phone} onChange={set('phone')} aria-describedby="cu-phone-hint" />
      <p id="cu-phone-hint" className="hint">{f.phone.trim() === '' ? 'For example 0803 123 4567. It is used for WhatsApp.' : ngPhone(f.phone) === null ? 'This is not a Nigerian phone number.' : `Saved as ${ngPhone(f.phone)}.`}</p>
      <label htmlFor="cu-email">Email (optional)</label>
      <input id="cu-email" type="email" maxLength={LIMITS.email} autoComplete="off" value={f.email} onChange={set('email')} />
      <label htmlFor="cu-notes">Notes (optional)</label>
      <textarea id="cu-notes" rows={2} maxLength={LIMITS.notes} value={f.notes} onChange={set('notes')} />

      {dupes.length > 0 && (
        <div className="banner warning" role="alert">
          <p><strong>This customer may already exist.</strong></p>
          <ul className="cards">
            {dupes.map((d) => (
              <li key={d.id} className="card"><a href={customerHref(d.id)} onClick={onClose}>{d.name}{d.phone ? ` \u00B7 ${d.phone}` : ''}</a></li>
            ))}
          </ul>
          <p className="hint">Open the existing customer, or add this one anyway if it is a different customer.</p>
          <p><button className="btn" type="button" disabled={busy} onClick={() => { setBusy(true); setFailed(''); void save(); }}>Add anyway</button></p>
        </div>
      )}
      <p className="banner danger" role="alert" hidden={failed === ''}>{failed}</p>
      <p className="row">
        <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Saving\u2026' : mode.kind === 'edit' ? 'Save changes' : 'Add customer'}</button>
        <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
      </p>
    </form>
  );
}

export function CustomerForm({ open, mode, onClose, onSaved }: { open: boolean; mode: CustomerFormMode; onClose: () => void; onSaved: (id: string, message: string) => void }) {
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!open) setBusy(false); }, [open]);
  return (
    <Modal open={open} title={mode.kind === 'edit' ? 'Change customer details' : 'Add a customer'} busy={busy} onClose={onClose}>
      <Form mode={mode} onBusy={setBusy} onClose={onClose} onSaved={onSaved} />
    </Modal>
  );
}
