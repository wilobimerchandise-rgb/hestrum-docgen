-- 0028_chain_anchor.sql
-- Playbook 10.3 "Log integrity: prevent, detect and anchor", and the Appendix B hash-chain pattern.
--   Prevent: already in place (insert-only tables, triggers, revoked grants: 0001, 0002, 0004).
--   Detect:  "a weekly job verifies both chains and alerts on a mismatch". Built here: run_weekly_chain_check().
--   Anchor:  "each week the system emails the latest chain hashes to the Owner and to an independent mailbox, and ships logs to a sink the Developer
--            cannot rewrite". Built here: the two anchor emails (queued in the existing outbox, 0017) and log_ship_batch() for the shipper.
--   Residual risk (the playbook says it plainly): a database superuser can disable a trigger. Nothing here claims edits are impossible; it makes an
--   edit detectable, and puts the evidence (the emails and the sink) where the Developer cannot reach it.
--
-- Choices that are this build's own (the playbook gives the goal, not the steps):
--   1. A chain alone cannot show that the NEWEST row was deleted (nothing after it points back). So every weekly check also compares with the previous
--      week's record: the row that was the head must still be there with the same hash, and the number of rows up to it must be the same. This is
--      what makes truncating the tail visible.
--   2. The audit log has no hash chain (the playbook's chains are the issued snapshots and the maintenance log). It is protected by the insert-only
--      triggers and, here, by the same weekly count check and by shipping it to the sink.
--   3. One check per Lagos week (Monday to Sunday). Running the job twice in a week changes nothing and sends nothing twice.
--   4. The independent mailbox is a RECIPIENT ROLE ('anchor_mailbox'), like 'owner': no address is stored in this database. The sender resolves it
--      from its own secret, so the Developer cannot quietly point it at his own address from here.
--   5. A mismatch also raises an in-app alert and an alert email to the Owner (the existing alert path), besides the anchor email itself.
--   6. The scheduled job runs as email_worker (it only queues emails, like the reminders). Shipping logs uses its own role, log_shipper, because it can
--      read the whole audit and maintenance logs and should not share the email sender's powers.
-- Not here: the actual email provider, the sink account (an object-locked bucket or a trustee's log service: a decision for the Owner), and the schedule.

create role log_shipper nologin;

-- 1. One record per week ---------------------------------------------------------------------------------------------------------------------
create table chain_checks (
  id bigint generated always as identity primary key,
  week_start date not null unique,                                              -- the Lagos Monday of the week
  checked_at timestamptz not null default now(),
  snapshot_count bigint not null check (snapshot_count >= 0),
  snapshot_last_seq bigint,
  snapshot_head text not null check (snapshot_head ~ '^[0-9a-f]{64}$'),
  maintenance_count bigint not null check (maintenance_count >= 0),
  maintenance_last_id bigint,
  maintenance_head text not null check (maintenance_head ~ '^[0-9a-f]{64}$'),
  audit_count bigint not null check (audit_count >= 0),
  audit_last_id bigint,
  problems text[] not null default '{}' check (problems <@ array['SNAPSHOT_CHAIN', 'MAINTENANCE_CHAIN', 'SNAPSHOT_CONTINUITY', 'MAINTENANCE_CONTINUITY', 'AUDIT_CONTINUITY']),
  ok boolean not null check (ok = (cardinality(problems) = 0)),
  check ((snapshot_count = 0) = (snapshot_last_seq is null)),
  check ((maintenance_count = 0) = (maintenance_last_id is null)),
  check ((audit_count = 0) = (audit_last_id is null))
);
create trigger chain_checks_insert_only before update or delete on chain_checks for each row execute function forbid_change();
create trigger chain_checks_no_truncate before truncate on chain_checks for each statement execute function forbid_change();
alter table chain_checks enable row level security;
revoke all on chain_checks from public, anon, authenticated;

-- 2. The outbox and the alert kinds learn the new messages -----------------------------------------------------------------------------------------
alter table email_outbox drop constraint email_outbox_kind_check;
alter table email_outbox add constraint email_outbox_kind_check check (kind in ('OWNER_ALERT', 'SUBSCRIPTION_REMINDER', 'CHAIN_ANCHOR'));
alter table email_outbox drop constraint email_outbox_recipient_check;
alter table email_outbox add constraint email_outbox_recipient_check
  check (recipient in ('owner', 'anchor_mailbox') and (recipient = 'owner' or kind = 'CHAIN_ANCHOR'));    -- only anchors may go to the independent mailbox
alter table owner_alerts drop constraint owner_alerts_kind_check;
alter table owner_alerts add constraint owner_alerts_kind_check
  check (kind in ('BANK_CHANGE_REQUESTED', 'BANK_CHANGE_ACTIVATED', 'RENDER_STUCK', 'RENDER_MISMATCH', 'EMAIL_FAILED', 'CHAIN_MISMATCH'));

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
    else null end;
end $$;
revoke all on function alert_email_text(text, jsonb) from public, anon, authenticated;

-- The anchor email: what a person needs to check a record later, in plain words. Same text to both mailboxes.
create function anchor_email_text(c chain_checks) returns jsonb
language plpgsql immutable as $$
declare v_result text;
begin
  v_result := case when c.ok then 'All checks passed.'
    else 'PROBLEM FOUND: ' || (select string_agg(case x when 'SNAPSHOT_CHAIN' then 'the chain of issued documents does not add up'
        when 'MAINTENANCE_CHAIN' then 'the Developer maintenance log does not add up'
        when 'SNAPSHOT_CONTINUITY' then 'an issued document that existed last week is missing or changed'
        when 'MAINTENANCE_CONTINUITY' then 'a maintenance log entry that existed last week is missing or changed'
        when 'AUDIT_CONTINUITY' then 'an audit log entry that existed last week is missing' else x end, '; ') from unnest(c.problems) x) || '.' end;
  return jsonb_build_object(
    'subject', case when c.ok then 'Hestrum DocGen weekly records anchor: all checks passed (week of ' || to_char(c.week_start, 'DD Mon YYYY') || ')'
                    else 'Hestrum DocGen weekly records anchor: PROBLEM FOUND (week of ' || to_char(c.week_start, 'DD Mon YYYY') || ')' end,
    'body', 'Weekly records anchor for the week starting Monday ' || to_char(c.week_start, 'DD Mon YYYY') || E'.\nChecked on ' || lagos_stamp(c.checked_at) || E'.\n\n' ||
            'Result: ' || v_result || E'\n\n' ||
            'Issued documents: ' || c.snapshot_count || case when c.snapshot_last_seq is null then '' else ' (last chain number ' || c.snapshot_last_seq || ')' end || E'\n' ||
            '  latest hash: ' || c.snapshot_head || E'\n' ||
            'Developer maintenance log: ' || c.maintenance_count || case when c.maintenance_last_id is null then '' else ' entries (last entry ' || c.maintenance_last_id || ')' end || E'\n' ||
            '  latest hash: ' || c.maintenance_head || E'\n' ||
            'Audit log: ' || c.audit_count || case when c.audit_last_id is null then '' else ' entries (last entry ' || c.audit_last_id || ')' end || E'\n\n' ||
            'Keep this email. If anyone later says a past record was changed, these counts and hashes can be compared with the database: a record that existed on this date cannot change or disappear without the hashes or the counts no longer matching.');
end $$;
revoke all on function anchor_email_text(chain_checks) from public, anon, authenticated;

-- 3. The weekly job --------------------------------------------------------------------------------------------------------------------------------
-- The clock is a parameter so tests can move it; the public wrapper below always passes now().
create function run_weekly_chain_check_core(p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_week date := date_trunc('week', p_now at time zone 'Africa/Lagos')::date;
  v_zero constant text := repeat('0', 64);
  prev chain_checks%rowtype; c chain_checks%rowtype;
  s_count bigint; s_last bigint; s_head text; m_count bigint; m_last bigint; m_head text; a_count bigint; a_last bigint;
  v_problems text[] := '{}'; v_txt jsonb; v_id bigint;
begin
  perform pg_advisory_xact_lock(7006, 0);
  select * into c from chain_checks where week_start = v_week;
  if found then
    return jsonb_build_object('week_start', v_week, 'already_done', true, 'ok', c.ok, 'problems', to_jsonb(c.problems));
  end if;
  select * into prev from chain_checks order by id desc limit 1;

  select count(*), max(chain_seq) into s_count, s_last from documents where chain_seq is not null;
  select snapshot_hash into s_head from documents where chain_seq = s_last;
  select count(*), max(id) into m_count, m_last from maintenance_log;
  select row_hash into m_head from maintenance_log where id = m_last;
  select count(*), max(id) into a_count, a_last from audit_log;

  -- Detect 1: each chain adds up from its first row to its last.
  if not verify_snapshot_chain() then v_problems := array_append(v_problems, 'SNAPSHOT_CHAIN'); end if;
  if not verify_maintenance_chain() then v_problems := array_append(v_problems, 'MAINTENANCE_CHAIN'); end if;
  -- Detect 2: last week's head is still there, unchanged, with the same number of rows up to it (catches a deleted tail).
  if prev.id is not null then
    if prev.snapshot_count > 0 and not (
         exists (select 1 from documents where chain_seq = prev.snapshot_last_seq and snapshot_hash = prev.snapshot_head)
         and (select count(*) from documents where chain_seq <= prev.snapshot_last_seq) = prev.snapshot_count) then
      v_problems := array_append(v_problems, 'SNAPSHOT_CONTINUITY');
    end if;
    if prev.maintenance_count > 0 and not (
         exists (select 1 from maintenance_log where id = prev.maintenance_last_id and row_hash = prev.maintenance_head)
         and (select count(*) from maintenance_log where id <= prev.maintenance_last_id) = prev.maintenance_count) then
      v_problems := array_append(v_problems, 'MAINTENANCE_CONTINUITY');
    end if;
    if prev.audit_count > 0 and (select count(*) from audit_log where id <= prev.audit_last_id) <> prev.audit_count then
      v_problems := array_append(v_problems, 'AUDIT_CONTINUITY');
    end if;
  end if;

  insert into chain_checks (week_start, checked_at, snapshot_count, snapshot_last_seq, snapshot_head, maintenance_count, maintenance_last_id, maintenance_head,
                            audit_count, audit_last_id, problems, ok)
    values (v_week, p_now, s_count, s_last, coalesce(s_head, v_zero), m_count, m_last, coalesce(m_head, v_zero), a_count, a_last, v_problems, cardinality(v_problems) = 0)
    returning * into c;

  -- Alert: in the app and by email, through the existing alert path.
  if not c.ok then
    insert into owner_alerts (kind, payload) values ('CHAIN_MISMATCH', jsonb_build_object('week_start', v_week, 'problems', to_jsonb(v_problems)));
  end if;
  -- Anchor: the same message to the Owner and to the independent mailbox. Queued once per week and recipient.
  v_txt := anchor_email_text(c);
  insert into email_outbox (kind, recipient, subject, body, dedupe_key)
    values ('CHAIN_ANCHOR', 'owner', v_txt ->> 'subject', v_txt ->> 'body', 'ANCHOR:' || v_week || ':owner'),
           ('CHAIN_ANCHOR', 'anchor_mailbox', v_txt ->> 'subject', v_txt ->> 'body', 'ANCHOR:' || v_week || ':anchor_mailbox')
    on conflict (dedupe_key) do nothing;
  return jsonb_build_object('week_start', v_week, 'already_done', false, 'ok', c.ok, 'problems', to_jsonb(c.problems),
    'snapshot_count', c.snapshot_count, 'maintenance_count', c.maintenance_count, 'audit_count', c.audit_count);
end $$;
revoke all on function run_weekly_chain_check_core(timestamptz) from public, anon, authenticated;

create function run_weekly_chain_check() returns jsonb
language sql security definer set search_path = public, pg_temp as $$ select run_weekly_chain_check_core(now()) $$;

-- The Owner sees the history (same gate as reading the audit log). Never blocked by the subscription state: reading is always allowed.
create function list_chain_checks(p_limit int default 20)
returns table (week_start date, checked_at timestamptz, ok boolean, problems text[], snapshot_count bigint, snapshot_head text,
               maintenance_count bigint, maintenance_head text, audit_count bigint, audit_last_id bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform require_capability('audit.view');
  return query
    select k.week_start, k.checked_at, k.ok, k.problems, k.snapshot_count, k.snapshot_head, k.maintenance_count, k.maintenance_head, k.audit_count, k.audit_last_id
    from chain_checks k order by k.week_start desc limit least(greatest(coalesce(p_limit, 20), 1), 200);
end $$;

-- 4. Shipping logs to the sink ------------------------------------------------------------------------------------------------------------------------
-- Stateless: the shipper keeps its own cursors, sends what it gets to the sink, and asks again from the last ids. Rows come in id order.
-- The sink belongs to the Owner or a trustee. It receives the same before/after details the audit log holds, so it must be private to them.
create function log_ship_batch(p_after_audit bigint default 0, p_after_maintenance bigint default 0, p_limit int default 500) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_a jsonb; v_m jsonb; v_a_n int; v_m_n int; v_more boolean;
begin
  if p_after_audit is null or p_after_audit < 0 or p_after_maintenance is null or p_after_maintenance < 0 then raise exception 'CURSOR_INVALID' using errcode = 'P0001'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 1000 then raise exception 'LIMIT_INVALID' using errcode = 'P0001'; end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]'::jsonb), count(*) into v_a, v_a_n from
    (select id, actor, action, subject, before, after, created_at from audit_log where id > p_after_audit order by id limit p_limit) x;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]'::jsonb), count(*) into v_m, v_m_n from
    (select id, actor, action, reason, ticket, before, after, prev_hash, row_hash, created_at from maintenance_log where id > p_after_maintenance order by id limit p_limit) x;
  v_more := v_a_n = p_limit or v_m_n = p_limit;
  return jsonb_build_object('audit', v_a, 'maintenance', v_m,
    'audit_next', coalesce((v_a -> (v_a_n - 1) ->> 'id')::bigint, p_after_audit),
    'maintenance_next', coalesce((v_m -> (v_m_n - 1) ->> 'id')::bigint, p_after_maintenance), 'more', v_more);
end $$;

-- 5. Privileges --------------------------------------------------------------------------------------------------------------------------------------
grant usage on schema auth to log_shipper;
revoke all on function run_weekly_chain_check(), list_chain_checks(int), log_ship_batch(bigint, bigint, int) from public, anon, authenticated;
grant execute on function run_weekly_chain_check() to email_worker;
grant execute on function list_chain_checks(int) to authenticated;
grant execute on function log_ship_batch(bigint, bigint, int) to log_shipper;
