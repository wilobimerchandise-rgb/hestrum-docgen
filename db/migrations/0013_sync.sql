-- 0013_sync.sql
-- Playbook 10.6 (device and offline security), 7.9 offline behaviour and sync results, 10.1 deactivation, 12.6 sync.
--
-- What the database does, and what it deliberately does not:
--   * A phone registers a device (fresh MFA, online). The server keeps only the PUBLIC half of its signing key.
--   * The EDGE FUNCTION verifies each intent's signature (ECDSA, which Postgres cannot verify) and then calls the database as the
--     `sync_service` role. That role can call exactly: sync_lease_claims() and sync_apply_intent(). It reads no table.
--   * The database then enforces everything it can know: the device is registered and not revoked, the user is still active,
--     the nonce and idempotency key were never used, the claimed device time is plausible, and the action is allowed for that
--     USER right now (the real RPC runs with that user's identity and no fresh MFA, so capability changes, caps, four-eyes and MFA
--     rules are all re-checked at sync, never trusted from the phone).
--   * Every intent is written once to an insert-only ledger with its outcome, so a retry never makes a second number, a refused
--     intent is never lost, and the Owner can review work held from a deactivated user.
--   * Offline intents implemented here: waybill.issue, waybill.deliver, waybill.cancel. The invoice approval intent (approved
--     totals check) is the next batch; the kind list and dispatch are built to take it.

create role sync_service nologin;
grant usage on schema auth to sync_service;

alter table commercial_config add column offline_lease_days int not null default 7 check (offline_lease_days between 1 and 30);

-- 1. Devices ----------------------------------------------------------------------------------------------------------------------
create table devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles (user_id),
  name text not null check (btrim(name) <> '' and length(name) <= 100),
  public_key text not null unique check (public_key ~ '^[A-Za-z0-9+/_=-]+$' and length(public_key) between 20 and 2000),
  registered_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references profiles (user_id),
  check ((revoked_at is null) = (revoked_by is null))
);
create index devices_user_idx on devices (user_id);
create function devices_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if old.revoked_at is not null
     or (new.id, new.user_id, new.name, new.public_key, new.registered_at) is distinct from (old.id, old.user_id, old.name, old.public_key, old.registered_at) then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger devices_guard before update or delete on devices for each row execute function devices_guard();
create trigger devices_no_truncate before truncate on devices for each statement execute function forbid_change();

-- 2. Ledger of offline intents (insert-only) --------------------------------------------------------------------------------
create table sync_intents (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references devices (id),
  user_id uuid not null references profiles (user_id),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9_-]{8,100}$'),
  nonce text not null check (nonce ~ '^[A-Za-z0-9_-]{8,100}$'),
  kind text not null check (kind in ('waybill.issue', 'waybill.deliver', 'waybill.cancel')),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  client_time timestamptz not null,
  received_at timestamptz not null default now(),
  status text not null check (status in ('applied', 'ignored', 'attention', 'rejected')),
  code text,
  document_id uuid references documents (id),
  number text,
  unique (device_id, nonce),
  unique (user_id, idempotency_key),
  check ((status = 'applied') = (code is null) or status in ('ignored', 'attention', 'rejected'))
);
create index sync_intents_user_idx on sync_intents (user_id, received_at desc);
create trigger sync_intents_insert_only before update or delete on sync_intents for each row execute function forbid_change();
create trigger sync_intents_no_truncate before truncate on sync_intents for each statement execute function forbid_change();

create table sync_resolutions (
  intent_id uuid primary key references sync_intents (id),
  resolved_by uuid not null references profiles (user_id),
  resolved_at timestamptz not null default now(),
  note text check (note is null or length(note) <= 300)
);
create trigger sync_resolutions_insert_only before update or delete on sync_resolutions for each row execute function forbid_change();
create trigger sync_resolutions_no_truncate before truncate on sync_resolutions for each statement execute function forbid_change();

-- 3. A delivery recorded offline is labelled; the claimed time and the sync time are stored separately -------------------------
alter table waybill_deliveries add column recorded_offline boolean not null default false;
create function waybill_deliveries_offline_flag() returns trigger language plpgsql as $$
begin
  new.recorded_offline := coalesce(current_setting('app.recorded_offline', true), '') = 'on';
  return new;
end $$;
create trigger waybill_deliveries_offline_flag before insert on waybill_deliveries for each row execute function waybill_deliveries_offline_flag();

alter table devices enable row level security;
alter table sync_intents enable row level security;
alter table sync_resolutions enable row level security;
revoke all on devices, sync_intents, sync_resolutions from public, anon, authenticated;
grant select on devices, sync_intents, sync_resolutions to authenticated;
create policy devices_read on devices for select to authenticated using (is_owner() or user_id = auth.uid());
create policy sync_intents_read on sync_intents for select to authenticated using (is_owner() or user_id = auth.uid());
create policy sync_resolutions_read on sync_resolutions for select to authenticated using (is_owner() or resolved_by = auth.uid());

