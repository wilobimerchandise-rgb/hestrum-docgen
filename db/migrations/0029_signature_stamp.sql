-- 0029_signature_stamp.sql
-- Playbook 11.11 (signature, auto-stamp and document authorisation), delivery step 1: the migration and the RPCs.
-- Run after 0028. This migration holds the DATA and the RULES for the signature. Not in this migration, by design:
--   * the image cleaning itself (step 2, runs in the worker container, ADR-004),
--   * the stamp text, its fit rule and the Business Name length block (step 3: the playbook says the measured maximum is recorded by the build),
--   * writing the authorisation data into each issued snapshot and drawing the block in the PDFs (step 4).
--
-- How a signature change flows (Playbook 11.11, settings rules and cleaning pipeline):
--   1. The Owner asks to upload: prepare_signature_upload(). Owner only (settings.manage), full access, FRESH MFA. A ticket is written; it is
--      valid for 10 minutes. (The short-lived signed upload address itself is made by a server function later; it is only handed out after this call.)
--   2. The worker cleans the file and reports the outcome on the ticket: signature_ticket_cleaned() or signature_ticket_rejected(). The browser can
--      never name a hash or a path: the result a save uses is the one the worker recorded.
--   3. The Owner confirms the preview: save_signature(ticket). Fresh MFA again. A new insert-only version row is written, the single settings row
--      points at it, one audit row records the old and new version IDs and hashes, and an alert goes to the Owner (a swapped signature is a fraud route).
--   4. The worker deletes the temporary upload (on success, on failure and when 10 minutes pass) and marks it: signature_ticket_temp_deleted().
-- Versions are never deleted or changed, so old documents keep rendering. Remove and Replace only move the pointer.

-- 1. Versions: insert-only --------------------------------------------------------------------------------------------
create table signature_versions (
  id uuid primary key default gen_random_uuid(),
  sha256 text not null unique check (sha256 ~ '^[0-9a-f]{64}$'),
  path text not null check (path = 'signatures/' || sha256 || '.png'),
  width integer not null check (width between 1 and 900),
  height integer not null check (height between 1 and 5000),
  created_by uuid not null references profiles (user_id),
  created_at timestamptz not null default now()
);
create trigger signature_versions_insert_only before update or delete on signature_versions
  for each row execute function forbid_change();
create trigger signature_versions_no_truncate before truncate on signature_versions
  for each statement execute function forbid_change();

-- 2. The single settings row: current version and the two toggles ------------------------------------------------------
create table signature_settings (
  singleton boolean primary key default true check (singleton),
  current_version_id uuid references signature_versions (id),
  show_signature boolean not null default true,
  show_stamp boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid references profiles (user_id)
);
insert into signature_settings default values;
create trigger signature_settings_no_delete before delete on signature_settings
  for each row execute function forbid_change();
create trigger signature_settings_no_truncate before truncate on signature_settings
  for each statement execute function forbid_change();

-- 3. Upload tickets -----------------------------------------------------------------------------------------------------
create table signature_tickets (
  id uuid primary key,
  requested_by uuid not null references profiles (user_id),
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null,
  upload_path text not null,
  status text not null default 'waiting' check (status in ('waiting', 'cleaned', 'rejected', 'saved')),
  result_sha256 text check (result_sha256 ~ '^[0-9a-f]{64}$'),
  result_width integer check (result_width between 1 and 900),
  result_height integer check (result_height between 1 and 5000),
  reject_code text check (reject_code ~ '^[A-Z][A-Z0-9_]{2,39}$'),
  cleaned_at timestamptz,
  saved_at timestamptz,
  temp_deleted_at timestamptz,
  check (expires_at = requested_at + interval '10 minutes'),
  check (upload_path = 'signature-tmp/' || id::text),
  check ((status in ('cleaned', 'saved')) = (result_sha256 is not null and result_width is not null and result_height is not null)),
  check ((status = 'rejected') = (reject_code is not null)),
  check ((status = 'saved') = (saved_at is not null))
);
create index signature_tickets_open on signature_tickets (requested_at) where temp_deleted_at is null;

