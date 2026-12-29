-- 0034: get_document_detail(p_id), the one read behind the staff app's Document detail screen (playbook 8: "Status, history, actions"; the timeline).
-- It reads one quotation, invoice, receipt or credit note and returns: the header, the lines, the totals, the payment position (invoices), the payments
-- that settled it, and a timeline built only from facts the database already records (created, submitted, issued, share link created or revoked,
-- first customer view, payment confirmed or reversed, voided). It writes nothing and makes no state change.
-- Rules: the caller must be an active person; a document they may not read is reported as DOCUMENT_NOT_FOUND, exactly like one that does not exist, so
-- an id can never be used to probe for documents. Waybills are not served here (they carry no money and have their own list). Money is returned as text
-- (whole kobo), never as a number. Issued documents take their lines from the frozen snapshot and their totals from the stored columns; drafts are
-- computed live. Share-link events (created, revoked, viewed) are shown only to the Owner and to people who hold documents.share, and a person who is
-- not the Owner sees only the links they made, the same rule as list_share_links. Bank references, evidence paths and verification notes are never returned.
-- Run after 0033. Reading is allowed in every access mode, like list_documents.

create function get_document_detail(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  d documents%rowtype; c customers%rowtype; s business_settings%rowtype;
  v_today date := (now() at time zone 'Africa/Lagos')::date;
  v_calc jsonb; v_lines jsonb := '[]'::jsonb; v_totals jsonb; v_vat jsonb;
  v_balance bigint; v_settled bigint; v_state text; v_overdue boolean := false; v_position jsonb := null;
  v_payments jsonb := '[]'::jsonb; v_applied jsonb := '[]'::jsonb; v_timeline jsonb := '[]'::jsonb;
  v_links_visible boolean; v_has_settings boolean := false; v_creator text; v_issuer text; v_voider text; v_source_number text;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if not exists (select 1 from profiles where user_id = auth.uid() and active) then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if p_id is null then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into d from documents where id = p_id and doc_type in ('quotation', 'invoice', 'receipt', 'credit_note');
  if not found or not can_read_document(d.id) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into c from customers where id = d.customer_id;
  select p.full_name into v_creator from profiles p where p.user_id = d.created_by;
  select p.full_name into v_issuer from profiles p where p.user_id = d.issued_by;
  select p.full_name into v_voider from profiles p where p.user_id = d.voided_by;
  select x.number into v_source_number from documents x where x.id = d.source_document_id;

  -- Lines and totals -------------------------------------------------------------------------------------------------------------------------------
  if d.snapshot is not null then
    v_lines := case when jsonb_typeof(d.snapshot -> 'lines') = 'array' then d.snapshot -> 'lines' else '[]'::jsonb end;
    v_totals := jsonb_build_object('subtotal', d.subtotal_kobo::text, 'discount', d.discount_kobo::text, 'base', d.base_kobo::text,
                                   'vat', d.vat_kobo::text, 'total', d.total_kobo::text);
    v_vat := jsonb_build_object('enabled', coalesce((d.snapshot -> 'vat' ->> 'enabled')::boolean, false), 'rate_bp', d.snapshot -> 'vat' -> 'rate_bp');
  else
    select * into s from business_settings;
    v_has_settings := found;
    begin
      v_calc := doc_compute(d.id);
      select coalesce(jsonb_agg(jsonb_build_object('sn', t.ord, 'description', l.description, 'qty_milli', l.qty_milli::text,
                                                   'unit_kobo', l.unit_kobo::text, 'line_total', t.val) order by t.ord), '[]'::jsonb)
        into v_lines
      from jsonb_array_elements_text(v_calc -> 'line_totals') with ordinality as t(val, ord)
      join (select dl.description, dl.qty_milli, dl.unit_kobo, row_number() over (order by dl.position) as rn
            from document_lines dl where dl.document_id = d.id) l on l.rn = t.ord;
      v_totals := jsonb_build_object('subtotal', v_calc ->> 'subtotal', 'discount', v_calc ->> 'discount', 'base', v_calc ->> 'base',
                                     'vat', v_calc ->> 'vat', 'total', v_calc ->> 'total');
    exception when others then
      v_lines := '[]'::jsonb;          -- a draft that cannot be priced yet (for example no lines): show it without numbers
      v_totals := null;
    end;
    v_vat := jsonb_build_object('enabled', d.vat_enabled, 'rate_bp', case when d.vat_enabled and v_has_settings then s.vat_rate_bp else null end);
  end if;

  -- Payment position (issued or void invoices only) ---------------------------------------------------------------------------------------------
  if d.doc_type = 'invoice' and d.snapshot is not null then
    v_balance := invoice_balance(d.id);
    v_settled := invoice_settled_kobo(d.id);
    v_state := case when d.status = 'void' then 'void' when v_balance = 0 then 'paid' when v_settled > 0 then 'partially_paid' else 'unpaid' end;
    v_overdue := d.status = 'issued' and v_balance > 0 and d.due_date is not null and v_today > d.due_date;
    v_position := jsonb_build_object('settled', v_settled::text, 'balance', v_balance::text, 'state', v_state, 'overdue', v_overdue);
    v_payments := coalesce((
      select jsonb_agg(jsonb_build_object('payment_id', p.id, 'method', p.method, 'paid_on', p.paid_on, 'status', p.status,
               'cash', a.cash_kobo::text, 'wht', a.wht_kobo::text, 'confirmed_at', p.confirmed_at) order by coalesce(p.confirmed_at, p.recorded_at), p.id)
      from payment_allocations a join payments p on p.id = a.payment_id where a.invoice_id = d.id), '[]'::jsonb);
  end if;

  -- A receipt names the invoices it paid ---------------------------------------------------------------------------------------------------------
  if d.doc_type = 'receipt' and d.payment_id is not null then
    v_applied := coalesce((
      select jsonb_agg(jsonb_build_object('invoice_id', i.id, 'invoice_number', i.number, 'cash', a.cash_kobo::text, 'wht', a.wht_kobo::text)
                       order by i.number, i.id)
      from payment_allocations a join documents i on i.id = a.invoice_id where a.payment_id = d.payment_id), '[]'::jsonb);
  end if;

  -- Timeline: only facts the database holds ----------------------------------------------------------------------------------------------------
  v_links_visible := is_owner() or has_capability('documents.share');
  with ev as (
    select d.created_at as at, 1 as rank, 'created'::text as kind, v_creator as by_name, null::text as detail, null::bigint as n, null::text as cash, null::text as wht
    union all
    select d.submitted_at, 2, 'submitted', v_creator, null, null, null, null where d.submitted_at is not null
    union all
    select d.issued_at, 3, 'issued', v_issuer, null, null, null, null where d.issued_at is not null
    union all
    select l.created_at, 4, 'share_link_created', (select p.full_name from profiles p where p.user_id = l.created_by), null, null, null, null
      from share_links l where l.document_id = d.id and v_links_visible and (is_owner() or l.created_by = auth.uid())
    union all
    select l.revoked_at, 5, 'share_link_revoked', (select p.full_name from profiles p where p.user_id = l.revoked_by), null, null, null, null
      from share_links l where l.document_id = d.id and l.revoked_at is not null and v_links_visible and (is_owner() or l.created_by = auth.uid())
    union all
    select min(v.viewed_at), 6, 'customer_viewed', null, null, count(*), null, null
      from share_views v join share_links l on l.id = v.link_id
      where l.document_id = d.id and v_links_visible and (is_owner() or l.created_by = auth.uid()) having count(*) > 0
    union all
    select p.confirmed_at, 7, 'payment_confirmed', (select q.full_name from profiles q where q.user_id = p.confirmed_by),
           null, null, a.cash_kobo::text, a.wht_kobo::text
      from payment_allocations a join payments p on p.id = a.payment_id where a.invoice_id = d.id and p.confirmed_at is not null
    union all
    select r.reversed_at, 8, 'payment_reversed', (select q.full_name from profiles q where q.user_id = r.reversed_by), r.reason, null, null, null
      from payment_allocations a join payment_reversals r on r.payment_id = a.payment_id where a.invoice_id = d.id
    union all
    select d.voided_at, 9, 'voided', v_voider, d.void_reason, null, null, null where d.voided_at is not null
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind', e.kind, 'at', e.at, 'by_name', e.by_name, 'detail', e.detail, 'count', e.n, 'cash', e.cash, 'wht', e.wht)
                            order by e.at, e.rank), '[]'::jsonb)
    into v_timeline from ev e where e.at is not null;

  return jsonb_build_object(
    'id', d.id, 'doc_type', d.doc_type, 'number', d.number, 'status', d.status,
    'customer', jsonb_build_object('id', c.id, 'name', c.name),
    'issue_date', d.issue_date, 'due_date', d.due_date, 'valid_until', d.valid_until,
    'payment_terms_days', d.payment_terms_days, 'po_reference', d.po_reference, 'notes', d.notes,
    'source_document_id', d.source_document_id, 'source_number', v_source_number,
    'created_by_name', v_creator, 'issued_by_name', v_issuer,
    'void_reason', d.void_reason, 'voided_at', d.voided_at,
    'created_at', d.created_at, 'updated_at', d.updated_at,
    'vat', v_vat, 'lines', v_lines, 'totals', v_totals,
    'position', v_position, 'payments', v_payments, 'applied', v_applied,
    'timeline', v_timeline);
end $$;

revoke all on function get_document_detail(uuid) from public, anon;
grant execute on function get_document_detail(uuid) to authenticated;