-- 4. Register, revoke, list (staff side) ------------------------------------------------------------------------------------
create function register_device(p_name text, p_public_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid; v_name text := btrim(coalesce(p_name, '')); v_key text := btrim(coalesce(p_public_key, ''));
begin
  perform require_full_access();
  perform require_fresh_mfa();
  if auth.uid() is null or not exists (select 1 from profiles where user_id = auth.uid() and active) then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if v_name = '' then raise exception 'DEVICE_NAME_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_name) > 100 then raise exception 'DEVICE_NAME_TOO_LONG' using errcode = 'P0001'; end if;
  if v_key !~ '^[A-Za-z0-9+/_=-]+$' or length(v_key) not between 20 and 2000 then raise exception 'PUBLIC_KEY_INVALID' using errcode = 'P0001'; end if;
  if exists (select 1 from devices where public_key = v_key) then raise exception 'PUBLIC_KEY_IN_USE' using errcode = 'P0001'; end if;
  if (select count(*) from devices where user_id = auth.uid() and revoked_at is null) >= 5 then raise exception 'TOO_MANY_DEVICES' using errcode = 'P0001'; end if;
  insert into devices (user_id, name, public_key) values (auth.uid(), v_name, v_key) returning id into v_id;
  perform write_audit('DEVICE_REGISTERED', v_id::text, null, jsonb_build_object('name', v_name));
  return v_id;
end $$;

-- A security action: works in read-only mode too. The Owner can revoke any device; anyone can revoke their own.
create function revoke_device(p_device_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  select * into d from devices where id = p_device_id for update;
  if not found or not (is_owner() or d.user_id = auth.uid()) then raise exception 'DEVICE_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.revoked_at is not null then raise exception 'DEVICE_ALREADY_REVOKED' using errcode = 'P0001'; end if;
  update devices set revoked_at = now(), revoked_by = auth.uid() where id = d.id;
  perform write_audit('DEVICE_REVOKED', d.id::text, jsonb_build_object('user_id', d.user_id, 'name', d.name), null);
end $$;

create function list_devices() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('device_id', d.id, 'user_id', d.user_id, 'user_name', p.full_name, 'name', d.name, 'registered_at', d.registered_at,
      'last_seen_at', d.last_seen_at, 'revoked_at', d.revoked_at) order by d.registered_at, d.id)
    from devices d join profiles p on p.user_id = d.user_id where is_owner() or d.user_id = auth.uid()), '[]'::jsonb);
end $$;