-- A ticket only moves forward: waiting -> cleaned or rejected, cleaned -> saved. The temporary-delete mark is set once. Nothing is deleted.
create function signature_tickets_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE %', tg_table_name using errcode = 'P0001'; end if;
  if (new.id, new.requested_by, new.requested_at, new.expires_at, new.upload_path)
     is distinct from (old.id, old.requested_by, old.requested_at, old.expires_at, old.upload_path) then
    raise exception 'INSERT_ONLY_TABLE %', tg_table_name using errcode = 'P0001';
  end if;
  if old.temp_deleted_at is not null and new.temp_deleted_at is distinct from old.temp_deleted_at then
    raise exception 'INSERT_ONLY_TABLE %', tg_table_name using errcode = 'P0001';
  end if;
  if new.status <> old.status then
    if (old.status, new.status) not in (('waiting', 'cleaned'), ('waiting', 'rejected'), ('cleaned', 'saved')) then
      raise exception 'INSERT_ONLY_TABLE %', tg_table_name using errcode = 'P0001';
    end if;
  end if;
  if old.status <> 'waiting' and (new.result_sha256, new.result_width, new.result_height, new.reject_code, new.cleaned_at)
     is distinct from (old.result_sha256, old.result_width, old.result_height, old.reject_code, old.cleaned_at) then
    raise exception 'INSERT_ONLY_TABLE %', tg_table_name using errcode = 'P0001';
  end if;
  if old.status = 'saved' and new.saved_at is distinct from old.saved_at then
    raise exception 'INSERT_ONLY_TABLE %', tg_table_name using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger signature_tickets_guard before update or delete on signature_tickets
  for each row execute function signature_tickets_guard();
create trigger signature_tickets_no_truncate before truncate on signature_tickets
  for each statement execute function forbid_change();

alter table signature_versions enable row level security;
alter table signature_settings enable row level security;
alter table signature_tickets enable row level security;
revoke all on signature_versions, signature_settings, signature_tickets from public, anon, authenticated;
-- The worker reads a version's file location by hash when it draws a document. Nothing else reads these tables directly.
grant select (sha256, path, width, height) on signature_versions to render_worker;
create policy signature_versions_worker_read on signature_versions for select to render_worker using (true);

-- 4. Owner alert and its email text -------------------------------------------------------------------------------------
alter table owner_alerts drop constraint owner_alerts_kind_check;
alter table owner_alerts add constraint owner_alerts_kind_check
  check (kind in ('BANK_CHANGE_REQUESTED', 'BANK_CHANGE_ACTIVATED', 'RENDER_STUCK', 'RENDER_MISMATCH', 'EMAIL_FAILED', 'CHAIN_MISMATCH', 'SIGNATURE_CHANGED'));

