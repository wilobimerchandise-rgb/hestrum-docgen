-- 0008_waybills.sql: Hestrum DocGen Playbook v6.0, section 7.9 (Waybill, P0) and decisions D21, D22, D24.
-- Run after 0000 to 0007.
--
-- A waybill is a goods-movement document with NO money anywhere. It uses the same system as every other document:
--   * one row in `documents` (doc_type 'waybill'): one numbering allocator (WB-YYYY-0001, Lagos year, gapless), one hash chain,
--     one render queue, one audit log. A database constraint keeps every money column of a waybill row empty.
--   * its editable content (delivery details, lines with unit and remarks) lives in side tables that freeze at issue;
--   * delivery and cancellation are recorded without touching the frozen snapshot.
-- Authority: drafting = draft.create_own; issue = waybill.issue (Owner too); deliver = waybill.deliver; cancel = waybill.cancel (Owner, reason).

-- 1. Correction to 0005: the playbook (7.9) allows Nigerian MOBILE numbers only: ^(?:\+?234|0)[789][01]\d{8}$, stored as +234.
create or replace function normalize_ng_phone(p text) returns text
language plpgsql immutable as $$
declare s text;
begin
  if p is null or btrim(p) = '' then return null; end if;
  s := regexp_replace(p, '[ \t\-\.\(\)]', '', 'g');
  if s !~ '^(\+?234|0)[789][01][0-9]{8}$' then raise exception 'PHONE_INVALID' using errcode = 'P0001'; end if;
  return '+234' || regexp_replace(s, '^(\+?234|0)', '');
end $$;

-- 2. Documents: two new states, a new type, and a hard "no money on a waybill" rule. -------------------------------------
alter table documents drop constraint documents_doc_type_check;
alter table documents add constraint documents_doc_type_check
  check (doc_type in ('quotation', 'invoice', 'receipt', 'credit_note', 'waybill'));
alter table documents drop constraint documents_status_check;
alter table documents add constraint documents_status_check
  check (status in ('draft', 'pending_approval', 'issued', 'accepted', 'declined', 'void', 'delivered', 'cancelled'));
alter table documents add constraint documents_waybill_states check (status not in ('delivered', 'cancelled') or doc_type = 'waybill');
alter table documents add constraint documents_waybill_no_money check (
  doc_type <> 'waybill' or (subtotal_kobo is null and discount_kobo is null and base_kobo is null and vat_kobo is null
                            and total_kobo is null and discount_value is null and vat_enabled = false and payment_terms_days is null));

-- Numbering: WB- prefix and the allocator.
alter table business_settings
  add column prefix_waybill text not null default 'WB' check (prefix_waybill ~ '^[A-Z]{2,6}$');
alter table business_settings add constraint business_settings_waybill_prefix_distinct
  check (prefix_waybill <> prefix_quotation and prefix_waybill <> prefix_invoice and prefix_waybill <> prefix_receipt
         and prefix_waybill <> prefix_credit_note);

create or replace function next_document_number(p_type text, p_year int) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare v bigint; v_prefix text;
begin
  select case p_type when 'quotation' then prefix_quotation when 'invoice' then prefix_invoice
                     when 'receipt' then prefix_receipt when 'credit_note' then prefix_credit_note
                     when 'waybill' then prefix_waybill end
    into v_prefix from business_settings;
  if v_prefix is null then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  insert into document_counters (doc_type, year, last_value) values (p_type, p_year, 1)
    on conflict (doc_type, year) do update set last_value = document_counters.last_value + 1
    returning last_value into v;
  return v_prefix || '-' || p_year::text || '-' || case when v < 10000 then lpad(v::text, 4, '0') else v::text end;
end $$;

