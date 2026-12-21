-- 0031_authorisation_snapshot.sql
-- Playbook 11.11 step 4 (database side), decisions D19, D20, D25 and tests T-73, T-75, T-76.
-- "At issue, the snapshot stores the signature version hash (or none), the show-signature and show-stamp flags, the Owner name, and the full stamp
--  specification: business name, status text, date text, colour, font and layout version. ... Changing the signature, the toggles or the Business Name
--  affects only documents issued afterwards."  Run after 0030.
--
-- What this migration does:
--   1. authorisation_for(status, date): the "authorisation" object that goes into every new snapshot (invoice, quotation, receipt, credit note, waybill).
--      With the stamp on it also checks that the stamp name can print; if not, issuing is refused BEFORE anything is numbered (the whole statement
--      rolls back, so no number is consumed, T-75).
--   2. The four functions that freeze a snapshot (issue_core, confirm_core for receipts, issue_credit_core, issue_waybill_core) are replaced with
--      identical copies that add one key, 'authorisation', to the snapshot before it is hashed. Nothing else in them changes.
--   3. The public share page no longer carries the authorisation object (the owner name and signature hash are not needed to show a document).
--   4. signature_settings gets the stamp colour (default is an assumption: the playbook says "dark-green brand colour" and gives no value).
-- Documents issued before this migration have no 'authorisation' key and keep rendering exactly as before (T-76).

-- 1. Colour ---------------------------------------------------------------------------------------------------------------------
alter table signature_settings add column stamp_colour text not null default '#14532d' check (stamp_colour ~ '^#[0-9a-f]{6}$');

