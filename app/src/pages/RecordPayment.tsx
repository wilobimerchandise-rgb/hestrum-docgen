import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { PaymentDialog } from './PaymentDialog.tsx';
import { can, canWrite } from '../lib/caps.ts';
import type { DocDetail } from '../lib/model.ts';

/** "Record a payment" on an issued invoice that still owes money. Drawn only for a person allowed to record evidence, and only in full access. */
export function RecordPayment({ d, onChanged }: { d: DocDetail; onChanged: (message: string) => void }) {
  const { session } = useApp();
  const [open, setOpen] = useState(false);
  if (session === null || !canWrite(session) || !can(session, 'payments.record_evidence')) return null;
  if (d.docType !== 'invoice' || d.status !== 'issued' || d.position === null || d.position.balance === '0') return null;
  return (
    <section aria-label="Payment">
      <p><button className="btn primary" type="button" onClick={() => setOpen(true)}>Record a payment</button></p>
      <PaymentDialog open={open} mode={{ kind: 'new', customerId: d.customerId, customerName: d.customer }} canConfirmNow={session.isOwner}
        onClose={() => setOpen(false)} onDone={(m) => { setOpen(false); onChanged(m); }} />
    </section>
  );
}
