-- 0027_customer_import.sql
-- Playbook 12.2 (`customers, imports`: import batches so a bad import reverses as a unit), T-20 (CSV import with =, +, -, @, tab and quote payloads and
-- Unicode names: neutralised, valid structure, capability required) and the duplicate rule (duplicate customers by NORMALISED PHONE).
--
-- How it works (the design is the build's own; the playbook names the batch and the reversal but not the steps):
--   1. The browser parses the CSV (web/import/customer-csv.js) and sends the rows as JSON. The server never trusts that parsing: every row is checked again here.
--   2. preview_customer_import(rows) writes NOTHING. It returns a verdict per row (ok, duplicate_existing, duplicate_in_file, invalid) with the reasons, the
--      values as they would be stored, and a hash of the whole verdict list.
--   3. commit_customer_import(rows, hash, source name) re-checks the rows, and refuses unless the hash is the one the person previewed (IMPORT_CHANGED): what is
--      written is exactly what was shown. Only the "ok" rows are written, all in one batch. Sending the same commit twice is safe: the second time the rows
--      already exist, the verdicts differ, the hash differs, and nothing is written.
--   4. reverse_customer_import(batch, reason) deletes every customer of that batch, or none: if any of them is already used by a document or a payment the
--      whole reversal is refused (REVERSAL_BLOCKED). Reversal is recorded; a batch can be reversed once.
--   Who: the Owner only (settings.manage, so no new capability is added; the catalogue stays at 20). Preview, commit and reversal need full access (like every
--   write); commit and reversal also need fresh MFA, as the CSV export does. Preview is closed to staff too, because it would tell them which phone numbers are
--   already customers.
--   Rules per row: name and billing address required; phone must normalise as a Nigerian number; email must look like an address; no control characters (line
--   breaks are allowed only in the address and notes); length limits; unknown fields refused. A row with no phone cannot be checked for duplicates, so it is
--   imported and flagged NO_PHONE. At most 1000 rows and about 2 MB per import. Names that start with = + - @ are stored as written (they are data); the export
--   neutralises them when they leave (0010).
--   Not here: matching duplicates by name or address (the playbook says phone), updating existing customers from a file, and customers in the pull feed.

-- 1. Batches -----------------------------------------------------------------------------------------------------------------------------------
create table import_batches (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind = 'customers'),
  source_name text check (source_name is null or (btrim(source_name) <> '' and length(source_name) <= 200 and source_name !~ '[[:cntrl:]]')),
  created_by uuid not null references profiles (user_id),
  created_at timestamptz not null default now(),
  row_count int not null check (row_count between 1 and 1000),
  imported_count int not null check (imported_count between 1 and 1000),
  skipped jsonb not null default '[]'::jsonb,
  preview_hash text not null check (preview_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'committed' check (status in ('committed', 'reversed')),
  reversed_at timestamptz,
  reversed_by uuid references profiles (user_id),
  reverse_reason text check (reverse_reason is null or (length(btrim(reverse_reason)) between 3 and 500)),
  check ((status = 'reversed') = (reversed_at is not null and reversed_by is not null and reverse_reason is not null)),
  check (imported_count <= row_count)
);
alter table import_batches enable row level security;                            -- no policy and no grant: only the functions below touch it
revoke all on import_batches from public, anon, authenticated;

-- A batch is never deleted, and only its reversal fields may change, once.
create function import_batches_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if old.status = 'reversed' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if (to_jsonb(new) - 'status' - 'reversed_at' - 'reversed_by' - 'reverse_reason') is distinct from (to_jsonb(old) - 'status' - 'reversed_at' - 'reversed_by' - 'reverse_reason') then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger import_batches_guard before update or delete on import_batches for each row execute function import_batches_guard();

alter table customers add column import_batch_id uuid references import_batches (id);
create index customers_import_batch on customers (import_batch_id) where import_batch_id is not null;

-- 2. The one place that judges rows ----------------------------------------------------------------------------------------------------------------
-- Used by the preview and by the commit, so they can never disagree. Returns {rows, total, ok, duplicate_existing, duplicate_in_file, invalid, hash}.
create function customer_import_check(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n int; i int; r jsonb; k text; v jsonb; codes text[]; warns text[]; verdict text;
  nm text; ad text; ct text; ph text; em text; nt text; seen jsonb := '{}'::jsonb; first_row int; out jsonb := '[]'::jsonb; norm jsonb;
  c_ok int := 0; c_dx int := 0; c_df int := 0; c_inv int := 0;
  re_all constant text := '[[:cntrl:]]';                                   -- every control character, tab and line break included
  re_odd constant text := '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]';              -- control characters other than tab, line feed and carriage return
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'IMPORT_INVALID' using errcode = 'P0001'; end if;
  n := jsonb_array_length(p_rows);
  if n = 0 then raise exception 'IMPORT_EMPTY' using errcode = 'P0001'; end if;
  if n > 1000 or length(p_rows::text) > 2000000 then raise exception 'IMPORT_TOO_LARGE' using errcode = 'P0001'; end if;
  for i in 0 .. n - 1 loop
    r := p_rows -> i; codes := '{}'; warns := '{}'; norm := null; nm := null; ad := null; ct := null; ph := null; em := null; nt := null;
    if jsonb_typeof(r) <> 'object' then
      codes := array['ROW_INVALID'];
    else
      for k, v in select * from jsonb_each(r) loop
        if k not in ('name', 'billing_address', 'contact_person', 'phone', 'email', 'notes') then codes := array_append(codes, 'UNKNOWN_FIELD');
        elsif jsonb_typeof(v) not in ('string', 'null') then codes := array_append(codes, 'FIELD_TYPE');
        end if;
      end loop;
      if not ('UNKNOWN_FIELD' = any (codes) or 'FIELD_TYPE' = any (codes)) then
        nm := nullif(btrim(coalesce(r ->> 'name', '')), '');
        ad := nullif(btrim(replace(replace(coalesce(r ->> 'billing_address', ''), E'\r\n', E'\n'), E'\r', E'\n')), '');
        ct := nullif(btrim(coalesce(r ->> 'contact_person', '')), '');
        nt := nullif(btrim(replace(replace(coalesce(r ->> 'notes', ''), E'\r\n', E'\n'), E'\r', E'\n')), '');
        if nm is null then codes := array_append(codes, 'NAME_REQUIRED'); end if;
        if ad is null then codes := array_append(codes, 'ADDRESS_REQUIRED'); end if;
        if length(coalesce(nm, '')) > 200 or length(coalesce(ad, '')) > 500 or length(coalesce(ct, '')) > 200 or length(coalesce(r ->> 'phone', '')) > 40
           or length(coalesce(r ->> 'email', '')) > 254 or length(coalesce(nt, '')) > 2000 then codes := array_append(codes, 'TEXT_TOO_LONG'); end if;
        if coalesce(nm, '') ~ re_all or coalesce(ct, '') ~ re_all or coalesce(r ->> 'phone', '') ~ re_all or coalesce(r ->> 'email', '') ~ re_all
           or coalesce(ad, '') ~ re_odd or coalesce(nt, '') ~ re_odd then codes := array_append(codes, 'CONTROL_CHARACTER'); end if;
        if not ('TEXT_TOO_LONG' = any (codes) or 'CONTROL_CHARACTER' = any (codes)) then
          begin ph := normalize_ng_phone(r ->> 'phone'); exception when others then codes := array_append(codes, 'PHONE_INVALID'); end;
          begin em := normalize_email(r ->> 'email'); exception when others then codes := array_append(codes, 'EMAIL_INVALID'); end;
        end if;
      end if;
    end if;
    if cardinality(codes) > 0 then
      verdict := 'invalid'; c_inv := c_inv + 1;
    else
      norm := jsonb_build_object('name', nm, 'billing_address', ad, 'contact_person', ct, 'phone', ph, 'email', em, 'notes', nt);
      if ph is null then warns := array['NO_PHONE']; end if;
      if ph is not null and exists (select 1 from customers where phone = ph) then verdict := 'duplicate_existing'; c_dx := c_dx + 1;
      elsif ph is not null and seen ? ph then
        verdict := 'duplicate_in_file'; c_df := c_df + 1; first_row := (seen ->> ph)::int; codes := array['SAME_AS_ROW_' || first_row];
      else
        verdict := 'ok'; c_ok := c_ok + 1; if ph is not null then seen := seen || jsonb_build_object(ph, i + 1); end if;
      end if;
    end if;
    out := out || jsonb_build_array(jsonb_build_object('row', i + 1, 'verdict', verdict, 'codes', to_jsonb(codes), 'warnings', to_jsonb(warns), 'normalized', norm));
  end loop;
  return jsonb_build_object('rows', out, 'total', n, 'ok', c_ok, 'duplicate_existing', c_dx, 'duplicate_in_file', c_df, 'invalid', c_inv,
    'hash', encode(sha256(convert_to(out::text, 'UTF8')), 'hex'));
end $$;

-- 3. Preview, commit, reverse, list -----------------------------------------------------------------------------------------------------------------
create function preview_customer_import(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform require_full_access();
  perform require_capability('settings.manage');
  return customer_import_check(p_rows);
end $$;

create function commit_customer_import(p_rows jsonb, p_expected_hash text, p_source_name text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare c jsonb; v_src text; v_id uuid := gen_random_uuid(); v_skipped jsonb; v_n int;
begin
  perform require_full_access();
  perform require_capability('settings.manage');
  perform require_fresh_mfa();
  if p_expected_hash is null or p_expected_hash !~ '^[0-9a-f]{64}$' then raise exception 'IMPORT_HASH_INVALID' using errcode = 'P0001'; end if;
  v_src := nullif(btrim(coalesce(p_source_name, '')), '');
  if v_src is not null and (length(v_src) > 200 or v_src ~ '[[:cntrl:]]') then raise exception 'SOURCE_NAME_INVALID' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(7005, 0);                                              -- two imports cannot both pass the duplicate check
  c := customer_import_check(p_rows);
  if c ->> 'hash' <> p_expected_hash then raise exception 'IMPORT_CHANGED' using errcode = 'P0001'; end if;
  if (c ->> 'ok')::int = 0 then raise exception 'NOTHING_TO_IMPORT' using errcode = 'P0001'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('row', x ->> 'row', 'verdict', x ->> 'verdict', 'codes', x -> 'codes') order by (x ->> 'row')::int), '[]'::jsonb)
    into v_skipped from jsonb_array_elements(c -> 'rows') x where x ->> 'verdict' <> 'ok';
  insert into import_batches (id, kind, source_name, created_by, row_count, imported_count, skipped, preview_hash)
    values (v_id, 'customers', v_src, auth.uid(), (c ->> 'total')::int, (c ->> 'ok')::int, v_skipped, p_expected_hash);
  insert into customers (name, billing_address, contact_person, phone, email, notes, created_by, import_batch_id)
    select x -> 'normalized' ->> 'name', x -> 'normalized' ->> 'billing_address', x -> 'normalized' ->> 'contact_person', x -> 'normalized' ->> 'phone',
           x -> 'normalized' ->> 'email', x -> 'normalized' ->> 'notes', auth.uid(), v_id
    from jsonb_array_elements(c -> 'rows') x where x ->> 'verdict' = 'ok' order by (x ->> 'row')::int;
  get diagnostics v_n = row_count;
  perform write_audit('IMPORT_CUSTOMERS', v_id::text, null, jsonb_build_object('rows', (c ->> 'total')::int, 'imported', v_n, 'skipped', (c ->> 'total')::int - v_n, 'source_name', v_src));
  return jsonb_build_object('batch_id', v_id, 'imported', v_n, 'skipped', (c ->> 'total')::int - v_n);
end $$;

create function reverse_customer_import(p_batch_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b import_batches%rowtype; v_reason text := btrim(coalesce(p_reason, '')); v_used int; v_n int;
begin
  perform require_full_access();
  perform require_capability('settings.manage');
  perform require_fresh_mfa();
  if length(v_reason) < 3 or length(v_reason) > 500 or v_reason ~ '[[:cntrl:]]' then raise exception 'REASON_REQUIRED' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(7005, 0);
  select * into b from import_batches where id = p_batch_id for update;
  if not found then raise exception 'IMPORT_NOT_FOUND' using errcode = 'P0001'; end if;
  if b.status = 'reversed' then raise exception 'IMPORT_ALREADY_REVERSED' using errcode = 'P0001'; end if;
  select count(*) into v_used from customers c
    where c.import_batch_id = b.id and (exists (select 1 from documents d where d.customer_id = c.id) or exists (select 1 from payments p where p.customer_id = c.id));
  if v_used > 0 then raise exception 'REVERSAL_BLOCKED % customers already used', v_used using errcode = 'P0001'; end if;
  delete from customers where import_batch_id = b.id;
  get diagnostics v_n = row_count;
  update import_batches set status = 'reversed', reversed_at = now(), reversed_by = auth.uid(), reverse_reason = v_reason where id = b.id;
  perform write_audit('IMPORT_REVERSE', b.id::text, jsonb_build_object('imported', b.imported_count), jsonb_build_object('deleted', v_n, 'reason', v_reason));
  return jsonb_build_object('batch_id', b.id, 'deleted', v_n);
end $$;

create function list_import_batches(p_limit int default 50)
returns table (id uuid, source_name text, created_at timestamptz, row_count int, imported_count int, skipped jsonb, status text, reversed_at timestamptz, reverse_reason text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('settings.manage');
  return query
    select b.id, b.source_name, b.created_at, b.row_count, b.imported_count, b.skipped, b.status, b.reversed_at, b.reverse_reason
    from import_batches b order by b.created_at desc, b.id limit least(greatest(coalesce(p_limit, 50), 1), 200);
end $$;

-- 4. Privileges ------------------------------------------------------------------------------------------------------------------------------------
revoke all on function customer_import_check(jsonb), preview_customer_import(jsonb), commit_customer_import(jsonb, text, text), reverse_customer_import(uuid, text), list_import_batches(int) from public, anon, authenticated;
grant execute on function preview_customer_import(jsonb), commit_customer_import(jsonb, text, text), reverse_customer_import(uuid, text), list_import_batches(int) to authenticated;
