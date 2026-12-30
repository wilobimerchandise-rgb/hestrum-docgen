import { useState } from 'react';
import { useApp } from '../state/session.tsx';
import { useDebounced, usePaging, useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { Pager } from '../components/Pager.tsx';
import { CustomerForm } from './CustomerForm.tsx';
import { can, canWrite } from '../lib/caps.ts';
import { naira, plural } from '../lib/fmt.ts';
import { parseCustomerHits, parseCustomerPage } from '../lib/model.ts';
import type { CustomerHit } from '../lib/model.ts';
import { IMPORT_HREF, customerHref } from '../lib/route.ts';

const LIMIT = 20;

// Roles that may also read reports (and the Owner) see every customer with what each owes. A person who only manages customers finds one by typing at
// least 2 characters and sees no money: the server decides, this page only follows.
function WithBalances({ query, owingOnly }: { query: string; owingOnly: boolean }) {
  const { rpc } = useApp();
  const { offset, setOffset } = usePaging(JSON.stringify([query, owingOnly]));
  const { state, reload } = useQuery((signal) => rpc('list_customers', { p_query: query, p_owing_only: owingOnly, p_limit: LIMIT, p_offset: offset }, parseCustomerPage, signal), [rpc, query, owingOnly, offset]);
  return (
    <QueryView state={state} onRetry={reload} isEmpty={(d) => d.items.length === 0} empty={query !== '' ? 'No customer matches. Check the spelling.' : owingOnly ? 'Nobody owes anything right now.' : 'No customers yet. Add the first one.'}>
      {(d) => (
        <>
          <p className="hint">{plural(d.total, 'customer', 'customers')}{owingOnly ? ' who owe money' : ''}.</p>
          <ul className="cards">
            {d.items.map((c) => (
              <li key={c.id} className="card">
                <p className="title"><strong>{c.name}</strong></p>
                {c.phone !== null && <p className="hint">{c.phone}</p>}
                <p className="row">
                  {c.owed === '0' ? <span>Owes nothing</span> : <span>Owes <strong>{naira(c.owed)}</strong> on {plural(c.openInvoices, 'invoice', 'invoices')}</span>}
                  {c.overdue !== '0' && <span className="tag danger">Overdue {naira(c.overdue)}</span>}
                </p>
                <p><a className="btn" href={customerHref(c.id)} aria-label={`View customer ${c.name}`}>View customer</a></p>
              </li>
            ))}
          </ul>
          <Pager total={d.total} limit={d.limit} offset={d.offset} onOffset={setOffset} />
        </>
      )}
    </QueryView>
  );
}

function SearchOnly({ query }: { query: string }) {
  const { rpc } = useApp();
  const ready = query.length >= 2;
  const { state, reload } = useQuery((signal) => (ready ? rpc('search_customers', { p_query: query, p_limit: LIMIT, p_offset: 0 }, parseCustomerHits, signal) : Promise.resolve({ ok: true as const, data: [] as CustomerHit[] })), [rpc, query, ready]);
  if (!ready) return <p className="state">Type at least 2 letters of the name or phone number to find a customer.</p>;
  return (
    <QueryView state={state} onRetry={reload} isEmpty={(d) => d.length === 0} empty="No customer matches. Check the spelling, or add the customer.">
      {(hits) => (
        <ul className="cards">
          {hits.map((h) => (
            <li key={h.id} className="card">
              <p className="title"><strong>{h.name}</strong></p>
              {h.phone !== null && <p className="hint">{h.phone}</p>}
              <p><a className="btn" href={customerHref(h.id)} aria-label={`View customer ${h.name}`}>View customer</a></p>
            </li>
          ))}
        </ul>
      )}
    </QueryView>
  );
}

export function Customers() {
  const { session } = useApp();
  const [text, setText] = useState('');
  const [owingOnly, setOwingOnly] = useState(false);
  const [adding, setAdding] = useState(false);
  const query = useDebounced(text.trim(), 300);
  if (session === null) return null;
  const wide = can(session, 'reports.view');
  const mayAdd = canWrite(session) && can(session, 'customers.manage');
  return (
    <>
      <h1 tabIndex={-1}>Customers</h1>
      <p className="hint">{wide ? 'Everyone you invoice, and what each one still owes.' : 'Find a customer to see their details. Balances are shown only to the Owner and to people who may see reports.'}</p>
      <p className="row">
        {mayAdd && <button className="btn primary" type="button" onClick={() => setAdding(true)}>Add a customer</button>}
        {can(session, 'settings.manage') && <a className="btn" href={IMPORT_HREF}>Import from a file</a>}
      </p>
      <form className="filters" role="search" onSubmit={(e) => e.preventDefault()}>
        <label htmlFor="cust-q">Search name or phone number</label>
        <input id="cust-q" type="search" autoComplete="off" maxLength={100} value={text} onChange={(e) => setText(e.target.value)} />
        {wide && <div className="check"><input id="cust-owing" type="checkbox" checked={owingOnly} onChange={(e) => setOwingOnly(e.target.checked)} /><label htmlFor="cust-owing">Only customers who owe money</label></div>}
      </form>
      {wide ? <WithBalances query={query} owingOnly={owingOnly} /> : <SearchOnly query={query} />}
      <CustomerForm open={adding} mode={{ kind: 'new' }} onClose={() => setAdding(false)} onSaved={(id) => { setAdding(false); window.location.hash = customerHref(id); }} />
    </>
  );
}