create or replace function alert_email_text(p_kind text, p_payload jsonb) returns jsonb
language plpgsql immutable as $$
declare v_acct text;
begin
  v_acct := coalesce(p_payload ->> 'bank_name', '') || ', ' || coalesce(p_payload ->> 'account_name', '') || ', ' || mask_account(p_payload ->> 'account_number');
  return case p_kind
    when 'BANK_CHANGE_REQUESTED' then jsonb_build_object(
      'subject', 'Hestrum DocGen: a change to your bank details was requested',
      'body', 'A change to the bank details on your documents was requested.' || E'\n\nNew account: ' || v_acct ||
              E'\nIt takes effect on ' || lagos_stamp((p_payload ->> 'effective_at')::timestamptz) || '. Until then the old details stay in use.' ||
              E'\n\nIf this was not you, open Settings > Bank in the app and cancel the change now, then change your password.')
    when 'BANK_CHANGE_ACTIVATED' then jsonb_build_object(
      'subject', 'Hestrum DocGen: your bank details have changed',
      'body', 'The bank details on new documents have changed.' || E'\n\nAccount now in use: ' || v_acct ||
              E'\n\nDocuments already issued keep the details they were issued with. If you did not expect this, open Settings > Bank and review it now.')
    when 'RENDER_STUCK' then jsonb_build_object(
      'subject', 'Hestrum DocGen: a PDF is taking too long',
      'body', 'The PDF for ' || coalesce(p_payload ->> 'document_number', 'a document') || ' has not been produced yet (' || coalesce(p_payload ->> 'attempts', '0') ||
              ' attempts).' || E'\n\nThe document itself is safe and issued. The system keeps retrying. If the PDF is still missing in an hour, contact your Developer.')
    when 'RENDER_MISMATCH' then jsonb_build_object(
      'subject', 'Hestrum DocGen: a re-rendered PDF came out different',
      'body', 'A second render of ' || coalesce(p_payload ->> 'document_number', 'a document') || ' produced ' || coalesce(p_payload ->> 'new_pages', '?') ||
              ' pages; the first render had ' || coalesce(p_payload ->> 'first_pages', '?') || '.' ||
              E'\n\nThe issued document and its saved data are unchanged. Ask your Developer to check the PDF template.')
    when 'CHAIN_MISMATCH' then jsonb_build_object(
      'subject', 'Hestrum DocGen: the weekly records check found a problem',
      'body', 'The weekly check of your records (week starting ' || coalesce(p_payload ->> 'week_start', '?') || ') found a problem.' ||
              E'\n\nWhat failed: ' || coalesce((select string_agg(case x when 'SNAPSHOT_CHAIN' then 'the chain of issued documents does not add up'
                  when 'MAINTENANCE_CHAIN' then 'the Developer maintenance log does not add up'
                  when 'SNAPSHOT_CONTINUITY' then 'an issued document that existed last week is missing or changed'
                  when 'MAINTENANCE_CONTINUITY' then 'a maintenance log entry that existed last week is missing or changed'
                  when 'AUDIT_CONTINUITY' then 'an audit log entry that existed last week is missing'
                  else x end, '; ') from jsonb_array_elements_text(p_payload -> 'problems') x), 'unknown') || '.' ||
              E'\n\nThis can happen only if stored records were changed outside the app. Keep this email and the weekly anchor emails you have received, and ask your Developer for a written explanation. Do not let anyone repair the records before you have seen it.')
    when 'SIGNATURE_CHANGED' then jsonb_build_object(
      'subject', case p_payload ->> 'action'
                   when 'removed' then 'Hestrum DocGen: the signature on your documents was removed'
                   when 'added' then 'Hestrum DocGen: a signature was added to your documents'
                   else 'Hestrum DocGen: the signature on your documents was replaced' end,
      'body', 'The signature that prints on your new documents was ' || case p_payload ->> 'action' when 'removed' then 'removed' when 'added' then 'added' else 'replaced' end || '.' ||
              E'\n\nIf this was not you, change your password now, open Settings > Business details > Signature and Stamp to review it, and contact your Developer.')
    else null end;
end $$;
revoke all on function alert_email_text(text, jsonb) from public, anon, authenticated;

-- 5. Internal helpers (not callable by any application role) ------------------------------------------------------------
create function signature_state() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'version_id', v.id, 'sha256', v.sha256, 'width', v.width, 'height', v.height,
    'show_signature', s.show_signature, 'show_stamp', s.show_stamp)
  from signature_settings s left join signature_versions v on v.id = s.current_version_id $$;

-- What an issued document will record about the authorisation block (11.11 "At issue, the snapshot stores ..."). Step 4 splices it into the issue
-- functions. Here it is built and tested on its own: the current signature hash (or none), both flags and the Owner's name.
create function authorisation_snapshot() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'signature_sha256', v.sha256,
    'show_signature', s.show_signature,
    'show_stamp', s.show_stamp,
    'owner_name', (select p.full_name from profiles p where p.role = 'owner' and p.active order by p.created_at limit 1))
  from signature_settings s left join signature_versions v on v.id = s.current_version_id $$;

