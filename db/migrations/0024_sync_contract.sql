-- 0024_sync_contract.sql
-- Playbook 12.6 (offline-first design: what a queued action contains, what the server checks at sync, and the result codes) and 10.6.
--
-- What this migration adds, and what it deliberately leaves for the next batch:
--   1. A revision number on every document. It goes up each time a draft or pending document, or its lines, change. A queued approval
--      carries the revision the approver SAW (the "base revision"); if the record moved on, nothing is issued (STALE_REVISION).
--   2. The approval intent (invoice.issue) now carries the values the approver saw: base revision, VAT state, VAT rate and total. After the
--      authority checks (capability, cap, four-eyes, access mode) pass, the server compares them in the playbook's order:
--         revision        -> STALE_REVISION
--         VAT state/rate  -> RATE_CHANGED
--         total           -> TOTAL_CHANGED
--      and on any difference rolls the issue back, so no number is consumed (12.6: "Any failure returns a code and consumes no number").
--   3. Dependencies. An action may name an earlier action of the same user (payload.depends_on = that action's idempotency key). If the
--      earlier one has not arrived yet, nothing is recorded and the phone is told to try again (DEPENDENCY_PENDING); if it was refused or
--      needs attention, this one is recorded as rejected with DEPENDENCY_REJECTED. Actions of one user are applied one at a time, in
--      arrival order (the per-user lock from 0013).
--   4. A bad signature from a REGISTERED device is written to the audit log as a security event for the Owner (at most one per device per
--      hour, so it cannot be used to flood the log). The tampered request itself is not stored: it is unverified.
--   Codes that already exist and are unchanged: APPLIED (status applied), DUPLICATE (duplicate true), CAPABILITY_REVOKED, DEVICE_REVOKED,
--   FOUR_EYES, ACCESS_GRACE and ACCESS_EXPIRED (the access mode gate builds them as ACCESS_<reason>).
--   Not in this migration: sync_pull (what the phone downloads) and payment intents.

-- 1. Document revision --------------------------------------------------------------------------------------------------------------
alter table documents add column revision int not null default 1 check (revision >= 1);

create function documents_bump_revision() returns trigger language plpgsql as $$
begin
  -- Only a draft or pending document has a revision that moves. An explicit revision change (from the lines trigger) is left alone.
  -- Leaving draft/pending (issue, void) does not move it: an issued document keeps the revision the approver saw.
  if old.status in ('draft', 'pending_approval') and new.status in ('draft', 'pending_approval') and new.revision = old.revision
     and (to_jsonb(new) - 'revision' - 'updated_at') is distinct from (to_jsonb(old) - 'revision' - 'updated_at') then
    new.revision := old.revision + 1;
  end if;
  return new;
end $$;
create trigger documents_bump_revision before update on documents for each row execute function documents_bump_revision();

create function document_lines_bump_revision() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update documents set revision = revision + 1
    where id = coalesce(new.document_id, old.document_id) and status in ('draft', 'pending_approval');
  return null;
end $$;
create trigger document_lines_bump_revision after insert or update or delete on document_lines for each row execute function document_lines_bump_revision();

revoke all on function documents_bump_revision(), document_lines_bump_revision() from public, anon, authenticated;

-- 2 and 3. Applying an intent ---------------------------------------------------------------------------------------------------------
create or replace function sync_apply_intent(p_device_id uuid, p_idempotency_key text, p_nonce text, p_kind text, p_payload jsonb, p_client_time timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; pr profiles%rowtype; v_now timestamptz := now(); v_lease int; prev_uid text; prev_claims text; prev_sub text; prev_off text;
  old sync_intents%rowtype; v_status text; v_code text; v_doc uuid; v_number text; v_id uuid := gen_random_uuid(); v_msg text; v_state text; v_res text;
  dd documents%rowtype; ss business_settings%rowtype; v_total bigint; v_unlock timestamptz; v_amr jsonb := '[]'::jsonb;
  dep sync_intents%rowtype; v_dep_key text; v_pre_rev int; v_pre_vat boolean; v_pre_rate int; v_pre_total bigint;
begin
  if p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{8,100}$' then raise exception 'IDEMPOTENCY_KEY_INVALID' using errcode = 'P0001'; end if;
  if p_nonce is null or p_nonce !~ '^[A-Za-z0-9_-]{8,100}$' then raise exception 'NONCE_INVALID' using errcode = 'P0001'; end if;
  if p_kind is null or p_kind not in ('waybill.issue', 'waybill.deliver', 'waybill.cancel', 'invoice.issue') then raise exception 'KIND_INVALID' using errcode = 'P0001'; end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'PAYLOAD_INVALID' using errcode = 'P0001'; end if;
  if p_client_time is null then raise exception 'CLIENT_TIME_REQUIRED' using errcode = 'P0001'; end if;
  if p_payload ? 'depends_on' then
    if jsonb_typeof(p_payload -> 'depends_on') <> 'string' or (p_payload ->> 'depends_on') !~ '^[A-Za-z0-9_-]{8,100}$' or (p_payload ->> 'depends_on') = p_idempotency_key then
      raise exception 'PAYLOAD_INVALID' using errcode = 'P0001';
    end if;
    v_dep_key := p_payload ->> 'depends_on';
  end if;
  select * into d from devices where id = p_device_id;
  if not found then raise exception 'DEVICE_UNKNOWN' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(7003, hashtext(d.user_id::text));                       -- one user's intents are applied one at a time, in arrival order

  -- Replay and retry: the same nonce or the same idempotency key never runs twice.
  select * into old from sync_intents where device_id = d.id and nonce = p_nonce;
  if found then
    if old.idempotency_key = p_idempotency_key and old.kind = p_kind and old.payload = p_payload then
      return jsonb_build_object('intent_id', old.id, 'status', old.status, 'code', old.code, 'document_id', old.document_id, 'number', old.number, 'duplicate', true);
    end if;
    return jsonb_build_object('status', 'rejected', 'code', 'NONCE_REUSED', 'duplicate', false);
  end if;
  select * into old from sync_intents where user_id = d.user_id and idempotency_key = p_idempotency_key;
  if found then
    if old.kind = p_kind and old.payload = p_payload then
      return jsonb_build_object('intent_id', old.id, 'status', old.status, 'code', old.code, 'document_id', old.document_id, 'number', old.number, 'duplicate', true);
    end if;
    return jsonb_build_object('status', 'rejected', 'code', 'IDEMPOTENCY_MISMATCH', 'duplicate', false);
  end if;

  select * into pr from profiles where user_id = d.user_id;
  select offline_lease_days into v_lease from commercial_config;
  if v_dep_key is not null then select * into dep from sync_intents where user_id = d.user_id and idempotency_key = v_dep_key; end if;
  if p_kind = 'invoice.issue' then
    begin v_unlock := (p_payload ->> 'unlocked_at')::timestamptz; exception when others then v_unlock := null; end;
  end if;
  if d.revoked_at is not null then v_status := 'rejected'; v_code := 'DEVICE_REVOKED';
  elsif not pr.active then v_status := 'rejected'; v_code := 'USER_DEACTIVATED';                    -- held for the Owner to review, never lost
  elsif p_client_time < v_now - make_interval(days => coalesce(v_lease, 7) + 1) then v_status := 'rejected'; v_code := 'LEASE_EXPIRED';
  elsif p_client_time > v_now + interval '5 minutes' then v_status := 'attention'; v_code := 'CLOCK_AHEAD';
  elsif p_kind = 'invoice.issue' and (v_unlock is null or v_unlock > p_client_time or p_client_time - v_unlock > interval '5 minutes') then v_status := 'attention'; v_code := 'UNLOCK_REQUIRED';
  elsif v_dep_key is not null and dep.id is not null and dep.status in ('attention', 'rejected') then v_status := 'rejected'; v_code := 'DEPENDENCY_REJECTED';
  end if;
  -- The earlier action has not reached the server yet. Nothing is recorded: the phone sends this one again later.
  if v_status is null and v_dep_key is not null and dep.id is null then raise exception 'DEPENDENCY_PENDING' using errcode = 'P0001'; end if;

  if v_status is null then
    prev_uid := current_setting('app.uid', true); prev_claims := current_setting('request.jwt.claims', true);
    prev_sub := current_setting('request.jwt.claim.sub', true); prev_off := current_setting('app.recorded_offline', true);
    -- Run the real RPC as that user, with no fresh MFA: every capability, cap, four-eyes and MFA rule is applied now.
    if p_kind = 'invoice.issue' then v_amr := jsonb_build_array(jsonb_build_object('method', 'device_unlock', 'timestamp', extract(epoch from v_now)::bigint)); end if;
    perform set_config('app.uid', d.user_id::text, true);
    perform set_config('request.jwt.claim.sub', d.user_id::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', d.user_id, 'role', 'authenticated', 'aal', 'aal1', 'amr', v_amr)::text, true);
    begin
      v_doc := (p_payload ->> 'document_id')::uuid;
      if v_doc is null then raise exception 'PAYLOAD_INVALID'; end if;
      if p_kind = 'invoice.issue' then
        -- What the approver saw: money and the revision travel as strings, never JSON numbers.
        if jsonb_typeof(p_payload -> 'approved_total_kobo') is distinct from 'string' or coalesce(p_payload ->> 'approved_total_kobo', '') !~ '^[0-9]{1,15}$'
           or jsonb_typeof(p_payload -> 'base_revision') is distinct from 'string' or coalesce(p_payload ->> 'base_revision', '') !~ '^[0-9]{1,9}$'
           or jsonb_typeof(p_payload -> 'vat_rate_bp') is distinct from 'string' or coalesce(p_payload ->> 'vat_rate_bp', '') !~ '^[0-9]{1,5}$'
           or jsonb_typeof(p_payload -> 'vat_enabled') is distinct from 'boolean' then raise exception 'PAYLOAD_INVALID'; end if;
        select * into dd from documents where id = v_doc;
        if not found then raise exception 'DOCUMENT_NOT_FOUND'; end if;
        if dd.doc_type <> 'invoice' then raise exception 'KIND_MISMATCH'; end if;
        -- Take what the server holds now, BEFORE the issue changes anything.
        select * into ss from business_settings;
        v_pre_rev := dd.revision;
        v_pre_vat := dd.vat_enabled;
        v_pre_rate := case when dd.vat_enabled then ss.vat_rate_bp else 0 end;
        if dd.snapshot is null then
          begin v_pre_total := (doc_compute(dd.id) ->> 'total')::bigint; exception when others then v_pre_total := null; end;   -- a failure here is reported by the issue itself
        else v_pre_total := dd.total_kobo; end if;
        -- The authority checks run first (capability, cap, four-eyes, access mode), so their codes win over the three below.
        v_number := approve_and_issue(v_doc);
        -- Then, in the playbook's order. Raising here undoes the issue above: no number is consumed.
        if v_pre_rev <> (p_payload ->> 'base_revision')::int then raise exception 'STALE_REVISION'; end if;
        if dd.snapshot is null and (v_pre_vat is distinct from (p_payload ->> 'vat_enabled')::boolean or v_pre_rate <> (p_payload ->> 'vat_rate_bp')::int) then raise exception 'RATE_CHANGED'; end if;
        if v_pre_total is distinct from (p_payload ->> 'approved_total_kobo')::bigint then raise exception 'TOTAL_CHANGED'; end if;
      elsif p_kind = 'waybill.issue' then
        v_number := issue_waybill(v_doc);
      elsif p_kind = 'waybill.deliver' then
        perform set_config('app.recorded_offline', 'on', true);
        perform mark_waybill_delivered(v_doc, p_payload ->> 'receiver_name', p_payload ->> 'receiver_phone', (p_payload ->> 'delivered_at')::timestamptz);
        select number into v_number from documents where id = v_doc;
      else
        perform cancel_waybill(v_doc, p_payload ->> 'reason');
        select number into v_number from documents where id = v_doc;
      end if;
      v_status := 'applied';
    exception when others then
      get stacked diagnostics v_msg = message_text, v_state = returned_sqlstate;
      v_code := sync_code(v_msg, v_state);
      v_status := case when v_code in ('CAPABILITY_REVOKED', 'USER_DEACTIVATED') then 'rejected' when v_code = 'DUPLICATE' then 'ignored' else 'attention' end;
      v_number := null;
    end;
    perform set_config('app.uid', coalesce(prev_uid, ''), true);
    perform set_config('request.jwt.claim.sub', coalesce(prev_sub, ''), true);
    perform set_config('request.jwt.claims', coalesce(prev_claims, ''), true);
    perform set_config('app.recorded_offline', coalesce(prev_off, ''), true);
  end if;

  if v_doc is null and p_payload ->> 'document_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v_doc := (p_payload ->> 'document_id')::uuid; end if;
  if v_doc is not null and not exists (select 1 from documents where id = v_doc) then v_doc := null; end if;
  insert into sync_intents (id, device_id, user_id, idempotency_key, nonce, kind, payload, client_time, received_at, status, code, document_id, number)
    values (v_id, d.id, d.user_id, p_idempotency_key, p_nonce, p_kind, p_payload, p_client_time, v_now, v_status, v_code, v_doc, v_number);
  update devices set last_seen_at = v_now where id = d.id and revoked_at is null;             -- a revoked row is frozen
  return jsonb_build_object('intent_id', v_id, 'status', v_status, 'code', v_code, 'document_id', v_doc, 'number', v_number, 'duplicate', false);
end $$;

-- 4. A bad signature from a registered device, noted for the Owner ---------------------------------------------------------------------
-- Called by the edge function only after the signature has FAILED for a device id that exists. It answers nothing (so it gives an attacker no
-- signal), writes at most one audit row per device per hour, and keeps only the kind word if it has the expected shape.
create function sync_note_bad_signature(p_device_id uuid, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; v_kind text := case when p_kind ~ '^[a-z]{1,20}\.[a-z_]{1,30}$' then p_kind else null end;
begin
  select * into d from devices where id = p_device_id;
  if not found then return; end if;
  if exists (select 1 from audit_log where action = 'SYNC_SIGNATURE_REJECTED' and subject = d.id::text and created_at > now() - interval '1 hour') then return; end if;
  insert into audit_log (actor, action, subject, after) values (d.user_id, 'SYNC_SIGNATURE_REJECTED', d.id::text, jsonb_build_object('kind', v_kind, 'device_name', d.name));
end $$;

-- 5. Privileges -----------------------------------------------------------------------------------------------------------------------
revoke all on function sync_note_bad_signature(uuid, text) from public, anon, authenticated;
grant execute on function sync_note_bad_signature(uuid, text) to sync_service;