-- Immutability guard, final form: issued waybills may only go issued -> delivered or issued -> cancelled.
create or replace function documents_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.snapshot is not null then raise exception 'DOCUMENT_IMMUTABLE' using errcode = 'P0001'; end if;
    return old;
  end if;
  if old.snapshot is not null then
    if (to_jsonb(new) - 'status' - 'updated_at' - 'void_reason' - 'voided_at' - 'voided_by')
       is distinct from (to_jsonb(old) - 'status' - 'updated_at' - 'void_reason' - 'voided_at' - 'voided_by') then
      raise exception 'DOCUMENT_IMMUTABLE' using errcode = 'P0001';
    end if;
    if new.status is distinct from old.status then
      if not ((old.status = 'issued' and old.doc_type <> 'waybill' and new.status in ('void', 'accepted', 'declined'))
           or (old.status = 'issued' and old.doc_type = 'waybill' and new.status in ('delivered', 'cancelled'))) then
        raise exception 'STATUS_TRANSITION_INVALID' using errcode = 'P0001';
      end if;
      if new.status not in ('void', 'cancelled') and (new.void_reason is not null or new.voided_at is not null or new.voided_by is not null) then
        raise exception 'DOCUMENT_IMMUTABLE' using errcode = 'P0001';
      end if;
    elsif (new.void_reason, new.voided_at, new.voided_by) is distinct from (old.void_reason, old.voided_at, old.voided_by) then
      raise exception 'DOCUMENT_IMMUTABLE' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

-- People who issue or deliver waybills must be able to see submitted and issued ones (the pending queue, the list), never other people's drafts.
drop policy documents_read on documents;
create policy documents_read on documents for select to authenticated
  using (is_owner() or created_by = auth.uid() or has_capability('draft.view_all')
         or (doc_type = 'waybill' and status <> 'draft' and (has_capability('waybill.issue') or has_capability('waybill.deliver'))));

-- 3. Tables -------------------------------------------------------------------------------------------------------------
create table waybills (
  document_id uuid primary key references documents (id) on delete cascade,
  deliver_to_name text not null check (btrim(deliver_to_name) <> '' and length(deliver_to_name) <= 200),
  deliver_to_phone text,
  delivery_address text not null check (btrim(delivery_address) <> '' and length(delivery_address) <= 300),
  delivery_date date,                                  -- required to submit or issue
  driver_name text check (driver_name is null or (btrim(driver_name) <> '' and length(driver_name) <= 100)),
  vehicle_number text check (vehicle_number is null or (btrim(vehicle_number) <> '' and length(vehicle_number) <= 20)),
  receiver_name text check (receiver_name is null or (btrim(receiver_name) <> '' and length(receiver_name) <= 100)),
  receiver_phone text,
  over_dispatch_reason text check (over_dispatch_reason is null or (btrim(over_dispatch_reason) <> '' and length(over_dispatch_reason) <= 300))
);

create table waybill_lines (
  document_id uuid not null references documents (id) on delete cascade,
  position int not null check (position >= 1),
  description text not null check (btrim(description) <> '' and length(description) <= 300),
  qty_milli bigint not null check (qty_milli > 0 and qty_milli <= 1000000000),     -- thousandths, same limit as the money engine
  unit text not null check (btrim(unit) <> '' and length(unit) <= 20),
  remarks text check (remarks is null or length(remarks) <= 200),
  source_position int check (source_position is null or source_position >= 1),     -- the invoice or quotation line it dispatches
  primary key (document_id, position)
);
create index waybill_lines_source_idx on waybill_lines (source_position);

-- "Mark as delivered" record. Insert-only; the waybill's frozen snapshot is never touched.
create table waybill_deliveries (
  document_id uuid primary key references documents (id),
  receiver_name text not null check (btrim(receiver_name) <> '' and length(receiver_name) <= 100),
  receiver_phone text,
  delivered_at timestamptz not null,
  recorded_by uuid not null references profiles (user_id),
  recorded_at timestamptz not null default now()
);
create trigger waybill_deliveries_insert_only before update or delete on waybill_deliveries for each row execute function forbid_change();
create trigger waybill_deliveries_no_truncate before truncate on waybill_deliveries for each statement execute function forbid_change();

