-- 0018_document_list.sql: the document list and search for quotations, invoices, receipts and credit notes.
-- (Waybills have their own list, list_waybills in 0016.) Read-only: it also works when the subscription has lapsed, like every view.
-- Who sees what is exactly the documents read rule (0008): the Owner, the creator, and anyone who may view all drafts.
-- A person never learns that a hidden document exists: it is absent from the items and from the total.
-- Money leaves as strings of whole kobo. Drafts have no total yet, so total is null for them (nothing is computed or guessed).
-- Invoices carry the derived balance and payment state from the same functions the payment screens use (0006), so the list
-- and the invoice screen can never disagree.
-- Search covers number, customer name and PO reference. Wildcards typed by the user are matched literally.
-- Dates are compared in Africa/Lagos: an invoice is overdue the day after its due date.

create function list_documents(
  p_query text default null, p_doc_type text default null, p_status text default null, p_customer uuid default null,
  p_issued_from date default null, p_issued_to date default null, p_payment_state text default null,
  p_overdue_only boolean default false, p_limit int default 20, p_offset int default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_q text := btrim(coalesce(p_query, '')); v_like text; v_wide boolean; v_today date := (now() at time zone 'Africa/Lagos')::date;
  v_total bigint; v_items jsonb;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if not exists (select 1 from profiles where user_id = auth.uid() and active) then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000 then raise exception 'OFFSET_INVALID' using errcode = 'P0001'; end if;
  if length(v_q) > 100 then raise exception 'QUERY_TOO_LONG' using errcode = 'P0001'; end if;
  if p_doc_type is not null and p_doc_type not in ('quotation', 'invoice', 'receipt', 'credit_note') then raise exception 'DOC_TYPE_INVALID' using errcode = 'P0001'; end if;
  if p_status is not null and p_status not in ('draft', 'pending_approval', 'issued', 'accepted', 'declined', 'void') then raise exception 'STATUS_INVALID' using errcode = 'P0001'; end if;
  if p_payment_state is not null and p_payment_state not in ('unpaid', 'partially_paid', 'paid') then raise exception 'PAYMENT_STATE_INVALID' using errcode = 'P0001'; end if;
  if p_issued_from is not null and p_issued_to is not null and p_issued_from > p_issued_to then raise exception 'RANGE_INVALID' using errcode = 'P0001'; end if;
  v_wide := is_owner() or has_capability('draft.view_all');
  v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';

  with base as (
    select d.id, d.doc_type, d.number, d.status, d.customer_id, d.created_by, d.issue_date, d.due_date, d.issued_at, d.updated_at,
           d.total_kobo, d.po_reference, d.source_document_id, c.name as customer_name,
           case when d.doc_type = 'invoice' and d.snapshot is not null then invoice_balance(d.id) end as balance_kobo,
           case when d.doc_type = 'invoice' and d.snapshot is not null then invoice_settled_kobo(d.id) end as settled_kobo
    from documents d
    join customers c on c.id = d.customer_id
    where d.doc_type in ('quotation', 'invoice', 'receipt', 'credit_note')
      and (v_wide or d.created_by = auth.uid())
      and (p_doc_type is null or d.doc_type = p_doc_type)
      and (p_status is null or d.status = p_status)
      and (p_customer is null or d.customer_id = p_customer)
      and (p_issued_from is null or d.issue_date >= p_issued_from)
      and (p_issued_to is null or d.issue_date <= p_issued_to)
      and (v_q = '' or d.number ilike v_like or c.name ilike v_like or d.po_reference ilike v_like)
  ), hits as (
    select b.*,
           case when b.balance_kobo is null then null
                when b.status = 'void' then 'void'
                when b.balance_kobo = 0 then 'paid'
                when b.settled_kobo > 0 then 'partially_paid'
                else 'unpaid' end as payment_state,
           (b.doc_type = 'invoice' and b.status = 'issued' and b.balance_kobo > 0 and b.due_date is not null and v_today > b.due_date) as overdue
    from base b
  ), kept as (
    select * from hits h
    where (p_payment_state is null or h.payment_state = p_payment_state)
      and (not coalesce(p_overdue_only, false) or h.overdue)
  ), page as (
    select * from kept order by coalesce(issued_at, updated_at) desc, id limit p_limit offset p_offset
  )
  select (select count(*) from kept),
         coalesce((select jsonb_agg(jsonb_build_object(
           'id', p.id, 'doc_type', p.doc_type, 'number', p.number, 'status', p.status,
           'customer', jsonb_build_object('id', p.customer_id, 'name', p.customer_name),
           'issue_date', p.issue_date, 'due_date', p.due_date,
           'total', p.total_kobo::text, 'balance', p.balance_kobo::text, 'payment_state', p.payment_state, 'overdue', coalesce(p.overdue, false),
           'po_reference', p.po_reference,
           'source_document_id', p.source_document_id, 'source_number', (select s.number from documents s where s.id = p.source_document_id),
           'created_by_name', (select pr.full_name from profiles pr where pr.user_id = p.created_by),
           'issued_at', p.issued_at, 'updated_at', p.updated_at
         ) order by coalesce(p.issued_at, p.updated_at) desc, p.id) from page p), '[]'::jsonb)
    into v_total, v_items;
  return jsonb_build_object('total', v_total, 'limit', p_limit, 'offset', p_offset, 'items', v_items);
end $$;

revoke all on function list_documents(text, text, text, uuid, date, date, text, boolean, int, int) from public, anon;
grant execute on function list_documents(text, text, text, uuid, date, date, text, boolean, int, int) to authenticated;