-- 5. The lease (claims to be signed by the edge function) -------------------------------------------------------------------
-- A revoked device or deactivated user gets {revoked: true}: the app wipes itself at that contact.
create function sync_lease_claims(p_device_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; p profiles%rowtype; s subscription%rowtype; c commercial_config%rowtype; v_caps jsonb; v_now timestamptz := now();
begin
  select * into d from devices where id = p_device_id;
  if not found then raise exception 'DEVICE_UNKNOWN' using errcode = 'P0001'; end if;
  select * into p from profiles where user_id = d.user_id;
  if d.revoked_at is not null then return jsonb_build_object('revoked', true, 'reason', 'DEVICE_REVOKED', 'device_id', d.id); end if;
  if not p.active then return jsonb_build_object('revoked', true, 'reason', 'USER_DEACTIVATED', 'device_id', d.id); end if;
  select * into s from subscription;
  select * into c from commercial_config;
  v_caps := case when p.role = 'owner' then jsonb_build_object('owner', true, 'capabilities', (select jsonb_agg(code order by code) from capabilities))
                 else jsonb_build_object('owner', false, 'role', role_snapshot(p.role_id)) end;
  update devices set last_seen_at = v_now where id = d.id;
  return jsonb_build_object('revoked', false, 'device_id', d.id, 'user_id', p.user_id, 'access', v_caps,
    'subscription', jsonb_build_object('plan', s.plan, 'trial_ends_at', s.trial_ends_at, 'current_period_end', s.current_period_end,
      'grace_end', case when s.current_period_end is not null then s.current_period_end + make_interval(days => c.grace_days) end, 'paused', s.paused_at is not null),
    'issued_at', v_now, 'expires_at', v_now + make_interval(days => c.offline_lease_days), 'max_offline_days', c.offline_lease_days);
end $$;

-- 6. Applying an intent -----------------------------------------------------------------------------------------------------
-- The code the phone shows (Needs attention). Unknown codes stay readable instead of being lost.
create function sync_code(p_msg text, p_state text) returns text
language plpgsql immutable as $$
declare t text := coalesce((regexp_match(coalesce(p_msg, ''), '^([A-Z][A-Z0-9_]*)'))[1], 'SYNC_ERROR');
begin
  if p_state like '22%' then return 'PAYLOAD_INVALID'; end if;                       -- any data exception: a bad uuid, time or number in the payload
  return case t when 'PHONE_INVALID' then 'CUSTOMER_PHONE_INVALID' when 'CAPABILITY_DENIED' then 'CAPABILITY_REVOKED' when 'ALREADY_DELIVERED' then 'DUPLICATE' else t end;
end $$;

create function sync_apply_intent(p_device_id uuid, p_idempotency_key text, p_nonce text, p_kind text, p_payload jsonb, p_client_time timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; pr profiles%rowtype; v_now timestamptz := now(); v_lease int; prev_uid text; prev_claims text; prev_sub text; prev_off text;
  old sync_intents%rowtype; v_status text; v_code text; v_doc uuid; v_number text; v_id uuid := gen_random_uuid(); v_msg text; v_state text; v_res text;
begin
  if p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{8,100}$' then raise exception 'IDEMPOTENCY_KEY_INVALID' using errcode = 'P0001'; end if;
  if p_nonce is null or p_nonce !~ '^[A-Za-z0-9_-]{8,100}$' then raise exception 'NONCE_INVALID' using errcode = 'P0001'; end if;
  if p_kind is null or p_kind not in ('waybill.issue', 'waybill.deliver', 'waybill.cancel') then raise exception 'KIND_INVALID' using errcode = 'P0001'; end if;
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
  if d.revoked_at is not null then v_status := 'rejected'; v_code := 'DEVICE_REVOKED';
  elsif not pr.active then v_status := 'rejected'; v_code := 'USER_DEACTIVATED';                    -- held for the Owner to review, never lost
  elsif p_client_time < v_now - make_interval(days => coalesce(v_lease, 7) + 1) then v_status := 'rejected'; v_code := 'LEASE_EXPIRED';
  elsif p_client_time > v_now + interval '5 minutes' then v_status := 'attention'; v_code := 'CLOCK_AHEAD';
  end if;

  if v_status is null then
    prev_uid := current_setting('app.uid', true); prev_claims := current_setting('request.jwt.claims', true);
    prev_sub := current_setting('request.jwt.claim.sub', true); prev_off := current_setting('app.recorded_offline', true);
    -- Run the real RPC as that user, with no fresh MFA: every capability, cap, four-eyes and MFA rule is applied now.
    perform set_config('app.uid', d.user_id::text, true);
    perform set_config('request.jwt.claim.sub', d.user_id::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', d.user_id, 'role', 'authenticated', 'aal', 'aal1', 'amr', '[]'::jsonb)::text, true);
    begin
      v_doc := (p_payload ->> 'document_id')::uuid;
      if v_doc is null then raise exception 'PAYLOAD_INVALID'; end if;
      if p_kind = 'waybill.issue' then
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

-- 7. Needs attention -------------------------------------------------------------------------------------------------------
-- Refused or fixable intents that nobody has resolved yet. Owner sees everyone's; others see their own.
create function list_sync_attention(p_limit int default 100) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.received_at, x.id) from (
    select i.id, i.user_id, p.full_name as user_name, i.device_id, i.kind, i.status, i.code, i.document_id, i.client_time, i.received_at, i.payload
      from sync_intents i join profiles p on p.user_id = i.user_id
      where i.status in ('attention', 'rejected') and (is_owner() or i.user_id = auth.uid())
        and not exists (select 1 from sync_resolutions r where r.intent_id = i.id)
      order by i.received_at, i.id limit p_limit) x), '[]'::jsonb);
end $$;

-- The person (or the Owner) marks an item dealt with, usually after the one-tap fix queued a new intent.
create function resolve_sync_intent(p_intent_id uuid, p_note text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare i sync_intents%rowtype;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  select * into i from sync_intents where id = p_intent_id;
  if not found or not (is_owner() or i.user_id = auth.uid()) then raise exception 'INTENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if i.status not in ('attention', 'rejected') then raise exception 'INTENT_NOT_OPEN' using errcode = 'P0001'; end if;
  if exists (select 1 from sync_resolutions where intent_id = i.id) then raise exception 'INTENT_ALREADY_RESOLVED' using errcode = 'P0001'; end if;
  if length(coalesce(p_note, '')) > 300 then raise exception 'NOTE_TOO_LONG' using errcode = 'P0001'; end if;
  insert into sync_resolutions (intent_id, resolved_by, note) values (i.id, auth.uid(), nullif(btrim(p_note), ''));
end $$;

-- 8. Privileges -------------------------------------------------------------------------------------------------------------
revoke all on function sync_lease_claims(uuid), sync_apply_intent(uuid, text, text, text, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function sync_lease_claims(uuid), sync_apply_intent(uuid, text, text, text, jsonb, timestamptz) to sync_service;
revoke all on function sync_code(text, text) from public, anon, authenticated;
revoke all on function register_device(text, text), revoke_device(uuid), list_devices(), list_sync_attention(int), resolve_sync_intent(uuid, text) from public, anon;
grant execute on function register_device(text, text), revoke_device(uuid), list_devices(), list_sync_attention(int), resolve_sync_intent(uuid, text) to authenticated;