-- Draft content freezes the moment the document is issued.
create function waybill_content_guard() returns trigger language plpgsql as $$
declare v_id uuid := coalesce(new.document_id, old.document_id);
begin
  if exists (select 1 from documents where id = v_id and snapshot is not null) then
    raise exception 'DOCUMENT_IMMUTABLE' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;
create trigger waybills_guard_row before insert or update or delete on waybills for each row execute function waybill_content_guard();
create trigger waybill_lines_guard_row before insert or update or delete on waybill_lines for each row execute function waybill_content_guard();

-- 4. Helpers ------------------------------------------------------------------------------------------------------------
create function can_read_document(p_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from documents d where d.id = p_id and (is_owner() or d.created_by = auth.uid() or has_capability('draft.view_all')))
$$;

-- Quantity (thousandths) already on issued or delivered waybills for one source line. Cancelled and draft waybills do not count.
create function waybill_dispatched_qty(p_source uuid, p_position int, p_exclude uuid default null) returns numeric
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(l.qty_milli), 0)
  from waybill_lines l join documents w on w.id = l.document_id
  where w.doc_type = 'waybill' and w.source_document_id = p_source and l.source_position = p_position
    and w.status in ('issued', 'delivered') and w.id is distinct from p_exclude
$$;

-- Source line positions where this waybill would push the dispatched quantity above the ordered quantity.
create function waybill_over_positions(p_id uuid) returns int[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(x.pos order by x.pos), '{}'::int[]) from (
    select l.source_position as pos
    from waybill_lines l
    join documents w on w.id = l.document_id
    join document_lines sl on sl.document_id = w.source_document_id and sl.position = l.source_position
    where l.document_id = p_id and l.source_position is not null
    group by l.source_position, sl.qty_milli, w.source_document_id
    having sum(l.qty_milli) + waybill_dispatched_qty(w.source_document_id, l.source_position, p_id) > sl.qty_milli
  ) x
$$;

-- Ordered, dispatched and remaining quantity per source line, for the pre-fill and the "dispatched so far / ordered" count.
-- Never returns a price. The caller must be able to read the source document.
create function waybill_dispatch_status(p_source uuid, p_waybill uuid default null) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare src documents%rowtype; v_addr text;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED' using errcode = '42501'; end if;
  select * into src from documents where id = p_source and doc_type in ('invoice', 'quotation') and snapshot is not null;
  if not found or not can_read_document(p_source) then raise exception 'SOURCE_NOT_FOUND' using errcode = 'P0001'; end if;
  select billing_address into v_addr from customers where id = src.customer_id;
  return jsonb_build_object('source_id', src.id, 'source_number', src.number, 'source_type', src.doc_type,
    'source_status', src.status, 'customer_id', src.customer_id, 'delivery_address', v_addr,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('position', l.position, 'description', l.description,
                'ordered_milli', l.qty_milli::text, 'dispatched_milli', x.disp::text,
                'remaining_milli', greatest(l.qty_milli - x.disp, 0)::text) order by l.position), '[]'::jsonb)
              from document_lines l cross join lateral (select waybill_dispatched_qty(src.id, l.position, p_waybill) as disp) x
              where l.document_id = src.id));
end $$;

