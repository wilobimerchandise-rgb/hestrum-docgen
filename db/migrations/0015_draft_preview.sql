-- 0015_draft_preview.sql
-- Playbook 7.4 and the action table in 7.x: "Preview PDF" renders a DRAFT through the same worker and template as the issued PDF, watermarked DRAFT,
-- with no number. The link expires in 10 minutes. It is rate-limited. Nothing here touches the number counters, the snapshot chain or documents.
--
-- Scope (disclosed): quotations and invoices. A waybill preview is not built (its snapshot is assembled in the waybill issue function).
--
-- How it runs:
--   staff  : request_preview(doc) -> job id; preview_status(job); preview_storage_path(job) (the edge function signs it, 10 minutes at most).
--   worker : preview_claim_job() gets the draft content as a DRAFT-marked snapshot; preview_complete / preview_fail; preview_sweep() lists
--            files to delete once a preview has expired.

create table preview_jobs (
  id bigint generated always as identity primary key,
  document_id uuid not null references documents (id),
  requested_by uuid not null references profiles (user_id),
  requested_at timestamptz not null default now(),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'expired')),
  attempts int not null default 0 check (attempts between 0 and 3),
  run_after timestamptz not null default now(),
  locked_until timestamptz,
  rendered_updated_at timestamptz,
  storage_path text,
  page_count int check (page_count is null or page_count between 1 and 200),
  last_error text check (last_error is null or length(last_error) <= 500),
  completed_at timestamptz,
  expires_at timestamptz,
  swept_at timestamptz,
  check ((status = 'done') = (storage_path is not null and completed_at is not null and expires_at is not null) or status in ('expired', 'failed'))
);
create index preview_jobs_user_idx on preview_jobs (requested_by, requested_at desc);
create index preview_jobs_open_idx on preview_jobs (status, run_after) where status in ('queued', 'running');
create unique index preview_jobs_one_open on preview_jobs (document_id, requested_by) where status in ('queued', 'running');
create function preview_jobs_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if (new.id, new.document_id, new.requested_by, new.requested_at) is distinct from (old.id, old.document_id, old.requested_by, old.requested_at) then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger preview_jobs_guard before update or delete on preview_jobs for each row execute function preview_jobs_guard();
create trigger preview_jobs_no_truncate before truncate on preview_jobs for each statement execute function forbid_change();

alter table preview_jobs enable row level security;
revoke all on preview_jobs from public, anon, authenticated;                                                         -- staff use the RPCs only

