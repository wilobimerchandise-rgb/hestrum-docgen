-- 0019_reports.sql: the Owner dashboard numbers, receivables ageing with top customers, and collections.
-- Playbook: capability reports.view = "Dashboard and receivables ageing, read only"; screens "Owner dashboard" (owed, overdue,
-- awaiting approval) and "Reports" (receivables ageing, collections, top customers).
-- Who may call: the Owner and any role holding reports.view. Read-only: it also works when the subscription has lapsed.
-- Money leaves as strings of whole kobo. Dates are Africa/Lagos.
--
-- Choices made here, not in the playbook (listed in the batch notes):
--   * An invoice is "open" when it is issued (not void) and its derived balance is above zero. The balance already
--     includes payments, WHT, credit notes and short-pay adjustments (0006, 0007), so reports and invoice screens agree.
--   * Ageing buckets by days past the due date: not_due (due today, later, or no due date), 1_30, 31_60, 61_90, over_90.
--   * "Awaiting approval" counts quotations and invoices in pending_approval. Waybills have their own queue.
--   * Collections are confirmed payments by the date the customer paid (paid_on). Reversed and pending payments are not counted.
--   * Top customers are ranked by what they still owe.
-- Ageing is always "as of today": balances are derived from the live ledger, so an honest past-date report would need
-- a time-travel the data model does not offer. No as-of parameter is offered.

-- 1. Internal: the open invoices as of a given day. Revoked from every caller; the public functions below use it. -------------
create function open_invoices(p_today date)
returns table (id uuid, number text, customer_id uuid, customer_name text, due_date date, balance_kobo bigint, days_over int)
language sql stable security definer set search_path = public, pg_temp as $$
  select x.id, x.number, x.customer_id, x.customer_name, x.due_date, x.bal,
         case when x.due_date is null or x.due_date >= p_today then 0 else (p_today - x.due_date) end
  from (select d.id, d.number, d.customer_id, c.name as customer_name, d.due_date, invoice_balance(d.id) as bal
        from documents d join customers c on c.id = d.customer_id
        where d.doc_type = 'invoice' and d.status = 'issued' and d.snapshot is not null) x
  where x.bal > 0
$$;
revoke all on function open_invoices(date) from public, anon, authenticated;

-- 2. Internal: ageing as of a given day (so tests can pin the day). -----------------------------------------------------------
create function receivables_ageing_core(p_today date, p_top int) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_buckets jsonb; v_top jsonb; v_total bigint; v_over bigint; v_n bigint;
begin
  select coalesce(sum(balance_kobo), 0), coalesce(sum(balance_kobo) filter (where days_over > 0), 0), count(*)
    into v_total, v_over, v_n from open_invoices(p_today);
  select jsonb_agg(jsonb_build_object('bucket', b.k, 'invoices', b.n, 'balance', b.s::text) order by b.ord)
    into v_buckets
  from (select v.k, v.ord, count(o.id) as n, coalesce(sum(o.balance_kobo), 0)::bigint as s
        from (values ('not_due', 1, 0, 0), ('1_30', 2, 1, 30), ('31_60', 3, 31, 60), ('61_90', 4, 61, 90), ('over_90', 5, 91, 2147483647)) as v(k, ord, lo, hi)
        left join open_invoices(p_today) o on o.days_over between v.lo and v.hi
        group by v.k, v.ord) b;
  select coalesce(jsonb_agg(jsonb_build_object('customer_id', t.customer_id, 'name', t.customer_name, 'invoices', t.n,
           'outstanding', t.s::text, 'overdue', t.ov::text) order by t.s desc, t.customer_name, t.customer_id), '[]'::jsonb)
    into v_top
  from (select o.customer_id, o.customer_name, count(*) as n, sum(o.balance_kobo)::bigint as s,
               coalesce(sum(o.balance_kobo) filter (where o.days_over > 0), 0)::bigint as ov
        from open_invoices(p_today) o group by o.customer_id, o.customer_name
        order by sum(o.balance_kobo) desc, o.customer_name, o.customer_id limit p_top) t;
  return jsonb_build_object('as_of', p_today, 'invoices', v_n, 'total_outstanding', v_total::text, 'total_overdue', v_over::text,
                            'buckets', v_buckets, 'top_customers', v_top);
end $$;
revoke all on function receivables_ageing_core(date, int) from public, anon, authenticated;

-- 3. Internal: the dashboard numbers as of a given day. ----------------------------------------------------------------------
create function dashboard_core(p_today date) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'as_of', p_today,
    'owed', (select coalesce(sum(balance_kobo), 0)::text from open_invoices(p_today)),
    'owed_invoices', (select count(*) from open_invoices(p_today)),
    'overdue', (select coalesce(sum(balance_kobo), 0)::text from open_invoices(p_today) where days_over > 0),
    'overdue_invoices', (select count(*) from open_invoices(p_today) where days_over > 0),
    'awaiting_approval', (select count(*) from documents where status = 'pending_approval' and doc_type in ('quotation', 'invoice')))
$$;
revoke all on function dashboard_core(date) from public, anon, authenticated;

-- 4. Public functions. ---------------------------------------------------------------------------------------------------------
create function dashboard_summary() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('reports.view');
  return dashboard_core((now() at time zone 'Africa/Lagos')::date);
end $$;

create function receivables_ageing(p_top int default 10) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('reports.view');
  if p_top is null or p_top < 1 or p_top > 50 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  return receivables_ageing_core((now() at time zone 'Africa/Lagos')::date, p_top);
end $$;

create function collections_summary(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_total bigint; v_n bigint; v_months jsonb;
begin
  perform require_capability('reports.view');
  if p_from is null or p_to is null then raise exception 'RANGE_REQUIRED' using errcode = 'P0001'; end if;
  if p_from > p_to then raise exception 'RANGE_INVALID' using errcode = 'P0001'; end if;
  if p_to - p_from > 365 then raise exception 'RANGE_TOO_LARGE' using errcode = 'P0001'; end if;
  select coalesce(sum(amount_kobo), 0)::bigint, count(*) into v_total, v_n
    from payments where status = 'confirmed' and paid_on between p_from and p_to;
  select coalesce(jsonb_agg(jsonb_build_object('month', m.month, 'payments', m.n, 'collected', m.s::text) order by m.month), '[]'::jsonb)
    into v_months
  from (select to_char(paid_on, 'YYYY-MM') as month, count(*) as n, sum(amount_kobo)::bigint as s
        from payments where status = 'confirmed' and paid_on between p_from and p_to group by 1) m;
  return jsonb_build_object('from', p_from, 'to', p_to, 'payments', v_n, 'collected', v_total::text, 'by_month', v_months);
end $$;

revoke all on function dashboard_summary() from public, anon;
revoke all on function receivables_ageing(int) from public, anon;
revoke all on function collections_summary(date, date) from public, anon;
grant execute on function dashboard_summary() to authenticated;
grant execute on function receivables_ageing(int) to authenticated;
grant execute on function collections_summary(date, date) to authenticated;