-- Everything a waybill needs before it may be submitted or issued. p_on is the issue date (or today when submitting).
create function waybill_assert_ready(p_id uuid, p_on date, p_date_code text) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; w waybills%rowtype; src documents%rowtype;
begin
  select * into d from documents where id = p_id and doc_type = 'waybill';
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into w from waybills where document_id = p_id;
  if not found then raise exception 'WAYBILL_CONTENT_MISSING' using errcode = 'P0001'; end if;
  if not exists (select 1 from customers where id = d.customer_id) then raise exception 'CUSTOMER_MISSING' using errcode = 'P0001'; end if;
  if btrim(coalesce(w.delivery_address, '')) = '' then raise exception 'ADDRESS_REQUIRED' using errcode = 'P0001'; end if;
  if w.delivery_date is null then raise exception 'DELIVERY_DATE_REQUIRED' using errcode = 'P0001'; end if;
  if w.delivery_date < p_on then raise exception '%', p_date_code using errcode = 'P0001'; end if;
  if not exists (select 1 from waybill_lines where document_id = p_id) then raise exception 'LINES_COUNT' using errcode = 'P0001'; end if;
  if not exists (select 1 from business_settings where btrim(coalesce(business_name, '')) <> '') then
    raise exception 'BUSINESS_NAME_MISSING' using errcode = 'P0001';
  end if;
  if d.source_document_id is not null then
    select * into src from documents where id = d.source_document_id;
    if src.status = 'void' then raise exception 'SOURCE_VOID' using errcode = 'P0001'; end if;
  end if;
end $$;

