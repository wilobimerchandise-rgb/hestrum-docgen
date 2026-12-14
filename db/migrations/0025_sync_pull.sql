-- 0025_sync_pull.sql
-- Playbook 12.3 (sync_pull: "any signed-in device") and 12.6 ("sync cursors"). The playbook names the operation and the cursor but does not say how
-- they work; the design below is the build's own choice and is recorded in the README.
--
-- What the phone downloads: every document it is allowed to see, in the order the server changed them, a page at a time.
--   * A change feed: `doc_changes` holds ONE row per document with a global, ever-growing number (`seq`). Triggers move a document to the
--     front of the feed whenever the document row changes (a change to a draft's lines changes its revision, which is a change to the row)
--     or, for waybills, whenever its waybill row or waybill lines change. The cursor the phone keeps is that number,
--     as a string of digits.
--   * Settling delay: a change becomes visible to pull 5 seconds after it was made, and the feed stops at the first change that has not settled.
--     Two transactions that run at the same moment can take their numbers in one order and commit in the other; without this a phone could
--     move its cursor past a change that had not been committed yet and never see it. (A transaction that stays open for longer than 5 seconds
--     is not covered. The application never holds one open that long.)
--   * Who sees what: exactly the `documents_read` policy (0008): the Owner, the creator, anyone with draft.view_all, and waybill staff for
--     submitted waybills. A hidden document is absent. The cursor moves over hidden changes too, so a person only learns that "something
--     changed", never what.
--   * Revoked device, deactivated user, unknown device: refused, nothing sent. Reading does not need an active subscription (like every view).
--   * What is in each item: the fields the phone needs to show and to approve. Invoices and quotations that are still drafts or pending carry
--     their lines; issued ones carry the totals (whole kobo as strings) but not the lines (the issued PDF is the record of those). Waybills carry
--     their waybill row and lines. Customer names are read when the page is built, so a renamed customer shows on the next change to the
--     document, not before.
--   * There is no way to delete an issued document, and no delete path for drafts exists yet. When one is added, this feed must carry a
--     tombstone for it; the README lists that as an open item.
--   Not here: customers and the item catalogue (batch 36).

-- 1. The feed --------------------------------------------------------------------------------------------------------------------------
create sequence doc_change_seq;
create table doc_changes (
  document_id uuid primary key references documents (id) on delete cascade,
  seq bigint not null unique,
  changed_at timestamptz not null default clock_timestamp()
);
alter table doc_changes enable row level security;                              -- no policy, no grant: only the definer functions below touch it
revoke all on doc_changes from public, anon, authenticated;
revoke all on sequence doc_change_seq from public, anon, authenticated;

-- One small function takes the document id; two thin trigger functions find it (the documents table calls it id, the others document_id).
create function doc_changes_touch(v_id uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from documents where id = v_id) then return; end if;                                -- the parent is gone (cascade): nothing to feed
  insert into doc_changes (document_id, seq, changed_at) values (v_id, nextval('doc_change_seq'), clock_timestamp())
    on conflict (document_id) do update set seq = excluded.seq, changed_at = excluded.changed_at;
end $$;
create function doc_changes_on_documents() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin perform doc_changes_touch(new.id); return null; end $$;
create function doc_changes_on_children() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin perform doc_changes_touch(coalesce(new.document_id, old.document_id)); return null; end $$;
revoke all on function doc_changes_touch(uuid), doc_changes_on_documents(), doc_changes_on_children() from public, anon, authenticated;

create trigger doc_changes_documents after insert or update on documents for each row execute function doc_changes_on_documents();
-- No trigger on document_lines: a line of a draft or pending document moves the parent's revision (0024), which is an update of the documents row and
-- reaches the feed through the trigger above; the lines of an issued document cannot change (0004).
create trigger doc_changes_waybills after insert or update or delete on waybills for each row execute function doc_changes_on_children();
create trigger doc_changes_waybill_lines after insert or update or delete on waybill_lines for each row execute function doc_changes_on_children();

-- Documents that exist today enter the feed in the order they were created.
insert into doc_changes (document_id, seq, changed_at)
  select id, nextval('doc_change_seq'), clock_timestamp() - interval '1 minute' from documents order by created_at, id;

-- 2. Pull --------------------------------------------------------------------------------------------------------------------------------
-- Called only by the sync edge function, after it has checked the device's signature. One page: at most 200 changes are scanned.
create function sync_pull(p_device_id uuid, p_cursor text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d devices%rowtype; pr profiles%rowtype; v_cursor bigint; v_stop bigint; v_last bigint; v_more boolean; v_items jsonb; v_set business_settings%rowtype;
  v_thr timestamptz := clock_timestamp() - interval '5 seconds'; v_now timestamptz := now();
begin
  if p_cursor is null then v_cursor := 0;
  elsif p_cursor ~ '^[0-9]{1,18}$' then v_cursor := p_cursor::bigint;
  else raise exception 'CURSOR_INVALID' using errcode = 'P0001'; end if;
  select * into d from devices where id = p_device_id;
  if not found then raise exception 'DEVICE_UNKNOWN' using errcode = 'P0001'; end if;
  if d.revoked_at is not null then raise exception 'DEVICE_REVOKED' using errcode = 'P0001'; end if;
  select * into pr from profiles where user_id = d.user_id;
  if not found or not pr.active then raise exception 'USER_DEACTIVATED' using errcode = 'P0001'; end if;

  -- Act as that user for the visibility rule (transaction-local, undone when the call ends).
  perform set_config('app.uid', d.user_id::text, true);
  perform set_config('request.jwt.claim.sub', d.user_id::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', d.user_id, 'role', 'authenticated')::text, true);

  -- Stop in front of the first change that has not settled yet.
  select coalesce(min(seq), 9223372036854775807) into v_stop from doc_changes where seq > v_cursor and changed_at >= v_thr;

  with scan as (select document_id, seq from doc_changes where seq > v_cursor and seq < v_stop order by seq limit 200),
  seen as (
    select s.seq, s.document_id, doc.* from scan s join documents doc on doc.id = s.document_id
    where is_owner() or doc.created_by = auth.uid() or has_capability('draft.view_all')
       or (doc.doc_type = 'waybill' and doc.status <> 'draft' and (has_capability('waybill.issue') or has_capability('waybill.deliver')))
  )
  select (select max(seq) from scan),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'doc_type', x.doc_type, 'status', x.status, 'revision', x.revision::text, 'number', x.number,
           'customer_id', x.customer_id, 'customer_name', c.name, 'created_by', x.created_by,
           'discount_kind', x.discount_kind, 'discount_value', x.discount_value::text, 'vat_enabled', x.vat_enabled,
           'payment_terms_days', x.payment_terms_days, 'valid_until', x.valid_until, 'po_reference', x.po_reference, 'notes', x.notes,
           'issue_date', x.issue_date, 'due_date', x.due_date, 'issued_at', x.issued_at, 'total_kobo', x.total_kobo::text,
           'updated_at', x.updated_at, 'seq', x.seq::text,
           'lines', case when x.doc_type in ('quotation', 'invoice') and x.status in ('draft', 'pending_approval')
                         then (select coalesce(jsonb_agg(jsonb_build_object('position', l.position, 'description', l.description, 'qty_milli', l.qty_milli::text, 'unit_kobo', l.unit_kobo::text) order by l.position), '[]'::jsonb)
                               from document_lines l where l.document_id = x.id) end,
           'waybill', case when x.doc_type = 'waybill' then (select to_jsonb(w) - 'document_id' from waybills w where w.document_id = x.id) end,
           'waybill_lines', case when x.doc_type = 'waybill' then (select coalesce(jsonb_agg(jsonb_build_object('position', wl.position, 'description', wl.description, 'qty_milli', wl.qty_milli::text, 'unit', wl.unit, 'remarks', wl.remarks, 'source_position', wl.source_position) order by wl.position), '[]'::jsonb) from waybill_lines wl where wl.document_id = x.id) end
         ) order by x.seq), '[]'::jsonb)
    into v_last, v_items
    from seen x join customers c on c.id = x.customer_id;

  v_more := v_last is not null and exists (select 1 from doc_changes where seq > v_last and seq < v_stop);
  select * into v_set from business_settings;
  update devices set last_seen_at = v_now where id = d.id;
  return jsonb_build_object('cursor', coalesce(v_last, v_cursor)::text, 'has_more', v_more, 'items', v_items,
    'settings', jsonb_build_object('vat_enabled', coalesce(v_set.vat_enabled, false), 'vat_rate_bp', coalesce(v_set.vat_rate_bp, 0)::text),
    'server_time', v_now);
end $$;

-- 3. Privileges -----------------------------------------------------------------------------------------------------------------------
revoke all on function sync_pull(uuid, text) from public, anon, authenticated;
grant execute on function sync_pull(uuid, text) to sync_service;
