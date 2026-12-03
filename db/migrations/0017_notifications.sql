-- 0017_notifications.sql
-- Playbook 9.4 (renewal reminders at C7 = 30, 7 and 1 days before the end, email plus an in-app banner), 10.4 (the Owner is alerted by email AND
-- in the app when bank details are requested and when they activate), 7.4 (stuck render alerts), 12 (email provider).
--
-- The database never sends mail. It writes an OUTBOX of messages; a small sender (an edge function or scheduled job, running as the
-- `email_worker` role) claims them, sends through the email provider, and reports back. That keeps a provider outage from ever touching
-- a document, a payment or access: a failed email is retried, then shown to the Owner in the app.
--
-- What is deliberately NOT here: customer emails (share links go by the Owner's own WhatsApp or email client, 7.8), WhatsApp, and the
-- Developer's reminder monitor (the Developer is not a profile; that monitor lives outside this database).
-- The recipient is a ROLE ('owner'), not an address: the sender looks the Owner's address up in the sign-in system, so no address is
-- copied into this database.

alter table owner_alerts drop constraint owner_alerts_kind_check;
alter table owner_alerts add constraint owner_alerts_kind_check
  check (kind in ('BANK_CHANGE_REQUESTED', 'BANK_CHANGE_ACTIVATED', 'RENDER_STUCK', 'RENDER_MISMATCH', 'EMAIL_FAILED'));

create role email_worker nologin;

-- 1. The outbox ---------------------------------------------------------------------------------------------------------------
create table email_outbox (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('OWNER_ALERT', 'SUBSCRIPTION_REMINDER')),
  recipient text not null check (recipient = 'owner'),
  subject text not null check (btrim(subject) <> '' and length(subject) <= 200),
  body text not null check (btrim(body) <> '' and length(body) <= 5000),
  dedupe_key text not null unique check (length(dedupe_key) <= 200),
  source_alert_id bigint references owner_alerts (id),
  status text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed')),
  attempts int not null default 0 check (attempts between 0 and 5),
  run_after timestamptz not null default now(),
  locked_until timestamptz,
  provider_ref text check (provider_ref is null or length(provider_ref) <= 200),
  sent_at timestamptz,
  last_error text check (last_error is null or length(last_error) <= 500),
  created_at timestamptz not null default now(),
  check ((status = 'sent') = (sent_at is not null))
);
create index email_outbox_due_idx on email_outbox (run_after, id) where status in ('queued', 'sending');
create function email_outbox_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if (new.id, new.kind, new.recipient, new.subject, new.body, new.dedupe_key, new.source_alert_id, new.created_at)
       is distinct from (old.id, old.kind, old.recipient, old.subject, old.body, old.dedupe_key, old.source_alert_id, old.created_at)
     or old.status in ('sent', 'failed') then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger email_outbox_guard before update or delete on email_outbox for each row execute function email_outbox_guard();
create trigger email_outbox_no_truncate before truncate on email_outbox for each statement execute function forbid_change();
alter table email_outbox enable row level security;
revoke all on email_outbox from public, anon, authenticated;                                                            -- nobody reads it directly

-- 2. The words ----------------------------------------------------------------------------------------------------------------
-- Account numbers are masked in mail (last four digits only); the full number is visible only inside the app.
create function lagos_stamp(p_ts timestamptz) returns text
language sql immutable as $$ select to_char(p_ts at time zone 'Africa/Lagos', 'DD Mon YYYY HH24:MI') || ' (Lagos time)' $$;
create function lagos_day(p_ts timestamptz) returns text
language sql immutable as $$ select to_char(p_ts at time zone 'Africa/Lagos', 'DD Mon YYYY') $$;
create function mask_account(p_number text) returns text
language sql immutable as $$ select case when p_number is null or length(p_number) < 4 then '****' else '****' || right(p_number, 4) end $$;

create function alert_email_text(p_kind text, p_payload jsonb) returns jsonb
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
    else null end;
end $$;
revoke all on function lagos_stamp(timestamptz), lagos_day(timestamptz), mask_account(text), alert_email_text(text, jsonb) from public, anon, authenticated;

-- 3. Producers ----------------------------------------------------------------------------------------------------------------
-- Every owner alert becomes one email, once. EMAIL_FAILED is never emailed (it would announce an email failure by email).
create function queue_owner_alert_emails() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare a owner_alerts%rowtype; v_txt jsonb; v_n int := 0;
begin
  for a in select * from owner_alerts where kind <> 'EMAIL_FAILED' and emailed_at is null order by id loop
    v_txt := alert_email_text(a.kind, a.payload);
    continue when v_txt is null;
    insert into email_outbox (kind, recipient, subject, body, dedupe_key, source_alert_id)
      values ('OWNER_ALERT', 'owner', v_txt ->> 'subject', v_txt ->> 'body', 'ALERT:' || a.id, a.id)
      on conflict (dedupe_key) do nothing;
    if found then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end $$;

