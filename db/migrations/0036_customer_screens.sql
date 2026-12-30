-- 0036: the two reads behind the staff app's Customers screen (playbook 8 screens table: "Customers: find, add, import, see balance").
-- Until now a customer could be created, edited and searched (0005), but nothing could say what a customer still owes. These functions only read.
--
--   list_customers(p_query, p_owing_only, p_limit, p_offset)
--       Every customer with what they owe (the sum of invoice_balance() over their issued invoices, the same figure the confirmation and the
--       ageing report use), how much of it is overdue, and how many invoices are open. By name; with p_owing_only, the biggest debt first.
--       Allowed for the Owner, or a role holding customers.manage AND reports.view (the same rule as paging search_customers). Staff who only hold
--       customers.manage keep search_customers, which returns no money.
--   customer_overview(p_id)
--       One customer in full, plus (only for the Owner or a reports.view holder) the balance and up to 100 open invoices, oldest due first.
--       For anyone else the balance is null, never zero: "not shown" must not look like "owes nothing".
--
--   phone_search_digits(text) and a corrected search_customers: typing 0803... now finds +234803... (see the comment on the helper).
--
-- Money leaves as text (whole kobo). Dates are Africa/Lagos. Reading works in every access mode. Run after 0035.

-- Phone text to the digits that identify the subscriber: spaces and signs dropped, then a leading 234 or 0 removed. Stored phones are +234...
-- but people type 0803... , so a plain digit match never found a number typed the way it is written on a card. (0005's search_customers had that gap.)
create function phone_search_digits(p text) returns text
language sql immutable as $$
  select regexp_replace(regexp_replace(regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g'), '^234', ''), '^0', '')
$$;

-- Same function as 0005, with the phone match above. Same signature, same grants, same limits.
create or replace function search_customers(p_query text default '', p_limit int default 20, p_offset int default 0)
returns table (id uuid, name text, billing_address text, contact_person text, phone text, email text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_wide boolean; v_q text := btrim(coalesce(p_query, '')); v_lim int; v_off int; v_like text; v_digits text;
begin
  perform require_capability('customers.manage');
  v_wide := is_owner() or has_capability('reports.view');
  if v_wide then
    v_lim := least(greatest(coalesce(p_limit, 20), 1), 200);
    v_off := greatest(coalesce(p_offset, 0), 0);
  else
    if length(v_q) < 2 then raise exception 'QUERY_TOO_SHORT' using errcode = 'P0001'; end if;
    v_lim := least(greatest(coalesce(p_limit, 20), 1), 20);
    v_off := 0;
  end if;
  v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_digits := phone_search_digits(v_q);
  return query
    select c.id, c.name, c.billing_address, c.contact_person, c.phone, c.email
    from customers c
    where v_q = '' or c.name ilike v_like
       or (length(v_digits) >= 3 and phone_search_digits(coalesce(c.phone, '')) like '%' || v_digits || '%')
    order by c.name, c.id
    limit v_lim offset v_off;
end $$;

create function customer_reader() returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null or not exists (select 1 from profiles where user_id = auth.uid() and active) then
    raise exception 'CAPABILITY_DENIED' using errcode = '42501';
  end if;
  perform require_capability('customers.manage');
  return is_owner() or has_capability('reports.view');
end $$;

create function list_customers(p_query text default '', p_owing_only boolean default false, p_limit int default 50, p_offset int default 0)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_today date := (now() at time zone 'Africa/Lagos')::date; v_q text := btrim(coalesce(p_query, '')); v_like text; v_digits text;
  v_total bigint; v_items jsonb;
begin
  if not customer_reader() then raise exception 'CAPABILITY_DENIED reports.view' using errcode = '42501'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000 then raise exception 'OFFSET_INVALID' using errcode = 'P0001'; end if;
  if length(v_q) > 100 then raise exception 'QUERY_TOO_LONG' using errcode = 'P0001'; end if;
  v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_digits := phone_search_digits(v_q);
  with rows_ as (
    select c.id, c.name, c.phone, c.email, c.contact_person, count(o.id) as n, coalesce(sum(o.balance_kobo), 0)::bigint as owed,
           coalesce(sum(o.balance_kobo) filter (where o.days_over > 0), 0)::bigint as overdue
    from customers c left join open_invoices(v_today) o on o.customer_id = c.id
    where v_q = '' or c.name ilike v_like
       or (length(v_digits) >= 3 and phone_search_digits(coalesce(c.phone, '')) like '%' || v_digits || '%')
    group by c.id, c.name, c.phone, c.email, c.contact_person
  ), kept as (
    select * from rows_ r where not p_owing_only or r.owed > 0
  ), page as (
    select * from kept order by case when p_owing_only then owed else 0 end desc, name, id limit p_limit offset p_offset
  )
  select (select count(*) from kept),
         coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'phone', g.phone, 'email', g.email,
           'contact_person', g.contact_person, 'open_invoices', g.n, 'owed', g.owed::text, 'overdue', g.overdue::text)
           order by case when p_owing_only then g.owed else 0 end desc, g.name, g.id) from page g), '[]'::jsonb)
    into v_total, v_items;
  return jsonb_build_object('total', v_total, 'limit', p_limit, 'offset', p_offset, 'items', v_items);
end $$;

create function customer_overview(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_today date := (now() at time zone 'Africa/Lagos')::date; v_wide boolean; c customers%rowtype; v_balance jsonb := null; v_items jsonb;
  v_owed bigint; v_over bigint; v_n bigint;
begin
  v_wide := customer_reader();
  select * into c from customers where id = p_id;
  if not found then raise exception 'CUSTOMER_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_wide then
    select coalesce(sum(o.balance_kobo), 0), coalesce(sum(o.balance_kobo) filter (where o.days_over > 0), 0), count(*)
      into v_owed, v_over, v_n from open_invoices(v_today) o where o.customer_id = c.id;
    select coalesce(jsonb_agg(y.j order by y.due_date nulls last, y.number, y.id), '[]'::jsonb) into v_items from (
      select * from (
        select o.id, o.number, o.due_date, jsonb_build_object('invoice_id', o.id, 'number', o.number, 'due_date', o.due_date,
          'balance', o.balance_kobo::text, 'days_over', o.days_over, 'overdue', o.days_over > 0) as j
        from open_invoices(v_today) o where o.customer_id = c.id order by o.due_date nulls last, o.number, o.id limit 100) z) y;
    v_balance := jsonb_build_object('owed', v_owed::text, 'overdue', v_over::text, 'open_invoices', v_n, 'invoices', v_items);
  end if;
  return jsonb_build_object('customer', jsonb_build_object('id', c.id, 'name', c.name, 'billing_address', c.billing_address,
    'contact_person', c.contact_person, 'phone', c.phone, 'email', c.email, 'notes', c.notes), 'balance', v_balance);
end $$;

revoke all on function customer_reader() from public, anon, authenticated;
revoke all on function phone_search_digits(text) from public, anon, authenticated;
revoke all on function list_customers(text, boolean, int, int), customer_overview(uuid) from public, anon;
grant execute on function list_customers(text, boolean, int, int), customer_overview(uuid) to authenticated;
