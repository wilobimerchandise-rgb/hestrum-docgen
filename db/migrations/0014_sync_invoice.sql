-- 0014_sync_invoice.sql
-- Step-up on a phone: the playbook (10.6) says offline actions are signed AFTER the PIN or biometric unlock. For invoice approval, that
-- unlock stands in for the fresh MFA the online path needs. The device states `unlocked_at` inside the signed payload (the edge function
-- has verified the signature); the database requires it to be at or before the claimed action time and within 5 minutes of it. It then
-- presents the unlock to the existing gate as an authentication method 'device_unlock', which fresh_mfa() now accepts. Real sign-in tokens
-- are issued by Supabase Auth and never carry this method, so the online path is unchanged.
-- Playbook 10.6 / 12.6: the invoice approval intent. The approver signs what they SAW (the total on their screen). At sync the server
-- recomputes the total from the stored draft; if it differs (the draft was edited after approval) the intent is held as STALE_REVISION
-- and nothing is issued. Everything else (capability, cap, four-eyes, MFA, read-only mode) is the existing approve_and_issue gate.
create or replace function fresh_mfa(p_max_age_seconds int default 300) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare claims jsonb;
begin
  claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  if claims is null then return false; end if;
  return exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(claims -> 'amr') = 'array' then claims -> 'amr' else '[]'::jsonb end) a
    where a ->> 'method' in ('totp', 'webauthn', 'mfa/totp', 'mfa/webauthn', 'device_unlock')
      and (a ->> 'timestamp') ~ '^[0-9]+$'
      and extract(epoch from now()) - (a ->> 'timestamp')::bigint between -60 and p_max_age_seconds);
end $$;

alter table sync_intents drop constraint sync_intents_kind_check;
alter table sync_intents add constraint sync_intents_kind_check check (kind in ('waybill.issue', 'waybill.deliver', 'waybill.cancel', 'invoice.issue'));

create or replace function sync_apply_intent(p_device_id uuid, p_idempotency_key text, p_nonce text, p_kind text, p_payload jsonb, p_client_time timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; pr profiles%rowtype; v_now timestamptz := now(); v_lease int; prev_uid text; prev_claims text; prev_sub text; prev_off text;
  old sync_intents%rowtype; v_status text; v_code text; v_doc uuid; v_number text; v_id uuid := gen_random_uuid(); v_msg text; v_state text; v_res text; dd documents%rowtype; v_total bigint; v_unlock timestamptz; v_amr jsonb := '[]'::jsonb;
begin
  if p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{8,100}$' then raise exception 'IDEMPOTENCY_KEY_INVALID' using errcode = 'P0001'; end if;
  if p_nonce is null or p_nonce !~ '^[A-Za-z0-9_-]{8,100}$' then raise exception 'NONCE_INVALID' using errcode = 'P0001'; end if;
  if p_kind is null or p_kind not in ('waybill.issue', 'waybill.deliver', 'waybill.cancel', 'invoice.issue') then raise exception 'KIND_INVALID' using errcode = 'P0001'; end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'PAYLOAD_INVALID' using errcode = 'P0001'; end if;
  if p_client_time is null then raise exception 'CLIENT_TIME_REQUIRED' using errcode = 'P0001'; end if;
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
  if p_kind = 'invoice.issue' then
    begin v_unlock := (p_payload ->> 'unlocked_at')::timestamptz; exception when others then v_unlock := null; end;
  end if;
  if d.revoked_at is not null then v_status := 'rejected'; v_code := 'DEVICE_REVOKED';
  elsif not pr.active then v_status := 'rejected'; v_code := 'USER_DEACTIVATED';                    -- held for the Owner to review, never lost
  elsif p_client_time < v_now - make_interval(days => coalesce(v_lease, 7) + 1) then v_status := 'rejected'; v_code := 'LEASE_EXPIRED';
  elsif p_client_time > v_now + interval '5 minutes' then v_status := 'attention'; v_code := 'CLOCK_AHEAD';
  elsif p_kind = 'invoice.issue' and (v_unlock is null or v_unlock > p_client_time or p_client_time - v_unlock > interval '5 minutes') then v_status := 'attention'; v_code := 'UNLOCK_REQUIRED';
  end if;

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
        -- The approver saw a total on the phone. The server recomputes from the stored draft and refuses if it has moved since.
        -- money travels as a string, never a JSON number
        if jsonb_typeof(p_payload -> 'approved_total_kobo') is distinct from 'string' or coalesce(p_payload ->> 'approved_total_kobo', '') !~ '^[0-9]{1,15}$' then raise exception 'PAYLOAD_INVALID'; end if;
        select * into dd from documents where id = v_doc;
        if not found then raise exception 'DOCUMENT_NOT_FOUND'; end if;
        if dd.doc_type <> 'invoice' then raise exception 'KIND_MISMATCH'; end if;
        v_total := case when dd.snapshot is null then (doc_compute(dd.id) ->> 'total')::bigint else dd.total_kobo end;
        if v_total <> (p_payload ->> 'approved_total_kobo')::bigint then raise exception 'STALE_REVISION'; end if;
        v_number := approve_and_issue(v_doc);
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
