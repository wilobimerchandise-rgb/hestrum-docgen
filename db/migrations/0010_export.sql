-- 0010_export.sql
-- Playbook 9.8 Export My Data (P0, works in every mode) and 10.8 data protection.
--
--   * Owner only (data.export is owner-only) and fresh MFA. NO require_full_access(): an Owner whose subscription has
--     expired must still be able to take their data out. Exporting reads and logs; it never changes business records.
--   * CSV, UTF-8, every text field quoted with doubled quotes, CRLF line ends, a header row always present.
--   * Formula-injection protection: a text value that starts with = + - @ tab or CR gets a leading apostrophe, so a
--     spreadsheet never runs it. Numbers and dates are generated from typed columns and are never altered.
--   * Money is exported as whole kobo (exact), never as a decimal.
--   * Each export is logged in data_exports and in the audit log with actor, time and row count.
--   * The ZIP of every issued PDF is asynchronous: request_pdf_export() queues a job row for the render worker (a later batch).

-- 1. Export log ---------------------------------------------------------------------------------------------------------
create table data_exports (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('customers', 'documents', 'payments', 'adjustments_credit_notes', 'staff_roles', 'audit_summary', 'pdf_zip')),
  requested_by uuid not null references profiles (user_id),
  requested_at timestamptz not null default now(),
  row_count int not null check (row_count >= 0),
  status text not null default 'done' check (status in ('queued', 'processing', 'done', 'failed')),
  completed_at timestamptz,
  storage_path text check (storage_path is null or btrim(storage_path) <> ''),
  check (kind = 'pdf_zip' or status = 'done')
);
create function data_exports_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  -- only the render worker's progress fields may move, and only for a ZIP job
  if (new.id, new.kind, new.requested_by, new.requested_at, new.row_count) is distinct from (old.id, old.kind, old.requested_by, old.requested_at, old.row_count)
     or old.kind <> 'pdf_zip' then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger data_exports_guard before update or delete on data_exports for each row execute function data_exports_guard();
create trigger data_exports_no_truncate before truncate on data_exports for each statement execute function forbid_change();

alter table data_exports enable row level security;
revoke all on data_exports from public, anon, authenticated;
grant select on data_exports to authenticated;
create policy data_exports_read on data_exports for select to authenticated using (is_owner());