-- Reminders: at most one email per (end date, threshold). Only the most urgent threshold already passed is considered, so a sender that
-- was down for ten days sends one message ("ends in 5 days"), not a burst. Nothing after the end date, nothing while paused.
create function queue_subscription_reminders_core(p_now timestamptz) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare s subscription%rowtype; c commercial_config%rowtype; v_end timestamptz; v_end_day date; v_today date; v_left int; v_d int; v_subject text; v_body text; v_what text;
begin
  select * into s from subscription; select * into c from commercial_config;
  if s.id is null or c.id is null or s.paused_at is not null then return 0; end if;
  v_end := case s.plan when 'trial' then s.trial_ends_at else s.current_period_end end;
  v_end_day := (v_end at time zone 'Africa/Lagos')::date;
  v_today := (p_now at time zone 'Africa/Lagos')::date;
  v_left := v_end_day - v_today;
  if v_left < 0 then return 0; end if;
  select min(d) into v_d from unnest(c.reminder_days) d where d >= v_left and d >= 0;
  if v_d is null then return 0; end if;
  v_what := case s.plan when 'trial' then 'free trial' else 'subscription' end;
  v_subject := case when v_left = 0 then 'Hestrum DocGen: your ' || v_what || ' ends today'
                    when v_left = 1 then 'Hestrum DocGen: your ' || v_what || ' ends tomorrow'
                    else 'Hestrum DocGen: your ' || v_what || ' ends in ' || v_left || ' days' end;
  v_body := 'Your ' || v_what || ' ends on ' || lagos_day(v_end) || '.' ||
            E'\n\nRenew before that date to keep full access. After it, the app becomes read-only for ' || c.grace_days || ' days (you can still view and download), and then it is blocked except for renewal and exporting your data.' ||
            E'\n\nNothing is deleted. All your documents stay safe and return the moment you renew. To renew, contact your Developer.';
  insert into email_outbox (kind, recipient, subject, body, dedupe_key)
    values ('SUBSCRIPTION_REMINDER', 'owner', v_subject, v_body, 'SUBREM:' || s.plan || ':' || v_end_day || ':' || v_d)
    on conflict (dedupe_key) do nothing;
  return case when found then 1 else 0 end;
end $$;
revoke all on function queue_subscription_reminders_core(timestamptz) from public, anon, authenticated;
create function queue_subscription_reminders() returns int
language sql security definer set search_path = public, pg_temp as $$ select queue_subscription_reminders_core(now()) $$;

-- 4. The sender's side ----------------------------------------------------------------------------------------------------------
-- Lease 5 minutes. Up to 5 attempts, waiting 1, 5, 15 and 60 minutes between them. After the last failure the Owner sees it in the app.
create function email_claim_batch(p_limit int default 10) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare e email_outbox%rowtype; v_out jsonb := '[]'::jsonb; v_n int := 0;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  loop
    exit when v_n >= p_limit;
    select * into e from email_outbox
      where (status = 'queued' and run_after <= now()) or (status = 'sending' and locked_until <= now())
      order by run_after, id limit 1 for update skip locked;
    exit when not found;
    if e.attempts >= 5 then
      perform email_give_up(e.id, 'LEASE_EXPIRED_AFTER_LAST_ATTEMPT');
      continue;
    end if;
    update email_outbox set status = 'sending', attempts = e.attempts + 1, locked_until = now() + interval '5 minutes' where id = e.id;
    v_out := v_out || jsonb_build_array(jsonb_build_object('id', e.id, 'attempt', e.attempts + 1, 'recipient', e.recipient, 'subject', e.subject, 'body', e.body));
    v_n := v_n + 1;
  end loop;
  return v_out;
end $$;