-- 1. The draft as the template will see it ----------------------------------------------------------------------------------
-- Same shape as an issued snapshot, with no number and no dates, plus preview/watermark markers. Internal: nobody calls it directly.
create function preview_payload(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; s business_settings%rowtype; c customers%rowtype; v_calc jsonb; v_lines jsonb; v_creator text;
begin
  select * into d from documents where id = p_id;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into s from business_settings;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  select * into c from customers where id = d.customer_id;
  if not found then raise exception 'CUSTOMER_MISSING' using errcode = 'P0001'; end if;
  v_calc := doc_compute(d.id);
  select jsonb_agg(jsonb_build_object('sn', t.ord, 'description', l.description, 'qty_milli', l.qty_milli::text,
                                      'unit_kobo', l.unit_kobo::text, 'line_total', t.val) order by t.ord)
    into v_lines
  from jsonb_array_elements_text(v_calc -> 'line_totals') with ordinality as t(val, ord)
  join (select dl.description, dl.qty_milli, dl.unit_kobo, row_number() over (order by dl.position) as rn
        from document_lines dl where dl.document_id = d.id) l on l.rn = t.ord;
  select p.full_name into v_creator from profiles p where p.user_id = d.created_by;
  return jsonb_build_object(
    'version', 1, 'preview', true, 'watermark', 'DRAFT',
    'document', jsonb_build_object('type', d.doc_type, 'number', null, 'issue_date', null, 'due_date', null,
      'valid_until', d.valid_until, 'payment_terms_days', d.payment_terms_days, 'po_reference', d.po_reference, 'notes', d.notes,
      'source_document_id', d.source_document_id),
    'business', jsonb_build_object('name', s.business_name, 'address', s.address, 'phone', s.phone, 'email', s.email,
      'registration_number', s.registration_number, 'tin', s.tin),
    'bank', jsonb_build_object('bank_name', s.bank_name, 'account_name', s.account_name, 'account_number', s.account_number),
    'customer', jsonb_build_object('id', c.id, 'name', c.name, 'billing_address', c.billing_address,
      'contact_person', c.contact_person, 'phone', c.phone, 'email', c.email),
    'creator_name', v_creator, 'approved_by_name', null,
    'vat', jsonb_build_object('enabled', d.vat_enabled, 'rate_bp', case when d.vat_enabled then s.vat_rate_bp else null end, 'amount', v_calc ->> 'vat'),
    'lines', v_lines,
    'totals', jsonb_build_object('subtotal', v_calc ->> 'subtotal', 'discount', v_calc ->> 'discount', 'base', v_calc ->> 'base',
      'vat', v_calc ->> 'vat', 'total', v_calc ->> 'total'),
    'calc_version', 1);
end $$;
revoke all on function preview_payload(uuid) from public, anon, authenticated;

-- 2. Staff side ------------------------------------------------------------------------------------------------------------
-- At most 6 requests per person per rolling minute (so a stuck button cannot flood the worker). One open job per draft per person:
-- asking again while one is queued returns that job.
create function request_preview(p_document_id uuid) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; v_id bigint;
begin
  perform require_full_access();
  perform require_capability('draft.create_own');
  if not can_read_document(p_document_id) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into d from documents where id = p_document_id;
  if d.status not in ('draft', 'pending_approval') then raise exception 'PREVIEW_NOT_DRAFT' using errcode = 'P0001'; end if;
  if d.doc_type not in ('quotation', 'invoice') then raise exception 'PREVIEW_NOT_SUPPORTED' using errcode = 'P0001'; end if;
  if not exists (select 1 from document_lines where document_id = d.id) then raise exception 'PREVIEW_NEEDS_LINES' using errcode = 'P0001'; end if;
  select id into v_id from preview_jobs where document_id = d.id and requested_by = auth.uid() and status in ('queued', 'running');
  if found then return v_id; end if;
  if (select count(*) from preview_jobs where requested_by = auth.uid() and requested_at > now() - interval '1 minute') >= 6 then
    raise exception 'PREVIEW_RATE_LIMITED' using errcode = 'P0001';
  end if;
  insert into preview_jobs (document_id, requested_by) values (d.id, auth.uid()) returning id into v_id;
  return v_id;
end $$;

-- {state: preparing | ready | failed | expired, stale, expires_at, attempts}. `stale` means the draft changed after the preview was drawn.
create function preview_status(p_job_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare j preview_jobs%rowtype; d documents%rowtype; v_state text;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  select * into j from preview_jobs where id = p_job_id;
  if not found or not (is_owner() or j.requested_by = auth.uid()) then raise exception 'PREVIEW_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into d from documents where id = j.document_id;
  v_state := case when j.status = 'done' and j.expires_at > now() then 'ready' when j.status in ('done', 'expired') then 'expired'
                  when j.status = 'failed' then 'failed' else 'preparing' end;
  return jsonb_build_object('job_id', j.id, 'state', v_state, 'attempts', j.attempts, 'expires_at', case when v_state = 'ready' then j.expires_at end,
    'stale', j.rendered_updated_at is not null and (d.updated_at > j.rendered_updated_at or d.status not in ('draft', 'pending_approval')));
end $$;

-- For the edge function: the file to sign, only while the preview is alive. The URL it signs must not outlive expires_at.
create function preview_storage_path(p_job_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare j preview_jobs%rowtype;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  select * into j from preview_jobs where id = p_job_id;
  if not found or not (is_owner() or j.requested_by = auth.uid()) then raise exception 'PREVIEW_NOT_FOUND' using errcode = 'P0001'; end if;
  if j.status <> 'done' or j.expires_at <= now() then raise exception 'PREVIEW_NOT_READY' using errcode = 'P0001'; end if;
  return jsonb_build_object('storage_path', j.storage_path, 'expires_at', j.expires_at);
end $$;

-- 3. Worker side -----------------------------------------------------------------------------------------------------------
-- Lease 5 minutes, 3 attempts, retry after 15 seconds. A job nobody picked up for 10 minutes is dropped (the person has long moved on).
create function preview_claim_job() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare j preview_jobs%rowtype; d documents%rowtype; v_i int := 0;
begin
  update preview_jobs set status = 'expired', locked_until = null where status = 'queued' and requested_at < now() - interval '10 minutes';
  loop
    v_i := v_i + 1;
    exit when v_i > 20;
    select * into j from preview_jobs
      where (status = 'queued' and run_after <= now()) or (status = 'running' and locked_until <= now())
      order by run_after, id limit 1 for update skip locked;
    if not found then return null; end if;
    if j.attempts >= 3 then
      update preview_jobs set status = 'failed', last_error = coalesce(last_error, 'LEASE_EXPIRED_AFTER_LAST_ATTEMPT'), locked_until = null where id = j.id;
      continue;
    end if;
    select * into d from documents where id = j.document_id;
    if d.status not in ('draft', 'pending_approval') then
      update preview_jobs set status = 'failed', last_error = 'DOCUMENT_NO_LONGER_DRAFT', locked_until = null where id = j.id;
      continue;
    end if;
    begin
      update preview_jobs set status = 'running', attempts = j.attempts + 1, locked_until = now() + interval '5 minutes', rendered_updated_at = d.updated_at where id = j.id;
      return jsonb_build_object('job_id', j.id, 'attempt', j.attempts + 1, 'document_id', d.id, 'payload', preview_payload(d.id));
    exception when others then
      update preview_jobs set status = 'failed', last_error = left(sqlerrm, 500), locked_until = null where id = j.id;   -- the draft cannot be drawn (for example no customer)
    end;
  end loop;
  return null;
end $$;

create function preview_complete(p_job_id bigint, p_attempt int, p_storage_path text, p_page_count int) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare j preview_jobs%rowtype;
begin
  select * into j from preview_jobs where id = p_job_id for update;
  if not found then raise exception 'PREVIEW_NOT_FOUND' using errcode = 'P0001'; end if;
  if j.status <> 'running' or j.attempts <> p_attempt then raise exception 'PREVIEW_LEASE_LOST' using errcode = 'P0001'; end if;
  if p_storage_path is distinct from ('preview/' || j.document_id::text || '/' || j.id::text || '.pdf') then raise exception 'STORAGE_PATH_INVALID' using errcode = 'P0001'; end if;
  if p_page_count is null or p_page_count < 1 or p_page_count > 200 then raise exception 'PAGE_COUNT_INVALID' using errcode = 'P0001'; end if;
  update preview_jobs set status = 'done', storage_path = p_storage_path, page_count = p_page_count, locked_until = null, last_error = null,
    completed_at = now(), expires_at = now() + interval '10 minutes' where id = j.id;
end $$;

create function preview_fail(p_job_id bigint, p_attempt int, p_error text) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare j preview_jobs%rowtype; v_final boolean;
begin
  select * into j from preview_jobs where id = p_job_id for update;
  if not found then raise exception 'PREVIEW_NOT_FOUND' using errcode = 'P0001'; end if;
  if j.status <> 'running' or j.attempts <> p_attempt then raise exception 'PREVIEW_LEASE_LOST' using errcode = 'P0001'; end if;
  v_final := j.attempts >= 3;
  update preview_jobs set status = case when v_final then 'failed' else 'queued' end, locked_until = null,
    run_after = case when v_final then run_after else now() + interval '15 seconds' end,
    last_error = left(coalesce(nullif(btrim(p_error), ''), 'RENDER_FAILED'), 500) where id = j.id;
  return case when v_final then 'failed' else 'queued' end;
end $$;

-- Files to delete: every finished preview past its time, once. The worker deletes them from storage, then they are never listed again.
create function preview_sweep() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_paths jsonb;
begin
  with due as (
    update preview_jobs set status = 'expired', swept_at = now()
    where storage_path is not null and swept_at is null and (status = 'done' and expires_at <= now() or status = 'expired')
    returning storage_path)
  select coalesce(jsonb_agg(storage_path order by storage_path), '[]'::jsonb) into v_paths from due;
  return v_paths;
end $$;

-- 4. Privileges ----------------------------------------------------------------------------------------------------------------
revoke all on function request_preview(uuid), preview_status(bigint), preview_storage_path(bigint) from public, anon;
grant execute on function request_preview(uuid), preview_status(bigint), preview_storage_path(bigint) to authenticated;
revoke all on function preview_claim_job(), preview_complete(bigint, int, text, int), preview_fail(bigint, int, text), preview_sweep() from public, anon, authenticated;
grant execute on function preview_claim_job(), preview_complete(bigint, int, text, int), preview_fail(bigint, int, text), preview_sweep() to render_worker;
