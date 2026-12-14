-- 0026_catalogue.sql
-- Playbook 12.2 (`catalog_items`: reusable items with default prices in kobo), 12.6 (the phone stores the catalogue; "Conflicts": one person on two
-- devices) and 10.1 (the capability catalogue is fixed at 20, so no capability is added here).
--
-- What this adds:
--   1. `catalog_items`: name, unit, default price in whole kobo (a string on the wire, never above the per-document maximum), archived flag.
--      Names are unique among ACTIVE items (case and spacing ignored); at most 2000 active items. Written only through the functions below.
--   2. save_catalog_item / set_catalog_item_archived: Owner only (settings.manage, which only the Owner holds), full access required, audited.
--      Unknown keys are refused, so a caller cannot slip in a field it was not offered.
--   3. list_catalog_items: anyone who can draft (draft.create_own, customers.manage or draft.view_all) reads the active items; only the Owner sees archived ones.
--      A price here is a DEFAULT. A draft line still carries its own price and the server still recomputes every total.
--   4. A catalogue version (`catalog_meta`) that goes up on every change. sync_pull now returns it as `catalog_version`; the phone fetches the whole
--      list through the new sync_catalogue (signed /catalogue route) only when the version differs from the one it holds.
--   5. save_draft takes an optional `base_revision` (a digit string). If the draft has moved on, the save is refused with STALE_REVISION, so a
--      second device cannot silently overwrite the first. It also returns the new `revision`. Omitting it keeps the old behaviour (the phone always sends it).
--   Not here: customers in the pull feed (the playbook calls for a CAPPED customer cache, and staff must not be able to walk the customer list), CSV import (next batch).

