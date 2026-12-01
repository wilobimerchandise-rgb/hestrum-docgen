-- 0009_settings.sql
-- Playbook 10.1 (settings.manage: branding, bank details, VAT master and rate, numbering prefixes, short-pay cap),
-- 10.4 (bank-detail protection), D20 (receipt stamp wording switch).
--
-- Rules implemented here:
--   * Every settings RPC: require_full_access(), settings.manage (Owner only) and FRESH MFA.
--   * business_settings has no direct write path (grants were revoked in 0004); these RPCs are the only way.
--   * Bank details: a change takes effect 24 hours after the request. The old details stay in use until then; one pending
--     change at a time; the Owner can cancel; an alert row is written when it is requested and when it activates.
--     First-time setup (no bank details saved yet) is exempt from the delay. Every change is audited with before and after.
--   * Activation is lazy and exact: every mutating RPC starts with require_full_access(), which now activates a due change
--     first, so no document can be issued with details that should already have been replaced.
--   * A numbering prefix can never reuse a prefix that an existing document number already carries, or two documents could
--     end up with the same number.

-- 1. Pending bank-detail changes ----------------------------------------------------------------------------------------
create table bank_detail_changes (
  id uuid primary key default gen_random_uuid(),
  bank_name text not null check (btrim(bank_name) <> '' and length(bank_name) <= 100),
  account_name text not null check (btrim(account_name) <> '' and length(account_name) <= 200),
  account_number text not null check (account_number ~ '^[0-9]{10}$'),
  requested_by uuid not null references profiles (user_id),
  requested_at timestamptz not null default now(),
  effective_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'active', 'cancelled')),
  resolved_at timestamptz,
  resolved_by uuid references profiles (user_id),
  check (effective_at >= requested_at),
  check ((status = 'pending') = (resolved_at is null))
);
create unique index bank_detail_changes_one_pending on bank_detail_changes ((true)) where status = 'pending';

create function bank_detail_changes_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if old.status <> 'pending' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if new.status = 'pending'
     or (new.id, new.bank_name, new.account_name, new.account_number, new.requested_by, new.requested_at, new.effective_at)
        is distinct from (old.id, old.bank_name, old.account_name, old.account_number, old.requested_by, old.requested_at, old.effective_at) then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger bank_detail_changes_guard before update or delete on bank_detail_changes
  for each row execute function bank_detail_changes_guard();
create trigger bank_detail_changes_no_truncate before truncate on bank_detail_changes
  for each statement execute function forbid_change();

-- 2. Owner alerts: the in-app list and the source for the email sender (the sender is a later batch) --------------------
create table owner_alerts (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('BANK_CHANGE_REQUESTED', 'BANK_CHANGE_ACTIVATED')),
  payload jsonb not null,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  emailed_at timestamptz
);
create function owner_alerts_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if (new.id, new.kind, new.payload, new.created_at) is distinct from (old.id, old.kind, old.payload, old.created_at) then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger owner_alerts_guard before update or delete on owner_alerts
  for each row execute function owner_alerts_guard();
create trigger owner_alerts_no_truncate before truncate on owner_alerts
  for each statement execute function forbid_change();

alter table bank_detail_changes enable row level security;
alter table owner_alerts enable row level security;
revoke all on bank_detail_changes, owner_alerts from public, anon, authenticated;
grant select on bank_detail_changes, owner_alerts to authenticated;
create policy bank_detail_changes_read on bank_detail_changes for select to authenticated using (is_owner());
create policy owner_alerts_read on owner_alerts for select to authenticated using (is_owner());

-- 3. Activation of a due change. Internal; called with the real clock from require_full_access (below) --------------
create function activate_due_bank_change(p_now timestamptz default now()) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare ch bank_detail_changes%rowtype; before_s jsonb;
begin
  select * into ch from bank_detail_changes where status = 'pending' and effective_at <= p_now
    order by requested_at limit 1 for update;
  if not found then return false; end if;
  select jsonb_build_object('bank_name', bank_name, 'account_name', account_name, 'account_number', account_number)
    into before_s from business_settings for update;
  update business_settings set bank_name = ch.bank_name, account_name = ch.account_name, account_number = ch.account_number, updated_at = p_now;
  update bank_detail_changes set status = 'active', resolved_at = p_now where id = ch.id;
  insert into audit_log (actor, action, subject, before, after)
    values (ch.requested_by, 'BANK_CHANGE_ACTIVATED', ch.id::text, before_s,
            jsonb_build_object('bank_name', ch.bank_name, 'account_name', ch.account_name, 'account_number', ch.account_number));
  insert into owner_alerts (kind, payload) values ('BANK_CHANGE_ACTIVATED',
    jsonb_build_object('change_id', ch.id, 'bank_name', ch.bank_name, 'account_name', ch.account_name, 'account_number', ch.account_number));
  return true;
