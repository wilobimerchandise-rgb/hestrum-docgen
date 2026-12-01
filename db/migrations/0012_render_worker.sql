-- 0012_render_worker.sql
-- Playbook 7.3 (issue, then a derived PDF), 10.5 storage path integrity, Stuck job alerts, 12.x re-render.
--
-- The PDF worker is a separate process. It gets a dedicated least-privilege database role, `render_worker`, that can call
-- exactly three functions and touch no table:
--     render_claim_job()   take the next job (lease of 5 minutes), receive the frozen snapshot to draw
--     render_complete()    record the finished PDF
--     render_fail()        record a failure, retry with backoff, alert after the last attempt
--   * A job is leased with FOR UPDATE SKIP LOCKED: two workers never draw the same document at once. A crashed worker's lease
--     expires and the job is claimed again. After 5 attempts it is marked failed and the Owner is alerted once.
--   * The worker must send back the snapshot hash it drew. A different hash means it drew stale content: refused.
--   * The storage path must be pdf/<this document's id>/<file>.pdf, so one document's link can never point at another's file.
--   * The FIRST successful render of a document is recorded as its PDF (document_pdfs, which unlocks sharing) with its own hash.
--     Every later render is its own row, never overwriting, and is verified against the first by page count and extracted-text
--     hash (the PDF bytes differ on purpose: the engine embeds timestamps). A mismatch alerts the Owner.
--   * Staff see "Preparing PDF…", "ready" or "failed" through document_pdf_status().

create role render_worker nologin;
grant usage on schema auth to render_worker;

-- 1. Jobs: leases, open-job uniqueness, re-render reason ------------------------------------------------------------------------
alter table render_jobs drop constraint render_jobs_document_id_reason_key;
alter table render_jobs drop constraint render_jobs_reason_check;
alter table render_jobs add constraint render_jobs_reason_check check (reason in ('issue', 'rerender'));
alter table render_jobs add column locked_until timestamptz;
alter table render_jobs add column alerted_at timestamptz;
alter table render_jobs add constraint render_jobs_attempts_check check (attempts >= 0);
create unique index render_jobs_one_open on render_jobs (document_id, reason) where status in ('queued', 'running');
create unique index render_jobs_one_issue on render_jobs (document_id) where reason = 'issue';