-- 1. Catalogue -----------------------------------------------------------------------------------------------------------------------------
create table catalog_items (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> '' and length(name) <= 200 and name !~ '[[:cntrl:]]'),
  unit text check (unit is null or (btrim(unit) <> '' and length(unit) <= 30 and unit !~ '[[:cntrl:]]')),
  default_price_kobo bigint not null check (default_price_kobo >= 0 and default_price_kobo <= 1000000000000),
  archived_at timestamptz,
  created_by uuid not null references profiles (user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index catalog_items_active_name on catalog_items (lower(btrim(name))) where archived_at is null;
alter table catalog_items enable row level security;                              -- no policy and no grant: only the functions below touch it
revoke all on catalog_items from public, anon, authenticated;

create table catalog_meta (id boolean primary key default true check (id), version bigint not null default 0);
insert into catalog_meta (id, version) values (true, 0);
alter table catalog_meta enable row level security;
revoke all on catalog_meta from public, anon, authenticated;

create function catalog_items_bump() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin update catalog_meta set version = version + 1; return null; end $$;
create trigger catalog_items_bump after insert or update on catalog_items for each statement execute function catalog_items_bump();
revoke all on function catalog_items_bump() from public, anon, authenticated;

-- 2. Saving, archiving, reading --------------------------------------------------------------------------------------------------------
create function save_catalog_item(p_id uuid, p_item jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_name text; v_unit text; v_price numeric; k text; old catalog_items%rowtype; v_id uuid;
begin
  perform require_full_access();
  perform require_capability('settings.manage');
  if p_item is null or jsonb_typeof(p_item) <> 'object' then raise exception 'ITEM_INVALID' using errcode = 'P0001'; end if;
  for k in select jsonb_object_keys(p_item) loop
    if k not in ('name', 'unit', 'default_price_kobo') then raise exception 'ITEM_INVALID' using errcode = 'P0001'; end if;
  end loop;
  if jsonb_typeof(p_item -> 'name') is distinct from 'string' then raise exception 'ITEM_NAME_REQUIRED' using errcode = 'P0001'; end if;
  v_name := btrim(p_item ->> 'name');
  if v_name = '' then raise exception 'ITEM_NAME_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_name) > 200 then raise exception 'ITEM_NAME_TOO_LONG' using errcode = 'P0001'; end if;
  if v_name ~ '[[:cntrl:]]' then raise exception 'ITEM_NAME_INVALID' using errcode = 'P0001'; end if;                  -- tabs and line breaks have no place in an item name
  if p_item ? 'unit' and jsonb_typeof(p_item -> 'unit') not in ('string', 'null') then raise exception 'ITEM_UNIT_INVALID' using errcode = 'P0001'; end if;
  v_unit := nullif(btrim(coalesce(p_item ->> 'unit', '')), '');
  if v_unit is not null and (length(v_unit) > 30 or v_unit ~ '[[:cntrl:]]') then raise exception 'ITEM_UNIT_INVALID' using errcode = 'P0001'; end if;
  if jsonb_typeof(p_item -> 'default_price_kobo') is distinct from 'string' then raise exception 'ITEM_PRICE_INVALID' using errcode = 'P0001'; end if;
  v_price := money_parse(p_item ->> 'default_price_kobo');
  if v_price is null or v_price > money_max_doc_kobo() then raise exception 'ITEM_PRICE_INVALID' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(7004, 0);                                             -- one writer at a time keeps the 2000 limit exact
  if p_id is null then
    if (select count(*) from catalog_items where archived_at is null) >= 2000 then raise exception 'CATALOG_FULL' using errcode = 'P0001'; end if;
    begin
      insert into catalog_items (name, unit, default_price_kobo, created_by) values (v_name, v_unit, v_price::bigint, auth.uid()) returning id into v_id;
    exception when unique_violation then raise exception 'ITEM_NAME_TAKEN' using errcode = 'P0001'; end;
    perform write_audit('CATALOG_ITEM_CREATE', v_id::text, null, jsonb_build_object('name', v_name, 'unit', v_unit, 'default_price_kobo', v_price::text));
  else
    select * into old from catalog_items where id = p_id for update;
    if not found then raise exception 'ITEM_NOT_FOUND' using errcode = 'P0001'; end if;
    begin
      update catalog_items set name = v_name, unit = v_unit, default_price_kobo = v_price::bigint, updated_at = now() where id = p_id;
    exception when unique_violation then raise exception 'ITEM_NAME_TAKEN' using errcode = 'P0001'; end;
    v_id := p_id;
    perform write_audit('CATALOG_ITEM_UPDATE', v_id::text, jsonb_build_object('name', old.name, 'unit', old.unit, 'default_price_kobo', old.default_price_kobo::text),
      jsonb_build_object('name', v_name, 'unit', v_unit, 'default_price_kobo', v_price::text));
  end if;
  return jsonb_build_object('id', v_id, 'version', (select version::text from catalog_meta));
end $$;

create function set_catalog_item_archived(p_id uuid, p_archived boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare old catalog_items%rowtype;
begin
  perform require_full_access();
  perform require_capability('settings.manage');
  if p_archived is null then raise exception 'ITEM_INVALID' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(7004, 0);
  select * into old from catalog_items where id = p_id for update;
  if not found then raise exception 'ITEM_NOT_FOUND' using errcode = 'P0001'; end if;
  if (old.archived_at is not null) = p_archived then return jsonb_build_object('id', p_id, 'changed', false, 'version', (select version::text from catalog_meta)); end if;
  if not p_archived and (select count(*) from catalog_items where archived_at is null) >= 2000 then raise exception 'CATALOG_FULL' using errcode = 'P0001'; end if;
  begin
    update catalog_items set archived_at = case when p_archived then now() end, updated_at = now() where id = p_id;
  exception when unique_violation then raise exception 'ITEM_NAME_TAKEN' using errcode = 'P0001'; end;       -- restoring a name that an active item now uses
  perform write_audit(case when p_archived then 'CATALOG_ITEM_ARCHIVE' else 'CATALOG_ITEM_RESTORE' end, p_id::text, jsonb_build_object('name', old.name), jsonb_build_object('name', old.name));
  return jsonb_build_object('id', p_id, 'changed', true, 'version', (select version::text from catalog_meta));
end $$;

create function can_read_catalogue() returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select auth.uid() is not null and (is_owner() or has_capability('draft.create_own') or has_capability('customers.manage') or has_capability('draft.view_all')) $$;

create function list_catalog_items(p_include_archived boolean default false)
returns table (id uuid, name text, unit text, default_price_kobo text, archived boolean, updated_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not can_read_catalogue() then raise exception 'CAPABILITY_DENIED catalogue.read' using errcode = '42501'; end if;
  return query
    select c.id, c.name, c.unit, c.default_price_kobo::text, c.archived_at is not null, c.updated_at
    from catalog_items c
    where c.archived_at is null or (coalesce(p_include_archived, false) and has_capability('settings.manage'))
    order by lower(c.name), c.id;
end $$;

-- 3. What the phone downloads -------------------------------------------------------------------------------------------------------------
-- Called only by the sync edge function after it has checked the device's signature. Active items only. A person who may not draft gets an empty list.
create function sync_catalogue(p_device_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; pr profiles%rowtype; v_items jsonb := '[]'::jsonb;
begin
  select * into d from devices where id = p_device_id;
  if not found then raise exception 'DEVICE_UNKNOWN' using errcode = 'P0001'; end if;
  if d.revoked_at is not null then raise exception 'DEVICE_REVOKED' using errcode = 'P0001'; end if;
  select * into pr from profiles where user_id = d.user_id;
  if not found or not pr.active then raise exception 'USER_DEACTIVATED' using errcode = 'P0001'; end if;
  perform set_config('app.uid', d.user_id::text, true);
  perform set_config('request.jwt.claim.sub', d.user_id::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', d.user_id, 'role', 'authenticated')::text, true);
  if can_read_catalogue() then
    select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'unit', c.unit, 'default_price_kobo', c.default_price_kobo::text) order by lower(c.name), c.id), '[]'::jsonb)
      into v_items from catalog_items c where c.archived_at is null;
  end if;
  update devices set last_seen_at = now() where id = d.id;
  return jsonb_build_object('version', (select version::text from catalog_meta), 'items', v_items);
end $$;

-- 4. Pull now carries the catalogue version; save_draft checks the base revision --------------------------------------------------------------
create or replace function sync_pull(p_device_id uuid, p_cursor text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; pr profiles%rowtype; v_cursor bigint; v_stop bigint; v_last bigint; v_more boolean; v_items jsonb; v_set business_settings%rowtype;
  v_thr timestamptz := clock_timestamp() - interval '5 seconds'; v_now timestamptz := now();
begin
  if p_cursor is null then v_cursor := 0;
  elsif p_cursor ~ '^[0-9]{1,18}$' then v_cursor := p_cursor::bigint;
  else raise exception 'CURSOR_INVALID' using errcode = 'P0001'; end if;
  select * into d from devices where id = p_device_id;
  if not found then raise exception 'DEVICE_UNKNOWN' using errcode = 'P0001'; end if;
  if d.revoked_at is not null then raise exception 'DEVICE_REVOKED' using errcode = 'P0001'; end if;
  select * into pr from profiles where user_id = d.user_id;
  if not found or not pr.active then raise exception 'USER_DEACTIVATED' using errcode = 'P0001'; end if;

  -- Act as that user for the visibility rule (transaction-local, undone when the call ends).
  perform set_config('app.uid', d.user_id::text, true);
  perform set_config('request.jwt.claim.sub', d.user_id::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', d.user_id, 'role', 'authenticated')::text, true);

  -- Stop in front of the first change that has not settled yet.
  select coalesce(min(seq), 9223372036854775807) into v_stop from doc_changes where seq > v_cursor and changed_at >= v_thr;

  with scan as (select document_id, seq from doc_changes where seq > v_cursor and seq < v_stop order by seq limit 200),
  seen as (
    select s.seq, s.document_id, doc.* from scan s join documents doc on doc.id = s.document_id
    where is_owner() or doc.created_by = auth.uid() or has_capability('draft.view_all')
       or (doc.doc_type = 'waybill' and doc.status <> 'draft' and (has_capability('waybill.issue') or has_capability('waybill.deliver')))
  )
  select (select max(seq) from scan),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'doc_type', x.doc_type, 'status', x.status, 'revision', x.revision::text, 'number', x.number,
           'customer_id', x.customer_id, 'customer_name', c.name, 'created_by', x.created_by,
           'discount_kind', x.discount_kind, 'discount_value', x.discount_value::text, 'vat_enabled', x.vat_enabled,
           'payment_terms_days', x.payment_terms_days, 'valid_until', x.valid_until, 'po_reference', x.po_reference, 'notes', x.notes,
           'issue_date', x.issue_date, 'due_date', x.due_date, 'issued_at', x.issued_at, 'total_kobo', x.total_kobo::text,
           'updated_at', x.updated_at, 'seq', x.seq::text,
           'lines', case when x.doc_type in ('quotation', 'invoice') and x.status in ('draft', 'pending_approval')
                         then (select coalesce(jsonb_agg(jsonb_build_object('position', l.position, 'description', l.description, 'qty_milli', l.qty_milli::text, 'unit_kobo', l.unit_kobo::text) order by l.position), '[]'::jsonb)
                               from document_lines l where l.document_id = x.id) end,
           'waybill', case when x.doc_type = 'waybill' then (select to_jsonb(w) - 'document_id' from waybills w where w.document_id = x.id) end,
           'waybill_lines', case when x.doc_type = 'waybill' then (select coalesce(jsonb_agg(jsonb_build_object('position', wl.position, 'description', wl.description, 'qty_milli', wl.qty_milli::text, 'unit', wl.unit, 'remarks', wl.remarks, 'source_position', wl.source_position) order by wl.position), '[]'::jsonb) from waybill_lines wl where wl.document_id = x.id) end
         ) order by x.seq), '[]'::jsonb)
    into v_last, v_items
    from seen x join customers c on c.id = x.customer_id;

  v_more := v_last is not null and exists (select 1 from doc_changes where seq > v_last and seq < v_stop);
  select * into v_set from business_settings;
  update devices set last_seen_at = v_now where id = d.id;
  return jsonb_build_object('cursor', coalesce(v_last, v_cursor)::text, 'has_more', v_more, 'items', v_items,
    'catalog_version', (select version::text from catalog_meta), 'settings', jsonb_build_object('vat_enabled', coalesce(v_set.vat_enabled, false), 'vat_rate_bp', coalesce(v_set.vat_rate_bp, 0)::text),
    'server_time', v_now);
end $$;

create or replace function save_draft(p_id uuid, p_doc jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d documents%rowtype; s business_settings%rowtype; v_id uuid; v_type text; v_cust uuid;
  v_kind text; v_value bigint; v_vat boolean; v_vat_base boolean; v_terms int; v_valid date;
  v_lines jsonb; v_calc jsonb := null; v_n int; l jsonb; i int; v_desc text; v_txt text;
begin
  perform require_full_access();
  perform require_capability('draft.create_own');
  if p_doc is null or jsonb_typeof(p_doc) <> 'object' then raise exception 'DOC_INVALID' using errcode = 'P0001'; end if;
  select * into s from business_settings;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;

  if p_id is null then
    if p_doc ? 'base_revision' then raise exception 'BASE_REVISION_UNEXPECTED' using errcode = 'P0001'; end if;      -- a new draft has no earlier version
    v_type := p_doc ->> 'doc_type';
    if v_type is null or v_type not in ('quotation', 'invoice') then raise exception 'DOC_TYPE_INVALID' using errcode = 'P0001'; end if;
  else
    select * into d from documents where id = p_id for update;
    if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
    if d.created_by <> auth.uid() then raise exception 'NOT_YOUR_DRAFT' using errcode = '42501'; end if;
    if d.status <> 'draft' then raise exception 'DRAFT_LOCKED' using errcode = 'P0001'; end if;
    -- Two devices, one person (playbook 12.6 "Conflicts"): a save that was made from an older version is refused, and the phone keeps both and asks.
    if p_doc ? 'base_revision' then
      if jsonb_typeof(p_doc -> 'base_revision') <> 'string' or (p_doc ->> 'base_revision') !~ '^[0-9]{1,9}$' then raise exception 'BASE_REVISION_INVALID' using errcode = 'P0001'; end if;
      if (p_doc ->> 'base_revision')::int <> d.revision then raise exception 'STALE_REVISION' using errcode = 'P0001'; end if;
    end if;
    v_type := d.doc_type;
    if p_doc ? 'doc_type' and p_doc ->> 'doc_type' is distinct from d.doc_type then
      raise exception 'DOC_TYPE_IMMUTABLE' using errcode = 'P0001';
    end if;
  end if;

  v_txt := p_doc ->> 'customer_id';
  if v_txt is null or v_txt !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'CUSTOMER_MISSING' using errcode = 'P0001';
  end if;
  v_cust := v_txt::uuid;
  if not exists (select 1 from customers where id = v_cust) then raise exception 'CUSTOMER_MISSING' using errcode = 'P0001'; end if;

  v_kind := coalesce(p_doc ->> 'discount_kind', 'none');
  if v_kind not in ('none', 'percent', 'fixed') then raise exception 'DISCOUNT_KIND_INVALID' using errcode = 'P0001'; end if;
  if v_kind = 'none' then
    v_value := null;
  else
    v_value := money_parse(p_doc ->> 'discount_value');
    if v_value is null then raise exception 'DISCOUNT_VALUE_REQUIRED' using errcode = 'P0001'; end if;
  end if;

  -- VAT: off at the master switch means never on. With the master on a new document defaults to on; only the Owner or a role
  -- holding vat.change_per_document may change it away from the stored (or default) value.
  v_vat_base := case when not s.vat_enabled then false when p_id is null then true else d.vat_enabled end;
  v_vat := v_vat_base;
  if p_doc ? 'vat_enabled' then
    if jsonb_typeof(p_doc -> 'vat_enabled') <> 'boolean' then raise exception 'VAT_FLAG_INVALID' using errcode = 'P0001'; end if;
    v_vat := (p_doc ->> 'vat_enabled')::boolean;
  end if;
  if v_vat and not s.vat_enabled then raise exception 'VAT_DISABLED' using errcode = 'P0001'; end if;
  if v_vat is distinct from v_vat_base and not (is_owner() or has_capability('vat.change_per_document')) then
    raise exception 'CAPABILITY_DENIED vat.change_per_document' using errcode = '42501';
  end if;

  if p_doc ? 'payment_terms_days' and jsonb_typeof(p_doc -> 'payment_terms_days') <> 'null' then
    if jsonb_typeof(p_doc -> 'payment_terms_days') <> 'number' or (p_doc ->> 'payment_terms_days') !~ '^[0-9]{1,4}$' then
      raise exception 'TERMS_INVALID' using errcode = 'P0001';
    end if;
    v_terms := (p_doc ->> 'payment_terms_days')::int;
  end if;
  v_txt := p_doc ->> 'valid_until';
  if v_txt is not null then
    if v_txt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'VALID_UNTIL_INVALID' using errcode = 'P0001'; end if;
    begin
      v_valid := v_txt::date;
    exception when others then
      raise exception 'VALID_UNTIL_INVALID' using errcode = 'P0001';
    end;
  end if;

  -- Lines: validate shape, then let the money engine validate and compute everything.
  if p_doc ? 'lines' and jsonb_typeof(p_doc -> 'lines') <> 'null' then
    if jsonb_typeof(p_doc -> 'lines') <> 'array' then raise exception 'LINES_INVALID' using errcode = 'P0001'; end if;
    v_lines := p_doc -> 'lines';
  else
    v_lines := '[]'::jsonb;
  end if;
  v_n := jsonb_array_length(v_lines);
  for i in 0 .. v_n - 1 loop
    l := v_lines -> i;
    if jsonb_typeof(l) <> 'object' then raise exception 'LINES_INVALID' using errcode = 'P0001'; end if;
    v_desc := btrim(coalesce(l ->> 'description', ''));
    if v_desc = '' then raise exception 'DESCRIPTION_REQUIRED' using errcode = 'P0001'; end if;
  end loop;
  if v_n > 0 then
    v_calc := compute_totals(v_lines, v_kind, v_value, v_vat, s.vat_rate_bp);
  end if;

  if p_id is null then
    insert into documents (doc_type, customer_id, created_by, discount_kind, discount_value, vat_enabled, payment_terms_days,
                           valid_until, po_reference, notes)
    values (v_type, v_cust, auth.uid(), v_kind, v_value, v_vat, v_terms, v_valid,
            nullif(btrim(coalesce(p_doc ->> 'po_reference', '')), ''), nullif(btrim(coalesce(p_doc ->> 'notes', '')), ''))
    returning id into v_id;
  else
    v_id := p_id;
    update documents set customer_id = v_cust, discount_kind = v_kind, discount_value = v_value, vat_enabled = v_vat,
      payment_terms_days = v_terms, valid_until = v_valid,
      po_reference = nullif(btrim(coalesce(p_doc ->> 'po_reference', '')), ''),
      notes = nullif(btrim(coalesce(p_doc ->> 'notes', '')), ''), updated_at = now()
    where id = v_id;
    delete from document_lines where document_id = v_id;
  end if;

  insert into document_lines (document_id, position, description, qty_milli, unit_kobo)
  select v_id, x.ord::int, btrim(x.e ->> 'description'), (x.e ->> 'qty_milli')::bigint, (x.e ->> 'unit_kobo')::bigint
  from jsonb_array_elements(v_lines) with ordinality as x(e, ord);

  return jsonb_build_object('id', v_id, 'totals', v_calc, 'revision', (select revision::text from documents where id = v_id));
end $$;

-- 5. Privileges -----------------------------------------------------------------------------------------------------------------------------
revoke all on function save_catalog_item(uuid, jsonb), set_catalog_item_archived(uuid, boolean), can_read_catalogue(), list_catalog_items(boolean), sync_catalogue(uuid) from public, anon, authenticated;
grant execute on function save_catalog_item(uuid, jsonb), set_catalog_item_archived(uuid, boolean), list_catalog_items(boolean) to authenticated;
grant execute on function sync_catalogue(uuid) to sync_service;