-- 2. CSV helpers --------------------------------------------------------------------------------------------------------
-- A text field: NULL becomes an empty field; anything else is quoted, quotes doubled, and neutralised if it could run as a formula.
create function csv_text(p text) returns text language sql immutable as $$
  select case when p is null then ''
    else '"' || replace(case when p ~ '^[=+@\t\r-]' then '''' || p else p end, '"', '""') || '"' end $$;

create function csv_ts(p timestamptz) returns text language sql immutable as $$
  select coalesce(to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '') $$;

-- Header plus rows joined with CRLF. p_rows are already-rendered lines.
create function csv_join(p_header text, p_rows text[]) returns text language sql immutable as $$
  select p_header || E'\r\n' || case when coalesce(cardinality(p_rows), 0) = 0 then '' else array_to_string(p_rows, E'\r\n') || E'\r\n' end $$;

revoke execute on function csv_text(text), csv_ts(timestamptz), csv_join(text, text[]) from public, anon;
grant execute on function csv_text(text), csv_ts(timestamptz), csv_join(text, text[]) to authenticated;

create function require_data_export() returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('data.export');
  perform require_fresh_mfa();
end $$;
revoke execute on function require_data_export() from public, anon, authenticated;

-- 3. The CSV export -----------------------------------------------------------------------------------------------------
-- Returns {id, kind, filename, row_count, csv}.
create function export_csv(p_kind text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_rows text[]; v_csv text; v_id uuid := gen_random_uuid(); v_file text; v_stamp text := to_char(now() at time zone 'Africa/Lagos', 'YYYYMMDD');
begin
  perform require_data_export();
  if p_kind = 'customers' then
    select coalesce(array_agg(csv_text(c.name) || ',' || csv_text(c.billing_address) || ',' || csv_text(c.contact_person) || ',' || csv_text(c.phone) || ','
                              || csv_text(c.email) || ',' || csv_text(c.notes) || ',' || csv_ts(c.created_at) order by c.created_at, c.id), '{}')
      into v_rows from customers c;
    v_csv := csv_join('name,billing_address,contact_person,phone,email,notes,created_at', v_rows);
  elsif p_kind = 'documents' then
    select coalesce(array_agg(csv_text(d.number) || ',' || csv_text(d.doc_type) || ',' || csv_text(d.status) || ',' || csv_text(c.name) || ','
        || coalesce(d.issue_date::text, '') || ',' || coalesce(d.due_date::text, '') || ',' || coalesce(d.subtotal_kobo::text, '') || ','
        || coalesce(d.discount_kobo::text, '') || ',' || coalesce(d.base_kobo::text, '') || ',' || d.vat_enabled::text || ',' || coalesce(d.vat_kobo::text, '') || ','
        || coalesce(d.total_kobo::text, '') || ',' || csv_text(src.number) || ',' || csv_text(cr.full_name) || ',' || csv_text(ib.full_name) || ',' || csv_ts(d.issued_at)
        order by d.chain_seq), '{}')
      into v_rows
      from documents d join customers c on c.id = d.customer_id
      left join documents src on src.id = d.source_document_id
      left join profiles cr on cr.user_id = d.created_by
      left join profiles ib on ib.user_id = d.issued_by
      where d.number is not null;
    v_csv := csv_join('number,type,status,customer,issue_date,due_date,subtotal_kobo,discount_kobo,amount_before_vat_kobo,vat_enabled,vat_kobo,total_kobo,source_number,created_by,issued_by,issued_at', v_rows);
  elsif p_kind = 'payments' then
    select coalesce(array_agg(csv_ts(p.recorded_at) || ',' || p.paid_on::text || ',' || csv_text(p.method) || ',' || csv_text(p.reference) || ',' || p.amount_kobo::text || ','
        || csv_text(p.status) || ',' || csv_text(c.name) || ',' || csv_text(inv.number) || ',' || coalesce(a.cash_kobo::text, '') || ',' || coalesce(a.wht_kobo::text, '') || ','
        || csv_text(w.reference) || ',' || csv_text(rc.number) || ',' || csv_ts(p.confirmed_at) || ',' || csv_text(rv.reason)
        order by p.recorded_at, p.id, inv.number), '{}')
      into v_rows
      from payments p join customers c on c.id = p.customer_id
      left join payment_allocations a on a.payment_id = p.id
      left join documents inv on inv.id = a.invoice_id
      left join wht_credit_notes w on w.allocation_id = a.id
      left join documents rc on rc.payment_id = p.id
      left join payment_reversals rv on rv.payment_id = p.id;
    v_csv := csv_join('recorded_at,paid_on,method,reference,payment_amount_kobo,status,customer,invoice_number,allocated_cash_kobo,allocated_wht_kobo,wht_credit_note_reference,receipt_number,confirmed_at,reversal_reason', v_rows);
  elsif p_kind = 'adjustments_credit_notes' then
    select coalesce(array_agg(x.line order by x.sort_at, x.sort_key), '{}') into v_rows from (
      select a.created_at as sort_at, a.id::text as sort_key,
             csv_text('adjustment') || ',' || csv_text(null) || ',' || csv_text(inv.number) || ',' || a.amount_kobo::text || ',,' || csv_text(a.reason) || ',' || csv_text(pr.full_name) || ',' || csv_ts(a.created_at) as line
        from payment_adjustments a join documents inv on inv.id = a.invoice_id left join profiles pr on pr.user_id = a.created_by
      union all
      select cn.issued_at, cn.id::text,
             csv_text('credit_note') || ',' || csv_text(cn.number) || ',' || csv_text(inv.number) || ',' || coalesce(cn.total_kobo::text, '') || ',' || coalesce(cn.vat_kobo::text, '') || ','
               || csv_text(req.reason) || ',' || csv_text(pr.full_name) || ',' || csv_ts(cn.issued_at)
        from documents cn join documents inv on inv.id = cn.source_document_id
        left join credit_note_requests req on req.document_id = cn.id left join profiles pr on pr.user_id = cn.issued_by
        where cn.doc_type = 'credit_note' and cn.number is not null) x;
    v_csv := csv_join('kind,credit_note_number,invoice_number,amount_kobo,vat_kobo,reason,by,at', v_rows);
  elsif p_kind = 'staff_roles' then
    select coalesce(array_agg(csv_text(p.full_name) || ',' || csv_text(coalesce(r.name, p.role)) || ',' || p.active::text || ',' || csv_text(
        coalesce((select string_agg(rc.capability || coalesce('=' || rc.cap_kobo::text, ''), ';' order by rc.capability) from role_capabilities rc where rc.role_id = p.role_id),
                 case when r.is_owner then 'ALL (Owner)' end)) || ',' || csv_ts(p.created_at) order by p.created_at, p.user_id), '{}')
      into v_rows from profiles p left join roles r on r.id = p.role_id;
    v_csv := csv_join('name,role,active,capabilities,created_at', v_rows);
  elsif p_kind = 'audit_summary' then
    select coalesce(array_agg(csv_text(action) || ',' || n::text || ',' || csv_ts(first_at) || ',' || csv_ts(last_at) order by action), '{}')
      into v_rows from (select action, count(*) as n, min(created_at) as first_at, max(created_at) as last_at from audit_log group by action) s;
    v_csv := csv_join('action,count,first_at,last_at', v_rows);
  else
    raise exception 'EXPORT_KIND_INVALID' using errcode = 'P0001';
  end if;
  v_file := 'hestrum-' || replace(p_kind, '_', '-') || '-' || v_stamp || '.csv';
  insert into data_exports (id, kind, requested_by, row_count) values (v_id, p_kind, auth.uid(), coalesce(cardinality(v_rows), 0));
  perform write_audit('DATA_EXPORT', v_id::text, null, jsonb_build_object('kind', p_kind, 'row_count', coalesce(cardinality(v_rows), 0)));
  return jsonb_build_object('id', v_id, 'kind', p_kind, 'filename', v_file, 'row_count', coalesce(cardinality(v_rows), 0), 'csv', v_csv);
end $$;

-- 4. The asynchronous ZIP of every issued PDF: queue the job; the render worker (later batch) fills it in -----------------
create function request_pdf_export() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid := gen_random_uuid(); v_n int;
begin
  perform require_data_export();
  if exists (select 1 from data_exports where kind = 'pdf_zip' and status in ('queued', 'processing')) then
    raise exception 'EXPORT_ALREADY_RUNNING' using errcode = 'P0001';
  end if;
  select count(*) into v_n from documents where number is not null;
  insert into data_exports (id, kind, requested_by, row_count, status) values (v_id, 'pdf_zip', auth.uid(), v_n, 'queued');
  perform write_audit('DATA_EXPORT', v_id::text, null, jsonb_build_object('kind', 'pdf_zip', 'row_count', v_n));
  return jsonb_build_object('id', v_id, 'status', 'queued', 'row_count', v_n);
end $$;

create function list_exports(p_limit int default 50) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform require_data_export();
  if p_limit is null or p_limit < 1 or p_limit > 200 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  return coalesce((select jsonb_agg(to_jsonb(e) - 'storage_path' order by e.requested_at desc, e.id)
                     from (select * from data_exports order by requested_at desc, id limit p_limit) e), '[]'::jsonb);
end $$;

revoke all on function export_csv(text), request_pdf_export(), list_exports(int) from public, anon;
grant execute on function export_csv(text), request_pdf_export(), list_exports(int) to authenticated;