-- 6. Owner RPCs ----------------------------------------------------------------------------------------------------------
create function get_signature_settings() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('settings.manage');
  return signature_state();
end $$;

create function prepare_signature_upload() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid := gen_random_uuid(); v_now timestamptz := now();
begin
  perform require_full_access();
  perform require_settings_manage();
  insert into signature_tickets (id, requested_by, requested_at, expires_at, upload_path)
    values (v_id, auth.uid(), v_now, v_now + interval '10 minutes', 'signature-tmp/' || v_id::text);
  return jsonb_build_object('ticket_id', v_id, 'upload_path', 'signature-tmp/' || v_id::text, 'expires_at', v_now + interval '10 minutes');
end $$;

create function save_signature(p_ticket uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t signature_tickets%rowtype; v_before jsonb; v_vid uuid; v_old_sha text; v_action text;
begin
  perform require_full_access();
  perform require_settings_manage();
  select * into t from signature_tickets where id = p_ticket for update;
  if not found or t.requested_by is distinct from auth.uid() then raise exception 'TICKET_NOT_FOUND' using errcode = 'P0001'; end if;
  if t.status = 'saved' then return signature_state(); end if;     -- a retry of a save that already worked
  if t.status = 'rejected' then raise exception 'TICKET_REJECTED' using errcode = 'P0001'; end if;
  if t.status = 'waiting' then raise exception 'TICKET_NOT_READY' using errcode = 'P0001'; end if;
  if t.expires_at <= now() then raise exception 'TICKET_EXPIRED' using errcode = 'P0001'; end if;

  perform 1 from signature_settings for update;
  v_before := signature_state();
  v_old_sha := v_before ->> 'sha256';
  insert into signature_versions (sha256, path, width, height, created_by)
    values (t.result_sha256, 'signatures/' || t.result_sha256 || '.png', t.result_width, t.result_height, auth.uid())
    on conflict (sha256) do nothing;
  select id into v_vid from signature_versions where sha256 = t.result_sha256;
  update signature_settings set current_version_id = v_vid, updated_at = now(), updated_by = auth.uid();
  update signature_tickets set status = 'saved', saved_at = now() where id = t.id;
  v_action := case when v_old_sha is null then 'added' else 'replaced' end;
  perform write_audit('SIGNATURE_CHANGED', 'signature', v_before, signature_state());
  insert into owner_alerts (kind, payload) values ('SIGNATURE_CHANGED',
    jsonb_build_object('action', v_action, 'old_sha256', v_old_sha, 'new_sha256', t.result_sha256));
  return signature_state();
end $$;

create function remove_signature() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_before jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  perform 1 from signature_settings for update;
  v_before := signature_state();
  if v_before ->> 'version_id' is null then raise exception 'NO_SIGNATURE' using errcode = 'P0001'; end if;
  update signature_settings set current_version_id = null, updated_at = now(), updated_by = auth.uid();
  perform write_audit('SIGNATURE_REMOVED', 'signature', v_before, signature_state());
  insert into owner_alerts (kind, payload) values ('SIGNATURE_CHANGED',
    jsonb_build_object('action', 'removed', 'old_sha256', v_before ->> 'sha256', 'new_sha256', null));
  return signature_state();
end $$;

create function set_signature_toggles(p_show_signature boolean, p_show_stamp boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_before jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  if p_show_signature is null or p_show_stamp is null then raise exception 'FLAG_REQUIRED' using errcode = 'P0001'; end if;
  perform 1 from signature_settings for update;
  v_before := signature_state();
  update signature_settings set show_signature = p_show_signature, show_stamp = p_show_stamp, updated_at = now(), updated_by = auth.uid();
  perform write_audit('SIGNATURE_TOGGLES', 'signature', v_before, signature_state());
  return signature_state();
end $$;

-- 7. Worker RPCs (the render worker's own database role; it never holds the service key) --------------------------------------
-- What the worker has to do now: tickets to clean, and temporary uploads to delete.
create function signature_worker_queue() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'to_clean', coalesce((select jsonb_agg(jsonb_build_object('ticket_id', x.id, 'upload_path', x.upload_path, 'expires_at', x.expires_at) order by x.requested_at)
                          from (select * from signature_tickets where status = 'waiting' and expires_at > now() order by requested_at limit 20) x), '[]'::jsonb),
    'to_delete', coalesce((select jsonb_agg(jsonb_build_object('ticket_id', y.id, 'upload_path', y.upload_path) order by y.requested_at)
                           from (select * from signature_tickets where temp_deleted_at is null and (status <> 'waiting' or expires_at <= now())
                                 order by requested_at limit 50) y), '[]'::jsonb)) $$;

create function signature_ticket_cleaned(p_ticket uuid, p_sha256 text, p_width integer, p_height integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare t signature_tickets%rowtype;
begin
  select * into t from signature_tickets where id = p_ticket for update;
  if not found then raise exception 'TICKET_NOT_FOUND' using errcode = 'P0001'; end if;
  if t.status <> 'waiting' then raise exception 'TICKET_NOT_WAITING' using errcode = 'P0001'; end if;
  if t.expires_at <= now() then raise exception 'TICKET_EXPIRED' using errcode = 'P0001'; end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' or p_width is null or p_width not between 1 and 900
     or p_height is null or p_height not between 1 and 5000 then
    raise exception 'RESULT_INVALID' using errcode = 'P0001';
  end if;
  update signature_tickets set status = 'cleaned', result_sha256 = p_sha256, result_width = p_width, result_height = p_height, cleaned_at = now()
   where id = p_ticket;
end $$;

create function signature_ticket_rejected(p_ticket uuid, p_code text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare t signature_tickets%rowtype;
begin
  select * into t from signature_tickets where id = p_ticket for update;
  if not found then raise exception 'TICKET_NOT_FOUND' using errcode = 'P0001'; end if;
  if t.status <> 'waiting' then raise exception 'TICKET_NOT_WAITING' using errcode = 'P0001'; end if;
  if p_code is null or p_code !~ '^[A-Z][A-Z0-9_]{2,39}$' then raise exception 'REJECT_CODE_INVALID' using errcode = 'P0001'; end if;
  update signature_tickets set status = 'rejected', reject_code = p_code, cleaned_at = now() where id = p_ticket;
end $$;

-- The worker calls this after it has deleted the temporary upload. Only allowed once the ticket is finished or has run out its 10 minutes.
create function signature_ticket_temp_deleted(p_ticket uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare t signature_tickets%rowtype;
begin
  select * into t from signature_tickets where id = p_ticket for update;
  if not found then raise exception 'TICKET_NOT_FOUND' using errcode = 'P0001'; end if;
  if t.status = 'waiting' and t.expires_at > now() then raise exception 'TICKET_STILL_OPEN' using errcode = 'P0001'; end if;
  if t.temp_deleted_at is null then update signature_tickets set temp_deleted_at = now() where id = p_ticket; end if;
end $$;

-- 8. Grants ---------------------------------------------------------------------------------------------------------------
revoke all on function signature_state(), authorisation_snapshot() from public, anon, authenticated;
revoke all on function get_signature_settings(), prepare_signature_upload(), save_signature(uuid), remove_signature(),
  set_signature_toggles(boolean, boolean) from public, anon, authenticated;
grant execute on function get_signature_settings(), prepare_signature_upload(), save_signature(uuid), remove_signature(),
  set_signature_toggles(boolean, boolean) to authenticated;
revoke all on function signature_worker_queue(), signature_ticket_cleaned(uuid, text, integer, integer), signature_ticket_rejected(uuid, text),
  signature_ticket_temp_deleted(uuid) from public, anon, authenticated;
grant execute on function signature_worker_queue(), signature_ticket_cleaned(uuid, text, integer, integer), signature_ticket_rejected(uuid, text),
  signature_ticket_temp_deleted(uuid) to render_worker;