-- 5. Save a draft (create when p_id is null). Content is replaced as a whole. ---------------------------------------------
-- p_doc: {customer_id, source_document_id, deliver_to_name, deliver_to_phone, delivery_address, delivery_date, driver_name,
--         vehicle_number, receiver_name, receiver_phone, notes, over_dispatch_reason,
--         lines: [{description, qty_milli, unit, remarks, source_position}]}
create function save_waybill_draft(p_id uuid, p_doc jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d documents%rowtype; c customers%rowtype; src documents%rowtype; v_id uuid; v_txt text;
  v_cust uuid; v_src uuid; v_addr text; v_name text; v_phone text; v_date date; v_driver text; v_vehicle text;
  v_rname text; v_rphone text; v_notes text; v_over text; v_lines jsonb; n int; i int; l jsonb; v_qty numeric; v_spos int;
  v_today date := (now() at time zone 'Africa/Lagos')::date;
begin
  perform require_full_access();
  perform require_capability('draft.create_own');
  if p_doc is null or jsonb_typeof(p_doc) <> 'object' then raise exception 'DOC_INVALID' using errcode = 'P0001'; end if;

  if p_id is not null then
    select * into d from documents where id = p_id and doc_type = 'waybill' for update;
    if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
    if d.created_by <> auth.uid() then raise exception 'NOT_YOUR_DRAFT' using errcode = '42501'; end if;
    if d.status <> 'draft' then raise exception 'STATUS_NOT_EDITABLE' using errcode = 'P0001'; end if;
  end if;

  -- Linked invoice or quotation: optional, issued documents only, and the caller must be allowed to read it.
  v_txt := nullif(p_doc ->> 'source_document_id', '');
  if v_txt is not null then
    if v_txt !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'SOURCE_NOT_FOUND' using errcode = 'P0001'; end if;
    v_src := v_txt::uuid;
    select * into src from documents where id = v_src and doc_type in ('invoice', 'quotation') and snapshot is not null;
    if not found or not can_read_document(v_src) then raise exception 'SOURCE_NOT_FOUND' using errcode = 'P0001'; end if;
    if src.status = 'void' then raise exception 'SOURCE_VOID' using errcode = 'P0001'; end if;
    if src.status not in ('issued', 'accepted') then raise exception 'SOURCE_NOT_ISSUED' using errcode = 'P0001'; end if;
  end if;

  v_txt := nullif(p_doc ->> 'customer_id', '');
  if v_txt is null and v_src is not null then v_cust := src.customer_id;
  elsif v_txt is not null and v_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v_cust := v_txt::uuid;
  end if;
  select * into c from customers where id = v_cust;
  if v_cust is null or not found then raise exception 'CUSTOMER_MISSING' using errcode = 'P0001'; end if;
  if v_src is not null and src.customer_id <> v_cust then raise exception 'SOURCE_CUSTOMER_MISMATCH' using errcode = 'P0001'; end if;

  -- Name, phone and address default from the customer and are editable here; the customer record itself is never changed.
  if p_doc ? 'deliver_to_name' and jsonb_typeof(p_doc -> 'deliver_to_name') <> 'null' then
    v_name := btrim(p_doc ->> 'deliver_to_name');
    if v_name = '' then raise exception 'NAME_REQUIRED' using errcode = 'P0001'; end if;
    if length(v_name) > 200 then raise exception 'NAME_TOO_LONG' using errcode = 'P0001'; end if;
  else v_name := c.name; end if;
  if p_doc ? 'deliver_to_phone' and jsonb_typeof(p_doc -> 'deliver_to_phone') <> 'null' then v_phone := normalize_ng_phone(p_doc ->> 'deliver_to_phone');
  else v_phone := c.phone; end if;
  if p_doc ? 'delivery_address' and jsonb_typeof(p_doc -> 'delivery_address') <> 'null' then
    v_addr := btrim(p_doc ->> 'delivery_address');
    if v_addr = '' then raise exception 'ADDRESS_REQUIRED' using errcode = 'P0001'; end if;
    if length(v_addr) > 300 then raise exception 'ADDRESS_TOO_LONG' using errcode = 'P0001'; end if;
  else v_addr := left(c.billing_address, 300); end if;

  v_txt := nullif(p_doc ->> 'delivery_date', '');
  if v_txt is not null then
    if v_txt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'DELIVERY_DATE_INVALID' using errcode = 'P0001'; end if;
    begin v_date := v_txt::date; exception when others then raise exception 'DELIVERY_DATE_INVALID' using errcode = 'P0001'; end;
    if v_date < v_today then raise exception 'DELIVERY_DATE_PAST' using errcode = 'P0001'; end if;
  end if;

  v_driver := nullif(btrim(coalesce(p_doc ->> 'driver_name', '')), '');
  if length(v_driver) > 100 then raise exception 'DRIVER_TOO_LONG' using errcode = 'P0001'; end if;
  v_vehicle := nullif(upper(btrim(coalesce(p_doc ->> 'vehicle_number', ''))), '');
  if length(v_vehicle) > 20 then raise exception 'VEHICLE_TOO_LONG' using errcode = 'P0001'; end if;
  v_rname := nullif(btrim(coalesce(p_doc ->> 'receiver_name', '')), '');
  if length(v_rname) > 100 then raise exception 'NAME_TOO_LONG' using errcode = 'P0001'; end if;
  v_rphone := normalize_ng_phone(p_doc ->> 'receiver_phone');
  v_notes := nullif(btrim(coalesce(p_doc ->> 'notes', '')), '');
  if length(v_notes) > 1000 then raise exception 'NOTES_TOO_LONG' using errcode = 'P0001'; end if;
  v_over := nullif(btrim(coalesce(p_doc ->> 'over_dispatch_reason', '')), '');
  if length(v_over) > 300 then raise exception 'REASON_TOO_LONG' using errcode = 'P0001'; end if;

  -- Lines: 0 to 500 on a draft (at least one is needed to submit or issue).
  if p_doc ? 'lines' and jsonb_typeof(p_doc -> 'lines') <> 'null' then
    if jsonb_typeof(p_doc -> 'lines') <> 'array' then raise exception 'LINES_INVALID' using errcode = 'P0001'; end if;
    v_lines := p_doc -> 'lines';
  else v_lines := '[]'::jsonb; end if;
  n := jsonb_array_length(v_lines);
  if n > 500 then raise exception 'LINES_COUNT' using errcode = 'P0001'; end if;
  for i in 0 .. n - 1 loop
    l := v_lines -> i;
    if jsonb_typeof(l) <> 'object' then raise exception 'LINES_INVALID' using errcode = 'P0001'; end if;
    if btrim(coalesce(l ->> 'description', '')) = '' then raise exception 'DESCRIPTION_REQUIRED' using errcode = 'P0001'; end if;
    if length(btrim(l ->> 'description')) > 300 then raise exception 'DESCRIPTION_TOO_LONG' using errcode = 'P0001'; end if;
    v_qty := money_parse(l ->> 'qty_milli');
    if v_qty is null or v_qty <= 0 or v_qty > money_max_qty_milli() then raise exception 'QTY_RANGE' using errcode = 'P0001'; end if;
    if btrim(coalesce(l ->> 'unit', '')) = '' then raise exception 'UNIT_REQUIRED' using errcode = 'P0001'; end if;
    if length(btrim(l ->> 'unit')) > 20 then raise exception 'UNIT_TOO_LONG' using errcode = 'P0001'; end if;
    if length(coalesce(l ->> 'remarks', '')) > 200 then raise exception 'REMARKS_TOO_LONG' using errcode = 'P0001'; end if;
    if nullif(l ->> 'source_position', '') is not null then
      if (l ->> 'source_position') !~ '^[0-9]{1,6}$' or v_src is null
         or not exists (select 1 from document_lines sl where sl.document_id = v_src and sl.position = (l ->> 'source_position')::int) then
        raise exception 'SOURCE_LINE_INVALID' using errcode = 'P0001';
      end if;
    end if;
  end loop;

  if p_id is null then
    insert into documents (doc_type, customer_id, created_by, source_document_id, notes)
    values ('waybill', v_cust, auth.uid(), v_src, v_notes) returning id into v_id;
  else
    v_id := p_id;
    update documents set customer_id = v_cust, source_document_id = v_src, notes = v_notes, updated_at = now() where id = v_id;
  end if;
  insert into waybills (document_id, deliver_to_name, deliver_to_phone, delivery_address, delivery_date, driver_name, vehicle_number,
                        receiver_name, receiver_phone, over_dispatch_reason)
  values (v_id, v_name, v_phone, v_addr, v_date, v_driver, v_vehicle, v_rname, v_rphone, v_over)
  on conflict (document_id) do update set deliver_to_name = excluded.deliver_to_name, deliver_to_phone = excluded.deliver_to_phone,
    delivery_address = excluded.delivery_address, delivery_date = excluded.delivery_date, driver_name = excluded.driver_name,
    vehicle_number = excluded.vehicle_number, receiver_name = excluded.receiver_name, receiver_phone = excluded.receiver_phone,
    over_dispatch_reason = excluded.over_dispatch_reason;
  delete from waybill_lines where document_id = v_id;
  for i in 0 .. n - 1 loop
    l := v_lines -> i;
    insert into waybill_lines (document_id, position, description, qty_milli, unit, remarks, source_position)
    values (v_id, i + 1, btrim(l ->> 'description'), (l ->> 'qty_milli')::bigint, lower(btrim(l ->> 'unit')),
            nullif(btrim(coalesce(l ->> 'remarks', '')), ''), nullif(l ->> 'source_position', '')::int);
  end loop;
  return jsonb_build_object('id', v_id, 'status', 'draft', 'line_count', n, 'over_source_positions', to_jsonb(waybill_over_positions(v_id)));
end $$;

-- Duplicate: a new draft with the same content. Consumes nothing; delivery date, receiver and over-dispatch reason are cleared.
create function duplicate_waybill(p_id uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; v_id uuid;
begin
  perform require_full_access();
  perform require_capability('draft.create_own');
  select * into d from documents where id = p_id and doc_type = 'waybill';
  if not found or not can_read_document(p_id) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  insert into documents (doc_type, customer_id, created_by, source_document_id, notes)
  values ('waybill', d.customer_id, auth.uid(), d.source_document_id, d.notes) returning id into v_id;
  insert into waybills (document_id, deliver_to_name, deliver_to_phone, delivery_address, driver_name, vehicle_number)
  select v_id, w.deliver_to_name, w.deliver_to_phone, w.delivery_address, w.driver_name, w.vehicle_number from waybills w where w.document_id = p_id;
  insert into waybill_lines (document_id, position, description, qty_milli, unit, remarks, source_position)
  select v_id, l.position, l.description, l.qty_milli, l.unit, l.remarks, l.source_position from waybill_lines l where l.document_id = p_id;
  return v_id;
end $$;

-- 6. Submit and return (same pattern as other documents). -----------------------------------------------------------------
create function submit_waybill(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype;
begin
  perform require_full_access();
  perform require_capability('draft.create_own');
  select * into d from documents where id = p_id and doc_type = 'waybill' for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.created_by <> auth.uid() then raise exception 'NOT_YOUR_DRAFT' using errcode = '42501'; end if;
  if d.status <> 'draft' then raise exception 'STATUS_NOT_SUBMITTABLE' using errcode = 'P0001'; end if;
  perform waybill_assert_ready(d.id, (now() at time zone 'Africa/Lagos')::date, 'DELIVERY_DATE_PAST');
  update documents set status = 'pending_approval', submitted_at = now(), updated_at = now() where id = d.id;
  perform write_audit('SUBMIT_WAYBILL', d.id::text, jsonb_build_object('status', 'draft'), jsonb_build_object('status', 'pending_approval'));
end $$;

create function return_waybill(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype;
begin
  perform require_full_access();
  perform require_capability('waybill.issue');
  if btrim(coalesce(p_reason, '')) = '' then raise exception 'REASON_REQUIRED' using errcode = 'P0001'; end if;
  select * into d from documents where id = p_id and doc_type = 'waybill' for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.status <> 'pending_approval' then raise exception 'STATUS_NOT_RETURNABLE' using errcode = 'P0001'; end if;
  update documents set status = 'draft', return_reason = btrim(p_reason), returned_at = now(), returned_by = auth.uid(), updated_at = now()
  where id = d.id;
  perform write_audit('RETURN_WAYBILL', d.id::text, jsonb_build_object('status', 'pending_approval'),
    jsonb_build_object('status', 'draft', 'reason', btrim(p_reason), 'created_by', d.created_by));
end $$;

-- 7. Issue: the atomic transaction of 7.3. p_now pins the clock in tests; the public RPC always passes now(). -----------------
create function issue_waybill_core(p_id uuid, p_now timestamptz) returns text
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
    'calc_version', 1);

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

create function issue_waybill(p_id uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype;
begin
  perform require_full_access();
  if not has_capability('waybill.issue') then raise exception 'CAPABILITY_DENIED waybill.issue' using errcode = '42501'; end if;
  select * into d from documents where id = p_id and doc_type = 'waybill' for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  -- A creator who lacks waybill.issue must submit; one who holds it may issue their own draft. Others issue only pending ones.
  if d.snapshot is null and not is_owner() and d.status <> 'pending_approval'
     and not (d.status = 'draft' and d.created_by = auth.uid()) then
    raise exception 'STATUS_NOT_ISSUABLE' using errcode = 'P0001';
  end if;
  return issue_waybill_core(p_id, now());
end $$;

-- 8. Deliver and cancel ----------------------------------------------------------------------------------------------------
create function mark_waybill_delivered(p_id uuid, p_receiver_name text, p_receiver_phone text, p_delivered_at timestamptz) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; v_name text; v_phone text;
begin
  perform require_full_access();
  perform require_capability('waybill.deliver');
  select * into d from documents where id = p_id and doc_type = 'waybill' for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.status = 'delivered' then raise exception 'ALREADY_DELIVERED' using errcode = 'P0001'; end if;
  if d.status <> 'issued' then raise exception 'STATUS_NOT_DELIVERABLE' using errcode = 'P0001'; end if;
  v_name := btrim(coalesce(p_receiver_name, ''));
  if v_name = '' then raise exception 'RECEIVER_NAME_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_name) > 100 then raise exception 'NAME_TOO_LONG' using errcode = 'P0001'; end if;
  v_phone := normalize_ng_phone(p_receiver_phone);
  if p_delivered_at is null then raise exception 'DELIVERED_AT_REQUIRED' using errcode = 'P0001'; end if;
  if p_delivered_at < d.issued_at then raise exception 'DELIVERED_BEFORE_ISSUE' using errcode = 'P0001'; end if;
  if p_delivered_at > now() then raise exception 'DELIVERED_IN_FUTURE' using errcode = 'P0001'; end if;
  insert into waybill_deliveries (document_id, receiver_name, receiver_phone, delivered_at, recorded_by)
  values (d.id, v_name, v_phone, p_delivered_at, auth.uid());
  update documents set status = 'delivered', updated_at = now() where id = d.id;
  perform write_audit('DELIVER_WAYBILL', d.id::text, jsonb_build_object('status', 'issued'),
    jsonb_build_object('status', 'delivered', 'receiver_name', v_name, 'delivered_at', p_delivered_at));
end $$;

create function cancel_waybill(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype;
begin
  perform require_full_access();
  perform require_capability('waybill.cancel');
  if btrim(coalesce(p_reason, '')) = '' then raise exception 'REASON_REQUIRED' using errcode = 'P0001'; end if;
  select * into d from documents where id = p_id and doc_type = 'waybill' for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.status = 'delivered' then raise exception 'WAYBILL_DELIVERED' using errcode = 'P0001'; end if;
  if d.status <> 'issued' then raise exception 'STATUS_NOT_CANCELLABLE' using errcode = 'P0001'; end if;
  update documents set status = 'cancelled', void_reason = btrim(p_reason), voided_at = now(), voided_by = auth.uid(), updated_at = now()
  where id = d.id;
  perform write_audit('CANCEL_WAYBILL', d.id::text, jsonb_build_object('status', 'issued', 'number', d.number),
    jsonb_build_object('status', 'cancelled', 'number', d.number, 'reason', btrim(p_reason)));
end $$;

-- 9. Privileges and row-level security ------------------------------------------------------------------------------------------
alter table waybills enable row level security;
alter table waybill_lines enable row level security;
alter table waybill_deliveries enable row level security;
revoke all on waybills, waybill_lines, waybill_deliveries from public, anon, authenticated;
grant select on waybills, waybill_lines, waybill_deliveries to authenticated;
-- Visibility follows the parent document (whose own policy decides).
create policy waybills_read on waybills for select to authenticated
  using (exists (select 1 from documents d where d.id = waybills.document_id));
create policy waybill_lines_read on waybill_lines for select to authenticated
  using (exists (select 1 from documents d where d.id = waybill_lines.document_id));
create policy waybill_deliveries_read on waybill_deliveries for select to authenticated
  using (exists (select 1 from documents d where d.id = waybill_deliveries.document_id));

revoke execute on function
  waybill_content_guard(), can_read_document(uuid), waybill_dispatched_qty(uuid, int, uuid), waybill_over_positions(uuid),
  waybill_dispatch_status(uuid, uuid), waybill_assert_ready(uuid, date, text), save_waybill_draft(uuid, jsonb), duplicate_waybill(uuid),
  submit_waybill(uuid), return_waybill(uuid, text), issue_waybill_core(uuid, timestamptz), issue_waybill(uuid),
  mark_waybill_delivered(uuid, text, text, timestamptz), cancel_waybill(uuid, text)
  from public, anon;
revoke execute on function
  waybill_content_guard(), can_read_document(uuid), waybill_dispatched_qty(uuid, int, uuid), waybill_over_positions(uuid),
  waybill_assert_ready(uuid, date, text), issue_waybill_core(uuid, timestamptz)
  from authenticated;
grant execute on function
  waybill_dispatch_status(uuid, uuid), save_waybill_draft(uuid, jsonb), duplicate_waybill(uuid), submit_waybill(uuid),
  return_waybill(uuid, text), issue_waybill(uuid), mark_waybill_delivered(uuid, text, text, timestamptz), cancel_waybill(uuid, text)
  to authenticated;
