-- 0016_waybill_list.sql
-- Playbook 7.9: the waybill list and search. Read-only (it also works when the subscription has lapsed, like every view).
-- Who sees what is exactly the documents read rule: the Owner, the creator, anyone who may view all drafts, and dispatchers and delivery
-- clerks (waybill.issue or waybill.deliver) for every waybill that is not a draft. A person never learns that a hidden waybill exists:
-- it is absent from the items and from the total.
-- Phone numbers are stored as +234..., so a leading 0 or 234 in the query is dropped before matching.
-- Phone search applies only when the whole query looks like a phone number (digits, spaces, + ( ) . -), so 'ABC123' is not read as 123.

create function list_waybills(
  p_query text default null, p_status text default null, p_delivery_from date default null, p_delivery_to date default null,
  p_source uuid default null, p_overdue_only boolean default false, p_limit int default 20, p_offset int default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_q text := btrim(coalesce(p_query, '')); v_like text; v_digits text; v_wide boolean; v_ops boolean; v_today date := (now() at time zone 'Africa/Lagos')::date;
  v_total bigint; v_items jsonb;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if not exists (select 1 from profiles where user_id = auth.uid() and active) then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000 then raise exception 'OFFSET_INVALID' using errcode = 'P0001'; end if;
  if length(v_q) > 100 then raise exception 'QUERY_TOO_LONG' using errcode = 'P0001'; end if;
  if p_status is not null and p_status not in ('draft', 'pending_approval', 'issued', 'delivered', 'cancelled') then raise exception 'STATUS_INVALID' using errcode = 'P0001'; end if;
  if p_delivery_from is not null and p_delivery_to is not null and p_delivery_from > p_delivery_to then raise exception 'RANGE_INVALID' using errcode = 'P0001'; end if;
  v_wide := is_owner() or has_capability('draft.view_all');
  v_ops := has_capability('waybill.issue') or has_capability('waybill.deliver');
  v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_digits := regexp_replace(regexp_replace(v_q, '[^0-9]', '', 'g'), '^(234|0)', '');                      -- 0803... and +234 803... find the same stored +234803... number

  with hits as (
    select d.id, d.number, d.status, d.customer_id, d.created_by, d.issued_at, d.updated_at, d.source_document_id,
           w.deliver_to_name, w.delivery_address, w.delivery_date, w.driver_name, w.vehicle_number, w.receiver_name,
           c.name as customer_name,
           (d.status = 'issued' and w.delivery_date is not null and w.delivery_date < v_today) as overdue
    from documents d
    join waybills w on w.document_id = d.id
    join customers c on c.id = d.customer_id
    left join waybill_deliveries x on x.document_id = d.id
    where d.doc_type = 'waybill'
      and (v_wide or d.created_by = auth.uid() or (v_ops and d.status <> 'draft'))
      and (p_status is null or d.status = p_status)
      and (p_delivery_from is null or w.delivery_date >= p_delivery_from)
      and (p_delivery_to is null or w.delivery_date <= p_delivery_to)
      and (p_source is null or d.source_document_id = p_source)
      and (not coalesce(p_overdue_only, false) or (d.status = 'issued' and w.delivery_date is not null and w.delivery_date < v_today))
      and (v_q = '' or d.number ilike v_like or c.name ilike v_like or w.deliver_to_name ilike v_like or w.driver_name ilike v_like
           or w.vehicle_number ilike v_like or w.receiver_name ilike v_like or x.receiver_name ilike v_like
           or (v_q ~ '^[0-9+(). -]+$' and length(v_digits) >= 3 and regexp_replace(coalesce(w.deliver_to_phone, ''), '[^0-9]', '', 'g') like '%' || v_digits || '%'))
  ), page as (
    select * from hits order by coalesce(issued_at, updated_at) desc, id limit p_limit offset p_offset
  )
  select (select count(*) from hits),
         coalesce((select jsonb_agg(jsonb_build_object(
           'id', p.id, 'number', p.number, 'status', p.status, 'overdue', p.overdue,
           'customer', jsonb_build_object('id', p.customer_id, 'name', p.customer_name),
           'deliver_to_name', p.deliver_to_name, 'delivery_address', p.delivery_address, 'delivery_date', p.delivery_date,
           'driver_name', p.driver_name, 'vehicle_number', p.vehicle_number,
           'source_document_id', p.source_document_id, 'source_number', (select s.number from documents s where s.id = p.source_document_id),
           'lines_count', (select count(*) from waybill_lines l where l.document_id = p.id),
           'created_by_name', (select pr.full_name from profiles pr where pr.user_id = p.created_by),
           'issued_at', p.issued_at, 'updated_at', p.updated_at,
           'delivered', (select jsonb_build_object('receiver_name', x.receiver_name, 'delivered_at', x.delivered_at, 'recorded_offline', x.recorded_offline)
                         from waybill_deliveries x where x.document_id = p.id)
         ) order by coalesce(p.issued_at, p.updated_at) desc, p.id) from page p), '[]'::jsonb)
    into v_total, v_items;
  return jsonb_build_object('total', v_total, 'limit', p_limit, 'offset', p_offset, 'items', v_items);
end $$;

revoke all on function list_waybills(text, text, date, date, uuid, boolean, int, int) from public, anon;
grant execute on function list_waybills(text, text, date, date, uuid, boolean, int, int) to authenticated;
