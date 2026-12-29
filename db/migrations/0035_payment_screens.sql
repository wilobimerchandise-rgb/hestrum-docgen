-- 0035: the two reads behind the staff app's Record payment and Confirm payment screens (playbook 8: "Confirm money against one or several invoices").
-- Until now the database could record a payment as evidence (record_payment) and confirm it (confirm_payment), but nothing could LIST the payments still
-- waiting to be confirmed, so a payment recorded by one person could not be found by the person who must confirm it. These two functions only read.
--
--   list_pending_payments(p_limit, p_offset)  The payments in status pending_verification, oldest first. The Owner and anyone holding payments.confirm see all
--                                             of them. A person who holds only payments.record_evidence sees the ones they recorded themselves. Anyone else is
--                                             refused. Each row says whether the caller recorded it (mine), because a person who is not the Owner can never
--                                             confirm their own record (four-eyes). The evidence file path and the idempotency key are never returned.
--   list_open_invoices(p_customer_id)         The issued invoices of one customer that still have a balance, oldest due date first, at most 100, with the
--                                             balance worked out by the same invoice_balance() the confirmation uses. Allowed for the same people.
--
-- Money is returned as text (whole kobo). Reading works in every access mode, like the other lists. Writing is unchanged: only confirm_payment settles
-- anything, and it checks everything again.
-- Run after 0034.

create function payment_reader() returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null or not exists (select 1 from profiles where user_id = auth.uid() and active) then
    raise exception 'CAPABILITY_DENIED' using errcode = '42501';
  end if;
  if is_owner() or has_capability('payments.confirm') then return 'all'; end if;
  if has_capability('payments.record_evidence') then return 'own'; end if;
  raise exception 'CAPABILITY_DENIED payments.view' using errcode = '42501';
end $$;

create function list_pending_payments(p_limit int default 20, p_offset int default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_scope text; v_total bigint; v_items jsonb;
begin
  v_scope := payment_reader();
  if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000 then raise exception 'OFFSET_INVALID' using errcode = 'P0001'; end if;
  select count(*) into v_total from payments p where p.status = 'pending_verification' and (v_scope = 'all' or p.recorded_by = auth.uid());
  select coalesce(jsonb_agg(x.j order by x.recorded_at, x.id), '[]'::jsonb) into v_items from (
    select p.id, p.recorded_at, jsonb_build_object(
      'payment_id', p.id, 'customer', jsonb_build_object('id', c.id, 'name', c.name), 'amount', p.amount_kobo::text, 'method', p.method,
      'paid_on', p.paid_on, 'reference', p.reference, 'recorded_by_name', (select f.full_name from profiles f where f.user_id = p.recorded_by),
      'recorded_at', p.recorded_at, 'mine', p.recorded_by = auth.uid()) as j
    from payments p join customers c on c.id = p.customer_id
    where p.status = 'pending_verification' and (v_scope = 'all' or p.recorded_by = auth.uid())
    order by p.recorded_at, p.id limit p_limit offset p_offset) x;
  return jsonb_build_object('total', v_total, 'limit', p_limit, 'offset', p_offset, 'items', v_items);
end $$;

create function list_open_invoices(p_customer_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_today date := (now() at time zone 'Africa/Lagos')::date; v_items jsonb;
begin
  perform payment_reader();
  if p_customer_id is null or not exists (select 1 from customers where id = p_customer_id) then raise exception 'CUSTOMER_NOT_FOUND' using errcode = 'P0001'; end if;
  select coalesce(jsonb_agg(x.j order by x.due_date nulls last, x.issue_date, x.id), '[]'::jsonb) into v_items from (
    select * from (
      select d.id, d.due_date, d.issue_date, invoice_balance(d.id) as bal, jsonb_build_object(
        'invoice_id', d.id, 'number', d.number, 'issue_date', d.issue_date, 'due_date', d.due_date, 'total', d.total_kobo::text,
        'balance', invoice_balance(d.id)::text, 'overdue', d.due_date is not null and v_today > d.due_date) as j
      from documents d
      where d.customer_id = p_customer_id and d.doc_type = 'invoice' and d.status = 'issued' and d.snapshot is not null) y
    where y.bal > 0 order by y.due_date nulls last, y.issue_date, y.id limit 100) x;
  return v_items;
end $$;

revoke all on function payment_reader(), list_pending_payments(int, int), list_open_invoices(uuid) from public, anon;
grant execute on function list_pending_payments(int, int), list_open_invoices(uuid) to authenticated;