-- 2. The authorisation object -----------------------------------------------------------------------------------------------
-- "24 SEP 2026": the day, a fixed English month abbreviation (never the database's locale) and the year.
create function stamp_date_text(p_date date) returns text
language sql immutable as $$
  select lpad(extract(day from p_date)::int::text, 2, '0') || ' '
      || (array['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'])[extract(month from p_date)::int] || ' '
      || extract(year from p_date)::int::text $$;

-- p_status is PAID, PART PAID or ISSUED (the caller decides: receipts by 7.9/D20, every other type ISSUED); p_issue is the Lagos issue date.
create function authorisation_for(p_status text, p_issue date) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare a jsonb; s signature_settings%rowtype; v_name text; v_fit jsonb; v_stamp jsonb; cfg stamp_font%rowtype;
begin
  if p_status is null or p_status not in ('PAID', 'PART PAID', 'ISSUED') then raise exception 'STAMP_STATUS_INVALID' using errcode = 'P0001'; end if;
  if p_issue is null then raise exception 'STAMP_DATE_INVALID' using errcode = 'P0001'; end if;
  select * into s from signature_settings;
  select * into cfg from stamp_font;
  a := authorisation_snapshot();
  if s.show_stamp then
    select business_name into v_name from business_settings;
    v_fit := stamp_fit(coalesce(s.stamp_name, v_name));
    if not (v_fit ->> 'ok')::boolean then
      if v_fit ->> 'code' = 'EMPTY' then
        raise exception 'STAMP_NAME_NOT_SET' using errcode = 'P0001', detail = 'BUSINESS NAME NOT SET';
      end if;
      raise exception 'STAMP_NAME_DOES_NOT_FIT' using errcode = 'P0001', detail = v_fit ->> 'reason', hint = v_fit ->> 'code';
    end if;
    v_stamp := jsonb_build_object('business_name', v_fit ->> 'name', 'status_text', p_status, 'date_text', stamp_date_text(p_issue),
                                  'colour', s.stamp_colour, 'font', cfg.font, 'layout_version', cfg.layout_version);
  end if;
  return a || jsonb_build_object('stamp', v_stamp);       -- 'stamp' is JSON null when the stamp is switched off
end $$;
revoke all on function stamp_date_text(date), authorisation_for(text, date) from public, anon, authenticated;

-- 3. The four issue paths: unchanged except for one added snapshot key ------------------------------------------------------

-- issue_core (from 0004): the snapshot gains the key 'authorisation'.
create or replace function issue_core(p_id uuid, p_now timestamptz) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d documents%rowtype; s business_settings%rowtype; c customers%rowtype;
  v_calc jsonb; v_total bigint; v_year int; v_number text; v_issue date; v_due date;
  v_prev text; v_snap jsonb; v_hash text; v_seq bigint; v_creator text; v_issuer text; v_lines jsonb;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED' using errcode = '42501'; end if;
  select * into d from documents where id = p_id for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.snapshot is not null then return d.number; end if;
  if d.status not in ('draft', 'pending_approval') then raise exception 'STATUS_NOT_ISSUABLE' using errcode = 'P0001'; end if;

  select * into s from business_settings;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  select * into c from customers where id = d.customer_id;
  if not found then raise exception 'CUSTOMER_MISSING' using errcode = 'P0001'; end if;
  if d.doc_type = 'quotation' and d.valid_until is null then raise exception 'VALID_UNTIL_REQUIRED' using errcode = 'P0001'; end if;
  if d.doc_type = 'invoice' and d.payment_terms_days is null then raise exception 'TERMS_REQUIRED' using errcode = 'P0001'; end if;
  if d.vat_enabled and (btrim(coalesce(s.tin, '')) = '' or btrim(coalesce(s.registration_number, '')) = '') then
    raise exception 'VAT_COMPLIANCE_MISSING' using errcode = 'P0001';
  end if;
  if btrim(coalesce(s.bank_name, '')) = '' or btrim(coalesce(s.account_name, '')) = '' or btrim(coalesce(s.account_number, '')) = '' then
    raise exception 'BANK_DETAILS_MISSING' using errcode = 'P0001';
  end if;

  v_calc := doc_compute(d.id);                      -- revalidates the lines, discount and VAT with the money engine
  v_total := (v_calc ->> 'total')::bigint;
  if not can_issue(v_total) then raise exception 'TOTAL_NOT_ABOVE_ZERO' using errcode = 'P0001'; end if;

  v_year := extract(year from (p_now at time zone 'Africa/Lagos'))::int;
  v_issue := (p_now at time zone 'Africa/Lagos')::date;
  v_due := case when d.doc_type = 'invoice' then v_issue + d.payment_terms_days else null end;
  v_number := next_document_number(d.doc_type, v_year);

  select p.full_name into v_creator from profiles p where p.user_id = d.created_by;
  select p.full_name into v_issuer from profiles p where p.user_id = auth.uid();

  select jsonb_agg(jsonb_build_object('sn', t.ord, 'description', l.description, 'qty_milli', l.qty_milli::text,
                                      'unit_kobo', l.unit_kobo::text, 'line_total', t.val) order by t.ord)
    into v_lines
  from jsonb_array_elements_text(v_calc -> 'line_totals') with ordinality as t(val, ord)
  join (select dl.description, dl.qty_milli, dl.unit_kobo, row_number() over (order by dl.position) as rn
        from document_lines dl where dl.document_id = d.id) l on l.rn = t.ord;

  v_snap := jsonb_build_object(
    'version', 1,
    'document', jsonb_build_object('type', d.doc_type, 'number', v_number, 'issue_date', v_issue, 'due_date', v_due,
      'valid_until', d.valid_until, 'payment_terms_days', d.payment_terms_days, 'po_reference', d.po_reference,
      'notes', d.notes, 'source_document_id', d.source_document_id),
    'business', jsonb_build_object('name', s.business_name, 'address', s.address, 'phone', s.phone, 'email', s.email,
      'registration_number', s.registration_number, 'tin', s.tin),
    'bank', jsonb_build_object('bank_name', s.bank_name, 'account_name', s.account_name, 'account_number', s.account_number),
    'customer', jsonb_build_object('id', c.id, 'name', c.name, 'billing_address', c.billing_address,
      'contact_person', c.contact_person, 'phone', c.phone, 'email', c.email),
    'creator_name', v_creator,
    'approved_by_name', v_issuer,
    'vat', jsonb_build_object('enabled', d.vat_enabled, 'rate_bp', case when d.vat_enabled then s.vat_rate_bp else null end,
      'amount', v_calc ->> 'vat'),
    'lines', v_lines,
    'totals', jsonb_build_object('subtotal', v_calc ->> 'subtotal', 'discount', v_calc ->> 'discount',
      'base', v_calc ->> 'base', 'vat', v_calc ->> 'vat', 'total', v_calc ->> 'total'),
    'calc_version', 1,
    'authorisation', authorisation_for('ISSUED', v_issue));

  -- Chain: hash of the previous snapshot hash plus this snapshot. One writer at a time keeps the chain linear.
  perform pg_advisory_xact_lock(7002);
  select x.snapshot_hash into v_prev from documents x where x.chain_seq is not null order by x.chain_seq desc limit 1;
  v_prev := coalesce(v_prev, repeat('0', 64));
  v_seq := nextval('document_chain_seq');
  v_hash := encode(sha256(convert_to(v_prev || '|' || v_snap::text, 'UTF8')), 'hex');

  update documents set
    status = 'issued', number = v_number, number_year = v_year, issue_date = v_issue, due_date = v_due,
    issued_at = p_now, issued_by = auth.uid(), snapshot = v_snap, snapshot_hash = v_hash, prev_hash = v_prev, chain_seq = v_seq,
    subtotal_kobo = (v_calc ->> 'subtotal')::bigint, discount_kobo = (v_calc ->> 'discount')::bigint,
    base_kobo = (v_calc ->> 'base')::bigint, vat_kobo = (v_calc ->> 'vat')::bigint, total_kobo = v_total,
    calc_version = 1, updated_at = now()
  where id = d.id;

  perform write_audit('ISSUE_DOCUMENT', d.id::text, null,
    jsonb_build_object('number', v_number, 'doc_type', d.doc_type, 'total_kobo', v_total::text, 'snapshot_hash', v_hash));
  insert into render_jobs (document_id, reason) values (d.id, 'issue');
  return v_number;
end $$;

-- confirm_core (from 0006): the snapshot gains the key 'authorisation'.
create or replace function confirm_core(p_payment_id uuid, p_allocations jsonb, p_note text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  pay payments%rowtype; s business_settings%rowtype; c customers%rowtype; inv documents%rowtype; r record; e jsonb;
  n int; i int; v_cash numeric; v_wht numeric; v_sum numeric := 0; v_bal bigint; v_earlier bigint; v_after bigint;
  v_applied jsonb := '[]'::jsonb; v_all_paid boolean := true; v_wht_total bigint := 0; v_stamp text;
  v_year int; v_issue date; v_number text; v_snap jsonb; v_prev text; v_hash text; v_seq bigint; v_name text; v_receipt uuid;
  v_alloc_id uuid;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED' using errcode = '42501'; end if;
  select * into pay from payments where id = p_payment_id for update;
  if not found then raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0001'; end if;

  -- Capability, cap on the payment amount, fresh MFA, and never a payment one recorded oneself (non-Owner).
  perform require_capability('payments.confirm', pay.amount_kobo, pay.recorded_by);

  if pay.status = 'confirmed' then                         -- retry of a confirmed payment: the original result
    select id into v_receipt from documents where payment_id = pay.id;
    return jsonb_build_object('payment_id', pay.id, 'receipt_id', v_receipt,
      'receipt_number', (select number from documents where id = v_receipt), 'already_confirmed', true);
  end if;
  if pay.status <> 'pending_verification' then raise exception 'PAYMENT_NOT_CONFIRMABLE' using errcode = 'P0001'; end if;
  if btrim(coalesce(p_note, '')) = '' then raise exception 'VERIFICATION_NOTE_REQUIRED' using errcode = 'P0001'; end if;

  -- Pass 1: shape and exact sum.
  if p_allocations is null or jsonb_typeof(p_allocations) <> 'array' then raise exception 'ALLOCATION_REQUIRED' using errcode = 'P0001'; end if;
  n := jsonb_array_length(p_allocations);
  if n < 1 or n > money_max_lines() then raise exception 'ALLOCATION_REQUIRED' using errcode = 'P0001'; end if;
  for i in 0 .. n - 1 loop
    e := p_allocations -> i;
    if jsonb_typeof(e) <> 'object' or coalesce(e ->> 'invoice_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'ALLOCATION_INVALID' using errcode = 'P0001';
    end if;
    v_cash := money_parse(e ->> 'cash_kobo');
    v_wht := money_parse(coalesce(e ->> 'wht_kobo', '0'));
    if v_cash is null or v_wht is null or v_cash > money_max_doc_kobo() or v_wht > money_max_doc_kobo() or v_cash + v_wht = 0 then
      raise exception 'ALLOCATION_INVALID' using errcode = 'P0001';
    end if;
    v_sum := v_sum + v_cash;
  end loop;
  if (select count(distinct lower(x ->> 'invoice_id')) from jsonb_array_elements(p_allocations) x) <> n then
    raise exception 'ALLOCATION_DUPLICATE' using errcode = 'P0001';
  end if;
  if v_sum <> pay.amount_kobo then raise exception 'ALLOCATION_SUM_MISMATCH' using errcode = 'P0001'; end if;

  select * into s from business_settings;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  select * into c from customers where id = pay.customer_id;

  -- Pass 2: lock invoices in id order (no deadlocks between two confirmations), then check each one.
  for r in
    select (x ->> 'invoice_id')::uuid as inv_id, money_parse(x ->> 'cash_kobo')::bigint as cash, money_parse(coalesce(x ->> 'wht_kobo', '0'))::bigint as wht
    from jsonb_array_elements(p_allocations) x order by 1
  loop
    select * into inv from documents where id = r.inv_id for update;
    if not found then raise exception 'INVOICE_NOT_FOUND' using errcode = 'P0001'; end if;
    if inv.doc_type <> 'invoice' or inv.snapshot is null then raise exception 'INVOICE_NOT_PAYABLE' using errcode = 'P0001'; end if;
    if inv.status = 'void' then raise exception 'INVOICE_VOID' using errcode = 'P0001'; end if;
    if inv.status <> 'issued' then raise exception 'INVOICE_NOT_PAYABLE' using errcode = 'P0001'; end if;
    if inv.customer_id <> pay.customer_id then raise exception 'ALLOCATION_CUSTOMER_MISMATCH' using errcode = 'P0001'; end if;
    perform require_capability('payments.confirm', pay.amount_kobo, inv.created_by);   -- four-eyes on each invoice
    v_bal := invoice_balance(inv.id);
    if r.cash + r.wht > v_bal then raise exception 'ALLOCATION_EXCEEDS_BALANCE' using errcode = 'P0001'; end if;
    v_earlier := invoice_settled_kobo(inv.id);
    v_after := v_bal - r.cash - r.wht;
    if v_after > 0 then v_all_paid := false; end if;
    v_wht_total := v_wht_total + r.wht;
    insert into payment_allocations (payment_id, invoice_id, cash_kobo, wht_kobo) values (pay.id, inv.id, r.cash, r.wht);
    v_applied := v_applied || jsonb_build_array(jsonb_build_object('invoice_id', inv.id, 'invoice_number', inv.number,
      'invoice_total', inv.total_kobo::text, 'earlier_paid', v_earlier::text, 'cash', r.cash::text, 'wht', r.wht::text,
      'balance_after', v_after::text));
  end loop;

  -- Receipt: the same number sequence and hash chain as every other issued document.
  v_year := extract(year from (p_now at time zone 'Africa/Lagos'))::int;
  v_issue := (p_now at time zone 'Africa/Lagos')::date;
  v_number := next_document_number('receipt', v_year);
  v_stamp := case when v_all_paid or s.receipt_stamp_always_paid then 'PAID' else 'PART PAID' end;
  select p.full_name into v_name from profiles p where p.user_id = auth.uid();
  select jsonb_agg(a.e || jsonb_build_object('sn', a.rn) order by a.rn) into v_applied
  from (select z as e, row_number() over (order by z ->> 'invoice_number') as rn from jsonb_array_elements(v_applied) z) a;

  v_snap := jsonb_build_object(
    'version', 1,
    'document', jsonb_build_object('type', 'receipt', 'number', v_number, 'issue_date', v_issue),
    'business', jsonb_build_object('name', s.business_name, 'address', s.address, 'phone', s.phone, 'email', s.email,
      'registration_number', s.registration_number, 'tin', s.tin),
    'customer', jsonb_build_object('id', c.id, 'name', c.name, 'billing_address', c.billing_address,
      'contact_person', c.contact_person, 'phone', c.phone, 'email', c.email),
    'payment', jsonb_build_object('id', pay.id, 'method', pay.method, 'paid_on', pay.paid_on, 'reference', pay.reference,
      'amount', pay.amount_kobo::text),
    'applied', v_applied,
    'totals', jsonb_build_object('paid_on_this_receipt', pay.amount_kobo::text, 'wht', v_wht_total::text,
      'settled', (pay.amount_kobo + v_wht_total)::text),
    'stamp', v_stamp,
    'confirmed_by_name', v_name,
    'calc_version', 1,
    'authorisation', authorisation_for(v_stamp, v_issue));

  select z.o_prev, z.o_hash, z.o_seq into v_prev, v_hash, v_seq from chain_stamp(v_snap) z;

  insert into documents (doc_type, status, customer_id, created_by, number, number_year, issue_date, issued_at, issued_by,
                         snapshot, snapshot_hash, prev_hash, chain_seq, total_kobo, calc_version, payment_id)
  values ('receipt', 'issued', pay.customer_id, auth.uid(), v_number, v_year, v_issue, p_now, auth.uid(),
          v_snap, v_hash, v_prev, v_seq, pay.amount_kobo, 1, pay.id)
  returning id into v_receipt;
  insert into render_jobs (document_id, reason) values (v_receipt, 'issue');

  update payments set status = 'confirmed', confirmed_by = auth.uid(), confirmed_at = p_now, verification_note = btrim(p_note)
  where id = pay.id;

  perform write_audit('CONFIRM_PAYMENT', pay.id::text, jsonb_build_object('status', 'pending_verification'),
    jsonb_build_object('status', 'confirmed', 'receipt_number', v_number, 'amount_kobo', pay.amount_kobo::text,
      'wht_kobo', v_wht_total::text, 'note', btrim(p_note), 'allocations', v_applied));
  return jsonb_build_object('payment_id', pay.id, 'receipt_id', v_receipt, 'receipt_number', v_number, 'stamp', v_stamp,
    'applied', v_applied, 'already_confirmed', false);
end $$;

-- issue_credit_core (from 0007): the snapshot gains the key 'authorisation'.
create or replace function issue_credit_core(p_key text, p_invoice_id uuid, p_lines jsonb, p_reason text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  inv documents%rowtype; s business_settings%rowtype; ex credit_note_requests%rowtype;
  v_key text; v_reason text; v_vat_on boolean; v_rate bigint; v_calc jsonb; v_total bigint; v_vat bigint; v_base bigint;
  v_earlier bigint; v_settled bigint; v_adjusted bigint; v_balance bigint; v_remaining bigint;
  v_lines jsonb := '[]'::jsonb; l jsonb; i int; n int; v_desc text; v_lt text;
  v_year int; v_issue date; v_number text; v_snap jsonb; v_prev text; v_hash text; v_seq bigint; v_name text; v_id uuid;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED' using errcode = '42501'; end if;
  if not has_capability('creditnotes.issue') then raise exception 'CAPABILITY_DENIED creditnotes.issue' using errcode = '42501'; end if;
  v_key := btrim(coalesce(p_key, ''));
  if v_key = '' or length(v_key) > 100 then raise exception 'IDEMPOTENCY_KEY_REQUIRED' using errcode = 'P0001'; end if;
  v_reason := btrim(coalesce(p_reason, ''));

  select * into inv from documents where id = p_invoice_id for update;
  if not found or inv.doc_type <> 'invoice' or inv.snapshot is null then raise exception 'INVOICE_NOT_FOUND' using errcode = 'P0001'; end if;

  select * into ex from credit_note_requests where created_by = auth.uid() and idempotency_key = v_key;
  if found then                                              -- a retry: the original result, nothing new written
    if ex.invoice_id = inv.id and ex.reason = v_reason then
      return jsonb_build_object('credit_note_id', ex.document_id, 'number', (select number from documents where id = ex.document_id),
        'already_issued', true);
    end if;
    raise exception 'IDEMPOTENCY_KEY_REUSED' using errcode = 'P0001';
  end if;

  if v_reason = '' then raise exception 'REASON_REQUIRED' using errcode = 'P0001'; end if;
  if inv.status = 'void' then raise exception 'INVOICE_VOID' using errcode = 'P0001'; end if;
  if inv.status <> 'issued' then raise exception 'INVOICE_NOT_PAYABLE' using errcode = 'P0001'; end if;
  select * into s from business_settings;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;

  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then raise exception 'LINES_INVALID' using errcode = 'P0001'; end if;
  n := jsonb_array_length(p_lines);
  for i in 0 .. n - 1 loop
    l := p_lines -> i;
    if jsonb_typeof(l) <> 'object' then raise exception 'LINES_INVALID' using errcode = 'P0001'; end if;
    if btrim(coalesce(l ->> 'description', '')) = '' then raise exception 'DESCRIPTION_REQUIRED' using errcode = 'P0001'; end if;
  end loop;

  -- VAT comes from the INVOICE snapshot: its on/off state and its rate at the time it was issued.
  v_vat_on := coalesce((inv.snapshot -> 'vat' ->> 'enabled')::boolean, false);
  v_rate := case when v_vat_on then (inv.snapshot -> 'vat' ->> 'rate_bp')::bigint else 0 end;
  v_calc := compute_totals(p_lines, 'none', null, v_vat_on, v_rate);
  v_base := (v_calc ->> 'base')::bigint; v_vat := (v_calc ->> 'vat')::bigint; v_total := (v_calc ->> 'total')::bigint;
  if not can_issue(v_total) then raise exception 'TOTAL_NOT_ABOVE_ZERO' using errcode = 'P0001'; end if;

  -- Cap, never against one's own invoice (non-Owner), fresh MFA.
  perform require_capability('creditnotes.issue', v_total, inv.created_by);

  v_earlier := invoice_credited_kobo(inv.id); v_settled := invoice_settled_kobo(inv.id); v_adjusted := invoice_adjusted_kobo(inv.id);
  v_remaining := inv.total_kobo - v_earlier;
  if v_total > v_remaining then raise exception 'CREDIT_EXCEEDS_INVOICE' using errcode = 'P0001'; end if;
  v_balance := inv.total_kobo - v_earlier - v_settled - v_adjusted;
  if v_total > v_balance then raise exception 'CREDIT_BELOW_PAYMENTS' using errcode = 'P0001'; end if;

  for i in 0 .. n - 1 loop
    l := p_lines -> i;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('sn', i + 1, 'description', btrim(l ->> 'description'),
      'qty_milli', l ->> 'qty_milli', 'unit_kobo', l ->> 'unit_kobo', 'line_total', v_calc -> 'line_totals' ->> i));
  end loop;

  v_year := extract(year from (p_now at time zone 'Africa/Lagos'))::int;
  v_issue := (p_now at time zone 'Africa/Lagos')::date;
  v_number := next_document_number('credit_note', v_year);
  select p.full_name into v_name from profiles p where p.user_id = auth.uid();

  v_snap := jsonb_build_object(
    'version', 1,
    'document', jsonb_build_object('type', 'credit_note', 'number', v_number, 'issue_date', v_issue,
      'invoice_id', inv.id, 'invoice_number', inv.number, 'reason', v_reason),
    'business', jsonb_build_object('name', s.business_name, 'address', s.address, 'phone', s.phone, 'email', s.email,
      'registration_number', s.registration_number, 'tin', s.tin),
    'customer', inv.snapshot -> 'customer',
    'creator_name', v_name,
    'vat', jsonb_build_object('enabled', v_vat_on, 'rate_bp', case when v_vat_on then v_rate else null end, 'amount', v_vat::text),
    'lines', v_lines,
    'totals', jsonb_build_object('subtotal', v_calc ->> 'subtotal', 'vat', v_vat::text, 'total', v_total::text),
    'effect_on_invoice', jsonb_build_object('invoice_total', inv.total_kobo::text, 'earlier_credits', v_earlier::text,
      'this_credit', v_total::text, 'net_invoice', (inv.total_kobo - v_earlier - v_total)::text,
      'paid_to_date', (v_settled + v_adjusted)::text, 'balance_due', (v_balance - v_total)::text),
    'calc_version', 1,
    'authorisation', authorisation_for('ISSUED', v_issue));

  select z.o_prev, z.o_hash, z.o_seq into v_prev, v_hash, v_seq from chain_stamp(v_snap) z;

  insert into documents (doc_type, status, customer_id, created_by, vat_enabled, number, number_year, issue_date, issued_at, issued_by,
                         snapshot, snapshot_hash, prev_hash, chain_seq, subtotal_kobo, discount_kobo, base_kobo, vat_kobo, total_kobo,
                         calc_version, source_document_id, notes)
  values ('credit_note', 'issued', inv.customer_id, auth.uid(), v_vat_on, v_number, v_year, v_issue, p_now, auth.uid(),
          v_snap, v_hash, v_prev, v_seq, (v_calc ->> 'subtotal')::bigint, 0, v_base, v_vat, v_total, 1, inv.id, v_reason)
  returning id into v_id;
  insert into credit_note_requests (created_by, idempotency_key, invoice_id, reason, document_id)
  values (auth.uid(), v_key, inv.id, v_reason, v_id);
  insert into render_jobs (document_id, reason) values (v_id, 'issue');
  perform write_audit('ISSUE_CREDIT_NOTE', v_id::text, null,
    jsonb_build_object('number', v_number, 'invoice_number', inv.number, 'total_kobo', v_total::text, 'vat_kobo', v_vat::text,
      'reason', v_reason, 'snapshot_hash', v_hash));
  return jsonb_build_object('credit_note_id', v_id, 'number', v_number, 'total', v_total::text, 'vat', v_vat::text,
    'net_invoice', (inv.total_kobo - v_earlier - v_total)::text, 'balance_after', (v_balance - v_total)::text, 'already_issued', false);
end $$;

-- issue_waybill_core (from 0008): the snapshot gains the key 'authorisation'.
create or replace function issue_waybill_core(p_id uuid, p_now timestamptz) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d documents%rowtype; w waybills%rowtype; s business_settings%rowtype; c customers%rowtype; src documents%rowtype;
  v_year int; v_issue date; v_number text; v_lines jsonb; v_by_unit jsonb; v_count int; v_over int[]; v_snap jsonb;
  v_prev text; v_hash text; v_seq bigint; v_creator text; v_issuer text;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED' using errcode = '42501'; end if;
  select * into d from documents where id = p_id and doc_type = 'waybill' for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.snapshot is not null then
    if d.status in ('issued', 'delivered') then return d.number; end if;      -- already issued: the same number, nothing new written
    raise exception 'STATUS_NOT_ISSUABLE' using errcode = 'P0001';
  end if;
  if d.status not in ('draft', 'pending_approval') then raise exception 'STATUS_NOT_ISSUABLE' using errcode = 'P0001'; end if;

  v_issue := (p_now at time zone 'Africa/Lagos')::date;
  v_year := extract(year from (p_now at time zone 'Africa/Lagos'))::int;
  perform waybill_assert_ready(d.id, v_issue, 'DELIVERY_DATE_BEFORE_ISSUE');
  select * into w from waybills where document_id = d.id;
  select * into s from business_settings;
  select * into c from customers where id = d.customer_id;

  -- Dispatch cap (D24): over the ordered quantity only with a typed reason, which is audited.
  v_over := waybill_over_positions(d.id);
  if cardinality(v_over) > 0 and btrim(coalesce(w.over_dispatch_reason, '')) = '' then
    raise exception 'DISPATCH_EXCEEDS_SOURCE' using errcode = 'P0001';
  end if;
  if d.source_document_id is not null then select * into src from documents where id = d.source_document_id; end if;

  select jsonb_agg(jsonb_build_object('sn', l.position, 'description', l.description, 'qty_milli', l.qty_milli::text,
                                      'unit', l.unit, 'remarks', l.remarks) order by l.position), count(*)
    into v_lines, v_count from waybill_lines l where l.document_id = d.id;
  -- Totals by unit, in thousandths, never one grand total across mixed units.
  select jsonb_agg(jsonb_build_object('unit', u.unit, 'qty_milli', u.q::text) order by u.first_pos) into v_by_unit
  from (select min(l.unit) as unit, sum(l.qty_milli) as q, min(l.position) as first_pos
        from waybill_lines l where l.document_id = d.id group by l.unit) u;

  v_number := next_document_number('waybill', v_year);
  select p.full_name into v_creator from profiles p where p.user_id = d.created_by;
  select p.full_name into v_issuer from profiles p where p.user_id = auth.uid();

  v_snap := jsonb_build_object(
    'version', 1,
    'document', jsonb_build_object('type', 'waybill', 'number', v_number, 'issue_date', v_issue, 'notes', d.notes,
      'source_type', src.doc_type, 'source_number', src.number, 'source_id', d.source_document_id),
    'business', jsonb_build_object('name', s.business_name, 'address', s.address, 'phone', s.phone, 'email', s.email,
      'registration_number', s.registration_number),
    'deliver_to', jsonb_build_object('customer_id', c.id, 'name', w.deliver_to_name, 'phone', w.deliver_to_phone, 'address', w.delivery_address),
    'delivery', jsonb_build_object('date', w.delivery_date, 'driver_name', w.driver_name, 'vehicle_number', w.vehicle_number,
      'receiver_name', w.receiver_name, 'receiver_phone', w.receiver_phone),
    'lines', v_lines,
    'totals', jsonb_build_object('line_count', v_count, 'quantities', v_by_unit),
    'dispatch', case when cardinality(v_over) > 0
                     then jsonb_build_object('exceeds_source', true, 'positions', to_jsonb(v_over), 'reason', btrim(w.over_dispatch_reason))
                     else jsonb_build_object('exceeds_source', false) end,
    'creator_name', v_creator,
    'issued_by_name', v_issuer,
    'calc_version', 1,
    'authorisation', authorisation_for('ISSUED', v_issue));

  select z.o_prev, z.o_hash, z.o_seq into v_prev, v_hash, v_seq from chain_stamp(v_snap) z;
  update documents set status = 'issued', number = v_number, number_year = v_year, issue_date = v_issue, issued_at = p_now,
    issued_by = auth.uid(), snapshot = v_snap, snapshot_hash = v_hash, prev_hash = v_prev, chain_seq = v_seq,
    calc_version = 1, updated_at = now()
  where id = d.id;
  insert into render_jobs (document_id, reason) values (d.id, 'issue');
  perform write_audit('ISSUE_WAYBILL', d.id::text, null,
    jsonb_build_object('number', v_number, 'line_count', v_count, 'snapshot_hash', v_hash,
      'exceeds_source', cardinality(v_over) > 0, 'over_dispatch_reason', case when cardinality(v_over) > 0 then btrim(w.over_dispatch_reason) end));
  return v_number;
end $$;

-- 4. The public share page (from 0011): the snapshot it returns no longer carries the authorisation object.
create or replace function resolve_share_link_core(p_token text, p_client_key text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare l share_links%rowtype; d documents%rowtype; pdf document_pdfs%rowtype; live boolean;
begin
  if not share_client_ok(p_client_key) then raise exception 'CLIENT_KEY_REQUIRED' using errcode = 'P0001'; end if;
  if share_throttled(p_client_key, p_now) then return jsonb_build_object('available', false, 'rate_limited', true); end if;
  l := share_lookup(p_token, p_now);
  if l.id is null then
    perform share_note_failure(p_client_key, share_token_hash(coalesce(p_token, '')), p_now);
    return jsonb_build_object('available', false);
  end if;
  select * into d from documents where id = l.document_id;
  select * into pdf from document_pdfs where document_id = d.id;
  live := d.status not in ('void', 'cancelled');
  return jsonb_build_object('available', true, 'document_type', d.doc_type, 'status', d.status, 'number', d.number,
    'snapshot', d.snapshot - 'creator_name' - 'issued_by_name' - 'authorisation',
    'pdf', case when live and pdf.document_id is not null then jsonb_build_object('storage_path', pdf.storage_path, 'ttl_seconds', 600) end,
    'expires_at', l.expires_at);
end $$;