-- 2. Every render, insert-only ---------------------------------------------------------------------------------------------------
create table document_renders (
  id bigint generated always as identity primary key,
  document_id uuid not null references documents (id),
  job_id bigint not null references render_jobs (id),
  attempt int not null check (attempt >= 1),
  snapshot_hash text not null check (snapshot_hash ~ '^[0-9a-f]{64}$'),
  storage_path text not null,
  page_count int not null check (page_count >= 1),
  pdf_sha256 text not null check (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  text_sha256 text not null check (text_sha256 ~ '^[0-9a-f]{64}$'),
  is_first boolean not null,
  verified boolean not null,
  created_at timestamptz not null default now(),
  check (is_first = false or verified = true),
  check (storage_path ~ '^pdf/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9._-]{1,100}\.pdf$'),
  check (split_part(storage_path, '/', 2) = document_id::text)
);
create unique index document_renders_one_first on document_renders (document_id) where is_first;
create index document_renders_doc_idx on document_renders (document_id, id);
create trigger document_renders_insert_only before update or delete on document_renders for each row execute function forbid_change();
create trigger document_renders_no_truncate before truncate on document_renders for each statement execute function forbid_change();

alter table document_renders enable row level security;
revoke all on document_renders from public, anon, authenticated;
grant select on document_renders to authenticated;
create policy document_renders_read on document_renders for select to authenticated using (is_owner());

-- 3. Two more alert kinds ----------------------------------------------------------------------------------------------------------
alter table owner_alerts drop constraint owner_alerts_kind_check;
alter table owner_alerts add constraint owner_alerts_kind_check
  check (kind in ('BANK_CHANGE_REQUESTED', 'BANK_CHANGE_ACTIVATED', 'RENDER_STUCK', 'RENDER_MISMATCH'));

-- 4. Claim ------------------------------------------------------------------------------------------------------------------------
-- Returns null when nothing is due, otherwise {job_id, attempt, reason, lease_until, document:{id, type, status, number}, snapshot_hash, snapshot}.
create function render_claim_job() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare j render_jobs%rowtype; d documents%rowtype; v_attempts int; v_i int := 0;
begin
  loop
    v_i := v_i + 1;
    exit when v_i > 20;
    select * into j from render_jobs
      where (status = 'queued' and run_after <= now()) or (status = 'running' and locked_until <= now())
      order by run_after, id limit 1 for update skip locked;
    if not found then return null; end if;
    if j.attempts >= 5 then
      -- A worker died on its last attempt: the job is over.
      update render_jobs set status = 'failed', last_error = coalesce(last_error, 'LEASE_EXPIRED_AFTER_LAST_ATTEMPT'), locked_until = null, updated_at = now() where id = j.id;
      perform render_alert_once(j.id);
      continue;
    end if;
    v_attempts := j.attempts + 1;
    update render_jobs set status = 'running', attempts = v_attempts, locked_until = now() + interval '5 minutes', updated_at = now() where id = j.id;
    select * into d from documents where id = j.document_id;
    return jsonb_build_object('job_id', j.id, 'attempt', v_attempts, 'reason', j.reason, 'lease_until', now() + interval '5 minutes',
      'document', jsonb_build_object('id', d.id, 'type', d.doc_type, 'status', d.status, 'number', d.number),
      'snapshot_hash', d.snapshot_hash, 'snapshot', d.snapshot);
  end loop;
  return null;
end $$;

-- 5. Alert once per job ------------------------------------------------------------------------------------------------------------
create function render_alert_once(p_job_id bigint) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare j render_jobs%rowtype; d documents%rowtype;
begin
  select * into j from render_jobs where id = p_job_id for update;
  if not found or j.alerted_at is not null then return; end if;
  select * into d from documents where id = j.document_id;
  update render_jobs set alerted_at = now() where id = j.id;
  insert into owner_alerts (kind, payload) values ('RENDER_STUCK',
    jsonb_build_object('job_id', j.id, 'document_id', d.id, 'document_number', d.number, 'status', j.status, 'attempts', j.attempts, 'last_error', j.last_error));
end $$;
revoke execute on function render_alert_once(bigint) from public, anon, authenticated;

-- 6. Complete ----------------------------------------------------------------------------------------------------------------------
create function render_complete(p_job_id bigint, p_attempt int, p_snapshot_hash text, p_storage_path text, p_page_count int, p_pdf_sha256 text, p_text_sha256 text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare j render_jobs%rowtype; d documents%rowtype; first_r document_renders%rowtype; v_first boolean; v_ok boolean;
begin
  select * into j from render_jobs where id = p_job_id for update;
  if not found then raise exception 'JOB_NOT_FOUND' using errcode = 'P0001'; end if;
  if j.status <> 'running' or j.attempts <> p_attempt then raise exception 'JOB_SUPERSEDED' using errcode = 'P0001'; end if;
  select * into d from documents where id = j.document_id;
  if p_snapshot_hash is distinct from d.snapshot_hash then raise exception 'RENDER_STALE' using errcode = 'P0001'; end if;
  if p_page_count is null or p_page_count < 1 then raise exception 'RENDER_INVALID' using errcode = 'P0001'; end if;
  if p_storage_path is null or p_storage_path !~ ('^pdf/' || d.id::text || '/[A-Za-z0-9._-]{1,100}\.pdf$') then raise exception 'STORAGE_PATH_INVALID' using errcode = 'P0001'; end if;
  if p_pdf_sha256 is null or p_pdf_sha256 !~ '^[0-9a-f]{64}$' or p_text_sha256 is null or p_text_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'RENDER_INVALID' using errcode = 'P0001';
  end if;
  perform 1 from documents where id = d.id for update;                         -- two completions for one document are serialised
  select * into first_r from document_renders where document_id = d.id and is_first;
  v_first := not found;
  v_ok := v_first or (first_r.page_count = p_page_count and first_r.text_sha256 = p_text_sha256);
  insert into document_renders (document_id, job_id, attempt, snapshot_hash, storage_path, page_count, pdf_sha256, text_sha256, is_first, verified)
    values (d.id, j.id, p_attempt, p_snapshot_hash, p_storage_path, p_page_count, p_pdf_sha256, p_text_sha256, v_first, v_ok);
  if v_first then
    insert into document_pdfs (document_id, storage_path, page_count) values (d.id, p_storage_path, p_page_count);
  end if;
  update render_jobs set status = 'done', locked_until = null, last_error = null, updated_at = now() where id = j.id;
  if not v_ok then
    insert into owner_alerts (kind, payload) values ('RENDER_MISMATCH',
      jsonb_build_object('document_id', d.id, 'document_number', d.number, 'job_id', j.id, 'first_pages', first_r.page_count, 'new_pages', p_page_count));
  end if;
  return jsonb_build_object('first', v_first, 'verified', v_ok);
end $$;

-- 7. Fail --------------------------------------------------------------------------------------------------------------------------
-- Backoff 30s, 60s, 120s, 240s; the 5th failure ends the job and alerts the Owner once. Returns {status, retry_at}.
create function render_fail(p_job_id bigint, p_attempt int, p_error text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare j render_jobs%rowtype; v_err text; v_retry timestamptz;
begin
  select * into j from render_jobs where id = p_job_id for update;
  if not found then raise exception 'JOB_NOT_FOUND' using errcode = 'P0001'; end if;
  if j.status <> 'running' or j.attempts <> p_attempt then raise exception 'JOB_SUPERSEDED' using errcode = 'P0001'; end if;
  v_err := left(btrim(coalesce(p_error, 'UNKNOWN')), 500);
  if v_err = '' then v_err := 'UNKNOWN'; end if;
  if j.attempts >= 5 then
    update render_jobs set status = 'failed', last_error = v_err, locked_until = null, updated_at = now() where id = j.id;
    perform render_alert_once(j.id);
    return jsonb_build_object('status', 'failed', 'retry_at', null);
  end if;
  v_retry := now() + make_interval(secs => 30 * power(2, j.attempts - 1));
  update render_jobs set status = 'queued', last_error = v_err, run_after = v_retry, locked_until = null, updated_at = now() where id = j.id;
  return jsonb_build_object('status', 'queued', 'retry_at', v_retry);
end $$;

-- 8. Stuck check (scheduled): anything queued or running for more than 15 minutes alerts once ------------------------------------------
create function render_check_stuck() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare r record; n int := 0;
begin
  for r in select id from render_jobs where status in ('queued', 'running', 'failed') and alerted_at is null and created_at < now() - interval '15 minutes' order by id loop
    perform render_alert_once(r.id); n := n + 1;
  end loop;
  return n;
end $$;

-- 9. Re-render (Owner): a new job for an issued document ---------------------------------------------------------------------------------
create function request_rerender(p_document_id uuid) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; v_id bigint;
begin
  perform require_full_access();
  if not is_owner() then raise exception 'CAPABILITY_DENIED owner' using errcode = '42501'; end if;
  select * into d from documents where id = p_document_id;
  if not found or d.number is null then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if exists (select 1 from render_jobs where document_id = d.id and status in ('queued', 'running')) then raise exception 'RERENDER_ALREADY_QUEUED' using errcode = 'P0001'; end if;
  if not exists (select 1 from document_renders where document_id = d.id and is_first) then raise exception 'NO_FIRST_RENDER' using errcode = 'P0001'; end if;
  insert into render_jobs (document_id, reason) values (d.id, 'rerender') returning id into v_id;
  perform write_audit('RERENDER_REQUESTED', d.id::text, null, jsonb_build_object('job_id', v_id, 'document_number', d.number));
  return v_id;
end $$;

-- 10. What staff see ---------------------------------------------------------------------------------------------------------------------
-- {state: 'preparing' | 'ready' | 'failed', ready: bool, attempts}. The document's PDF stays 'ready' during a later re-render.
create function document_pdf_status(p_document_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare j render_jobs%rowtype; v_ready boolean;
begin
  if auth.uid() is null or not can_read_document(p_document_id) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  v_ready := exists (select 1 from document_pdfs where document_id = p_document_id);
  select * into j from render_jobs where document_id = p_document_id order by id desc limit 1;
  return jsonb_build_object('ready', v_ready, 'attempts', coalesce(j.attempts, 0),
    'state', case when v_ready then 'ready' when j.id is null then 'preparing' when j.status = 'failed' then 'failed' else 'preparing' end);
end $$;

-- 11. Privileges: the worker role can call three functions and nothing else --------------------------------------------------------------
revoke all on function render_claim_job(), render_complete(bigint, int, text, text, int, text, text), render_fail(bigint, int, text), render_check_stuck() from public, anon, authenticated;
grant execute on function render_claim_job(), render_complete(bigint, int, text, text, int, text, text), render_fail(bigint, int, text), render_check_stuck() to render_worker;
revoke all on function request_rerender(uuid), document_pdf_status(uuid) from public, anon;
grant execute on function request_rerender(uuid), document_pdf_status(uuid) to authenticated;