end $$;
revoke execute on function activate_due_bank_change(timestamptz) from public, anon, authenticated;

-- Now volatile: it activates a due change before the caller's own work starts.
create or replace function require_full_access() returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare m text; r text;
begin
  select a.mode, a.reason into m, r from app_access() a;
  if m is distinct from 'full' then
    raise exception 'ACCESS_%', coalesce(r, 'UNKNOWN') using errcode = 'P0001';
  end if;
  perform activate_due_bank_change(now());
end $$;

-- 4. Shared gate -------------------------------------------------------------------------------------------------------
create function require_settings_manage() returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('settings.manage');
  perform require_fresh_mfa();
end $$;
revoke execute on function require_settings_manage() from public, anon, authenticated;

create function settings_snapshot() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(s) - 'id' from business_settings s $$;
revoke execute on function settings_snapshot() from public, anon, authenticated;

-- 5. Read the settings and any pending bank change ---------------------------------------------------------------------
create function get_settings() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform require_settings_manage();
  return jsonb_build_object(
    'settings', settings_snapshot(),
    'pending_bank_change', (select to_jsonb(c) - 'requested_by' - 'resolved_by' - 'resolved_at' - 'status'
                              from bank_detail_changes c where c.status = 'pending'));
end $$;

-- 6. Branding ----------------------------------------------------------------------------------------------------------
-- p_doc keys: business_name, address, phone, email, registration_number, tin. Missing keys keep their value; null or blank clears
-- an optional field (phone, email, registration_number, tin). The name and address can never be blank.
create function save_branding(p_doc jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b jsonb; s business_settings%rowtype;
  v_name text; v_addr text; v_phone text; v_email text; v_reg text; v_tin text;
begin
  perform require_full_access();
  perform require_settings_manage();
  if p_doc is null or jsonb_typeof(p_doc) <> 'object' then raise exception 'DOC_INVALID' using errcode = 'P0001'; end if;
  select * into s from business_settings for update;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  b := settings_snapshot();
  v_name := case when p_doc ? 'business_name' then btrim(coalesce(p_doc ->> 'business_name', '')) else s.business_name end;
  v_addr := case when p_doc ? 'address' then btrim(coalesce(p_doc ->> 'address', '')) else s.address end;
  v_phone := case when p_doc ? 'phone' then nullif(btrim(coalesce(p_doc ->> 'phone', '')), '') else s.phone end;
  v_email := case when p_doc ? 'email' then nullif(btrim(coalesce(p_doc ->> 'email', '')), '') else s.email end;
  v_reg := case when p_doc ? 'registration_number' then nullif(btrim(coalesce(p_doc ->> 'registration_number', '')), '') else s.registration_number end;
  v_tin := case when p_doc ? 'tin' then nullif(btrim(coalesce(p_doc ->> 'tin', '')), '') else s.tin end;
  if v_name = '' then raise exception 'NAME_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_name) > 200 then raise exception 'NAME_TOO_LONG' using errcode = 'P0001'; end if;
  if v_addr = '' then raise exception 'ADDRESS_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_addr) > 300 then raise exception 'ADDRESS_TOO_LONG' using errcode = 'P0001'; end if;
  if length(coalesce(v_phone, '')) > 30 then raise exception 'PHONE_TOO_LONG' using errcode = 'P0001'; end if;
  if v_email is not null and (length(v_email) > 200 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$') then
    raise exception 'EMAIL_INVALID' using errcode = 'P0001';
  end if;
  if length(coalesce(v_reg, '')) > 50 then raise exception 'REGISTRATION_TOO_LONG' using errcode = 'P0001'; end if;
  if length(coalesce(v_tin, '')) > 50 then raise exception 'TIN_TOO_LONG' using errcode = 'P0001'; end if;
  update business_settings set business_name = v_name, address = v_addr, phone = v_phone, email = v_email,
    registration_number = v_reg, tin = v_tin, updated_at = now();
  perform write_audit('SETTINGS_BRANDING', 'business_settings', b, settings_snapshot());
  return settings_snapshot();
end $$;

-- 7. VAT master switch and rate (changing either never alters an issued document: snapshots are frozen) --------------
create function set_vat(p_enabled boolean, p_rate_bp int) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  if p_enabled is null then raise exception 'VAT_FLAG_REQUIRED' using errcode = 'P0001'; end if;
  if p_rate_bp is null or p_rate_bp < 0 or p_rate_bp > 10000 then raise exception 'VAT_RATE_INVALID' using errcode = 'P0001'; end if;
  perform 1 from business_settings for update;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  b := settings_snapshot();
  update business_settings set vat_enabled = p_enabled, vat_rate_bp = p_rate_bp, updated_at = now();
  perform write_audit('SETTINGS_VAT', 'business_settings', b, settings_snapshot());
  return settings_snapshot();
end $$;

-- 8. Numbering prefixes ------------------------------------------------------------------------------------------------
-- p_doc keys: quotation, invoice, receipt, credit_note, waybill (missing keys keep their value). Each is 2 to 6 capital letters.
-- All five stay different from one another, and a prefix that another document type already used in an issued number is refused.
create function save_prefixes(p_doc jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare s business_settings%rowtype; b jsonb; t text; v text; cur text; n_new record;
  newv jsonb := '{}'::jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  if p_doc is null or jsonb_typeof(p_doc) <> 'object' then raise exception 'DOC_INVALID' using errcode = 'P0001'; end if;
  select * into s from business_settings for update;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  b := settings_snapshot();
  foreach t in array array['quotation', 'invoice', 'receipt', 'credit_note', 'waybill'] loop
    cur := case t when 'quotation' then s.prefix_quotation when 'invoice' then s.prefix_invoice when 'receipt' then s.prefix_receipt
                  when 'credit_note' then s.prefix_credit_note else s.prefix_waybill end;
    v := case when p_doc ? t then btrim(coalesce(p_doc ->> t, '')) else cur end;
    if v !~ '^[A-Z]{2,6}$' then raise exception 'PREFIX_INVALID %', t using errcode = 'P0001'; end if;
    if v <> cur and exists (select 1 from documents where number like v || '-%' and doc_type <> t) then
      raise exception 'PREFIX_IN_USE %', t using errcode = 'P0001';
    end if;
    newv := newv || jsonb_build_object(t, v);
  end loop;
  if (select count(distinct x.value) from jsonb_each_text(newv) x) < 5 then
    raise exception 'PREFIX_DUPLICATE' using errcode = 'P0001';
  end if;
  update business_settings set prefix_quotation = newv ->> 'quotation', prefix_invoice = newv ->> 'invoice', prefix_receipt = newv ->> 'receipt',
    prefix_credit_note = newv ->> 'credit_note', prefix_waybill = newv ->> 'waybill', updated_at = now();
  perform write_audit('SETTINGS_PREFIXES', 'business_settings', b, settings_snapshot());
  return settings_snapshot();
end $$;

-- 9. Short-pay cap (default 0 = off) and the receipt stamp wording (D20) ----------------------------------------------
create function set_short_pay_cap(p_kobo bigint) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  if p_kobo is null or p_kobo < 0 or p_kobo > 1000000000000 then raise exception 'CAP_INVALID' using errcode = 'P0001'; end if;
  perform 1 from business_settings for update;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  b := settings_snapshot();
  update business_settings set short_pay_cap_kobo = p_kobo, updated_at = now();
  perform write_audit('SETTINGS_SHORT_PAY_CAP', 'business_settings', b, settings_snapshot());
  return settings_snapshot();
end $$;

create function set_receipt_stamp_always_paid(p_on boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  if p_on is null then raise exception 'FLAG_REQUIRED' using errcode = 'P0001'; end if;
  perform 1 from business_settings for update;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  b := settings_snapshot();
  update business_settings set receipt_stamp_always_paid = p_on, updated_at = now();
  perform write_audit('SETTINGS_RECEIPT_STAMP', 'business_settings', b, settings_snapshot());
  return settings_snapshot();
end $$;

-- 10. Bank details (10.4) ----------------------------------------------------------------------------------------------
-- Returns {status: 'applied' | 'pending', change_id, effective_at}.
create function request_bank_change(p_bank_name text, p_account_name text, p_account_number text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare s business_settings%rowtype; v_bank text; v_acct text; v_num text; v_id uuid; v_eff timestamptz; v_now timestamptz := now();
  v_first boolean; b jsonb;
begin
  perform require_full_access();
  perform require_settings_manage();
  v_bank := btrim(coalesce(p_bank_name, '')); v_acct := btrim(coalesce(p_account_name, ''));
  v_num := regexp_replace(coalesce(p_account_number, ''), '[ \t-]', '', 'g');
  if v_bank = '' then raise exception 'BANK_NAME_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_bank) > 100 then raise exception 'BANK_NAME_TOO_LONG' using errcode = 'P0001'; end if;
  if v_acct = '' then raise exception 'ACCOUNT_NAME_REQUIRED' using errcode = 'P0001'; end if;
  if length(v_acct) > 200 then raise exception 'ACCOUNT_NAME_TOO_LONG' using errcode = 'P0001'; end if;
  if v_num !~ '^[0-9]{10}$' then raise exception 'ACCOUNT_NUMBER_INVALID' using errcode = 'P0001'; end if;
  select * into s from business_settings for update;
  if not found then raise exception 'SETTINGS_MISSING' using errcode = 'P0001'; end if;
  if exists (select 1 from bank_detail_changes where status = 'pending') then
    raise exception 'BANK_CHANGE_PENDING' using errcode = 'P0001';
  end if;
  if (s.bank_name, s.account_name, s.account_number) is not distinct from (v_bank, v_acct, v_num) then
    raise exception 'BANK_UNCHANGED' using errcode = 'P0001';
  end if;
  v_first := btrim(coalesce(s.bank_name, '')) = '' and btrim(coalesce(s.account_name, '')) = '' and btrim(coalesce(s.account_number, '')) = '';
  b := jsonb_build_object('bank_name', s.bank_name, 'account_name', s.account_name, 'account_number', s.account_number);
  if v_first then
    -- Onboarding is exempt from the delay.
    update business_settings set bank_name = v_bank, account_name = v_acct, account_number = v_num, updated_at = v_now;
    perform write_audit('BANK_FIRST_SETUP', 'business_settings', b,
      jsonb_build_object('bank_name', v_bank, 'account_name', v_acct, 'account_number', v_num));
    return jsonb_build_object('status', 'applied', 'change_id', null, 'effective_at', v_now);
  end if;
  v_eff := v_now + interval '24 hours';
  insert into bank_detail_changes (bank_name, account_name, account_number, requested_by, requested_at, effective_at)
    values (v_bank, v_acct, v_num, auth.uid(), v_now, v_eff) returning id into v_id;
  perform write_audit('BANK_CHANGE_REQUESTED', v_id::text, b,
    jsonb_build_object('bank_name', v_bank, 'account_name', v_acct, 'account_number', v_num, 'effective_at', v_eff));
  insert into owner_alerts (kind, payload) values ('BANK_CHANGE_REQUESTED',
    jsonb_build_object('change_id', v_id, 'bank_name', v_bank, 'account_name', v_acct, 'account_number', v_num, 'effective_at', v_eff));
  return jsonb_build_object('status', 'pending', 'change_id', v_id, 'effective_at', v_eff);
end $$;

create function cancel_bank_change(p_change_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare ch bank_detail_changes%rowtype;
begin
  perform require_full_access();
  perform require_settings_manage();
  select * into ch from bank_detail_changes where id = p_change_id for update;
  if not found then raise exception 'CHANGE_NOT_FOUND' using errcode = 'P0001'; end if;
  if ch.status <> 'pending' then raise exception 'CHANGE_NOT_PENDING' using errcode = 'P0001'; end if;
  update bank_detail_changes set status = 'cancelled', resolved_at = now(), resolved_by = auth.uid() where id = ch.id;
  perform write_audit('BANK_CHANGE_CANCELLED', ch.id::text,
    jsonb_build_object('bank_name', ch.bank_name, 'account_name', ch.account_name, 'account_number', ch.account_number), null);
end $$;

-- 11. Privileges --------------------------------------------------------------------------------------------------------
revoke all on function get_settings(), save_branding(jsonb), set_vat(boolean, int), save_prefixes(jsonb), set_short_pay_cap(bigint),
  set_receipt_stamp_always_paid(boolean), request_bank_change(text, text, text), cancel_bank_change(uuid) from public, anon;
grant execute on function get_settings(), save_branding(jsonb), set_vat(boolean, int), save_prefixes(jsonb), set_short_pay_cap(bigint),
  set_receipt_stamp_always_paid(boolean), request_bank_change(text, text, text), cancel_bank_change(uuid) to authenticated;