create function email_give_up(p_id bigint, p_error text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare e email_outbox%rowtype;
begin
  select * into e from email_outbox where id = p_id for update;
  update email_outbox set status = 'failed', locked_until = null, last_error = left(coalesce(nullif(btrim(p_error), ''), 'SEND_FAILED'), 500) where id = e.id;
  insert into owner_alerts (kind, payload) values ('EMAIL_FAILED', jsonb_build_object('email_id', e.id, 'email_kind', e.kind, 'subject', e.subject, 'last_error', left(coalesce(p_error, ''), 200)));
end $$;
revoke all on function email_give_up(bigint, text) from public, anon, authenticated;

create function email_mark_sent(p_id bigint, p_attempt int, p_provider_ref text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare e email_outbox%rowtype;
begin
  select * into e from email_outbox where id = p_id for update;
  if not found then raise exception 'EMAIL_NOT_FOUND' using errcode = 'P0001'; end if;
  if e.status <> 'sending' or e.attempts <> p_attempt then raise exception 'EMAIL_LEASE_LOST' using errcode = 'P0001'; end if;
  update email_outbox set status = 'sent', sent_at = now(), locked_until = null, last_error = null, provider_ref = left(nullif(btrim(coalesce(p_provider_ref, '')), ''), 200) where id = e.id;
  if e.source_alert_id is not null then update owner_alerts set emailed_at = now() where id = e.source_alert_id and emailed_at is null; end if;
end $$;

create function email_mark_failed(p_id bigint, p_attempt int, p_error text) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare e email_outbox%rowtype;
begin
  select * into e from email_outbox where id = p_id for update;
  if not found then raise exception 'EMAIL_NOT_FOUND' using errcode = 'P0001'; end if;
  if e.status <> 'sending' or e.attempts <> p_attempt then raise exception 'EMAIL_LEASE_LOST' using errcode = 'P0001'; end if;
  if e.attempts >= 5 then perform email_give_up(e.id, p_error); return 'failed'; end if;
  update email_outbox set status = 'queued', locked_until = null, last_error = left(coalesce(nullif(btrim(p_error), ''), 'SEND_FAILED'), 500),
    run_after = now() + case e.attempts when 1 then interval '1 minute' when 2 then interval '5 minutes' when 3 then interval '15 minutes' else interval '60 minutes' end
    where id = e.id;
  return 'queued';
end $$;

-- 5. The Owner's side (in the app) ---------------------------------------------------------------------------------------------
-- Reading and dismissing alerts is never blocked by the subscription state: a security alert must stay visible and acknowledgeable.
create function list_owner_alerts(p_unread_only boolean default false, p_limit int default 50) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not is_owner() then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 200 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  return jsonb_build_object(
    'unread', (select count(*) from owner_alerts where read_at is null),
    'items', coalesce((select jsonb_agg(to_jsonb(x) order by x.created_at desc, x.id desc) from (
      select id, kind, payload, created_at, read_at, emailed_at from owner_alerts
      where not coalesce(p_unread_only, false) or read_at is null order by created_at desc, id desc limit p_limit) x), '[]'::jsonb));
end $$;

create function mark_alert_read(p_id bigint) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not is_owner() then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  perform 1 from owner_alerts where id = p_id;
  if not found then raise exception 'ALERT_NOT_FOUND' using errcode = 'P0001'; end if;
  update owner_alerts set read_at = now() where id = p_id and read_at is null;
end $$;

create function mark_all_alerts_read() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_n int;
begin
  if not is_owner() then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  with u as (update owner_alerts set read_at = now() where read_at is null returning 1) select count(*) into v_n from u;
  return v_n;
end $$;

-- The banner every signed-in person sees. days_left counts Lagos calendar days to the end date (negative once it has passed).
create function subscription_banner() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare s subscription%rowtype; c commercial_config%rowtype; v_end timestamptz; v_left int; v_mode text; v_reason text; v_max int;
begin
  if auth.uid() is null or not exists (select 1 from profiles where user_id = auth.uid() and active) then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  select * into s from subscription; select * into c from commercial_config;
  select a.mode, a.reason into v_mode, v_reason from app_access() a;
  if s.id is null or c.id is null then return jsonb_build_object('mode', v_mode, 'reason', v_reason, 'show', true, 'level', 'danger', 'ends_on', null, 'days_left', null, 'grace_ends_on', null); end if;
  v_end := case s.plan when 'trial' then s.trial_ends_at else s.current_period_end end;
  v_left := (v_end at time zone 'Africa/Lagos')::date - (now() at time zone 'Africa/Lagos')::date;
  select max(d) into v_max from unnest(c.reminder_days) d;
  return jsonb_build_object('mode', v_mode, 'reason', v_reason, 'plan', s.plan,
    'ends_on', (v_end at time zone 'Africa/Lagos')::date, 'days_left', v_left,
    'grace_ends_on', ((v_end + make_interval(days => c.grace_days)) at time zone 'Africa/Lagos')::date,
    'show', v_mode <> 'full' or v_left <= coalesce(v_max, 0),
    'level', case when v_mode = 'blocked' then 'danger' when v_mode = 'read_only' or v_left <= 1 then 'warning' else 'info' end);
end $$;

-- 6. Privileges ----------------------------------------------------------------------------------------------------------------
grant usage on schema auth to email_worker;
revoke all on function queue_owner_alert_emails(), queue_subscription_reminders(), email_claim_batch(int), email_mark_sent(bigint, int, text), email_mark_failed(bigint, int, text) from public, anon, authenticated;
grant execute on function queue_owner_alert_emails(), queue_subscription_reminders(), email_claim_batch(int), email_mark_sent(bigint, int, text), email_mark_failed(bigint, int, text) to email_worker;
revoke all on function list_owner_alerts(boolean, int), mark_alert_read(bigint), mark_all_alerts_read(), subscription_banner() from public, anon;
grant execute on function list_owner_alerts(boolean, int), mark_alert_read(bigint), mark_all_alerts_read(), subscription_banner() to authenticated;
