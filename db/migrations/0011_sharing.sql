-- 0011_sharing.sql
-- Playbook 7.5 (customer share page), 7.8 (one-to-one sharing), 10.5 (share-link integrity), 9.x (create_share_link needs full access).
--
--   * The token is 128+ bits of server-side randomness, shown ONCE at creation and stored only as a SHA-256 hash. It cannot be
--     recovered from the database. Logs and attempts keep only an 8-character prefix of the hash.
--   * Links exist only for issued documents that have a READY PDF (document_pdfs, filled by the render worker in a later batch).
--   * A revoked, expired or unknown link answers with the same generic {available:false}. A caller that keeps guessing is
--     throttled per client key (the edge function passes a salted hash of the caller, never an address).
--   * The share page never counts a view by itself: only record_share_view (the client-side beacon) does, once per link and
--     client per 30 minutes. Link-preview bots use share_preview, which returns the business name and document type only.
--   * The page gets only that document's frozen snapshot (staff names removed) and, while the document is live, the PDF path to
--     be turned into a signed URL of at most 10 minutes by the edge function.

-- 1. Ready PDFs (written by the render worker; insert-only) --------------------------------------------------------------------
create table document_pdfs (
  document_id uuid primary key references documents (id),
  storage_path text not null check (btrim(storage_path) <> ''),
  page_count int not null check (page_count >= 1),
  created_at timestamptz not null default now()
);
create trigger document_pdfs_insert_only before update or delete on document_pdfs for each row execute function forbid_change();
create trigger document_pdfs_no_truncate before truncate on document_pdfs for each statement execute function forbid_change();

-- 2. Links, views, failed attempts -------------------------------------------------------------------------------------------
create table share_links (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references documents (id),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid not null references profiles (user_id),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references profiles (user_id),
  check (expires_at is null or expires_at > created_at),
  check ((revoked_at is null) = (revoked_by is null))
);
create index share_links_document_idx on share_links (document_id);

create function share_links_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001'; end if;
  if old.revoked_at is not null
     or (new.id, new.document_id, new.token_hash, new.created_by, new.created_at, new.expires_at)
        is distinct from (old.id, old.document_id, old.token_hash, old.created_by, old.created_at, old.expires_at) then
    raise exception 'INSERT_ONLY_TABLE' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger share_links_guard before update or delete on share_links for each row execute function share_links_guard();
create trigger share_links_no_truncate before truncate on share_links for each statement execute function forbid_change();

create table share_views (
  id bigint generated always as identity primary key,
  link_id uuid not null references share_links (id),
  client_key text not null check (length(client_key) between 1 and 100),
  viewed_at timestamptz not null default now()
);
create index share_views_link_idx on share_views (link_id, client_key, viewed_at desc);
create trigger share_views_insert_only before update or delete on share_views for each row execute function forbid_change();
create trigger share_views_no_truncate before truncate on share_views for each statement execute function forbid_change();

create table share_link_failures (
  id bigint generated always as identity primary key,
  client_key text not null check (length(client_key) between 1 and 100),
  token_prefix text not null,
  at timestamptz not null default now()
);
create index share_link_failures_idx on share_link_failures (client_key, at desc);

alter table document_pdfs enable row level security;
alter table share_links enable row level security;
alter table share_views enable row level security;
alter table share_link_failures enable row level security;
revoke all on document_pdfs, share_links, share_views, share_link_failures from public, anon, authenticated;
grant select (id, document_id, created_by, created_at, expires_at, revoked_at, revoked_by) on share_links to authenticated;
create policy share_links_read on share_links for select to authenticated using (is_owner() or created_by = auth.uid());

-- 3. Helpers -----------------------------------------------------------------------------------------------------------------
create function share_token_hash(p_token text) returns text language sql immutable as
$$ select encode(sha256(convert_to(p_token, 'utf8')), 'hex') $$;

create function share_link_state(l share_links, p_now timestamptz) returns text language sql immutable as
$$ select case when l.revoked_at is not null then 'revoked' when l.expires_at is not null and l.expires_at <= p_now then 'expired' else 'active' end $$;

revoke execute on function share_token_hash(text), share_link_state(share_links, timestamptz) from public, anon, authenticated;

-- 4. Create and revoke (staff side) --------------------------------------------------------------------------------------------
-- Returns {link_id, token, expires_at}. The token is returned here and never again.
create function create_share_link(p_document_id uuid, p_expires_at timestamptz default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; v_token text; v_id uuid;
begin
  perform require_full_access();
  perform require_capability('documents.share');
  select * into d from documents where id = p_document_id;
  if not found or not can_read_document(d.id) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  if d.number is null or d.status not in ('issued', 'accepted', 'declined', 'delivered') then
    raise exception 'DOCUMENT_NOT_SHAREABLE' using errcode = 'P0001';
  end if;
  if not exists (select 1 from document_pdfs where document_id = d.id) then raise exception 'PDF_NOT_READY' using errcode = 'P0001'; end if;
  if p_expires_at is not null and p_expires_at <= now() then raise exception 'EXPIRY_INVALID' using errcode = 'P0001'; end if;
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');      -- 64 hex characters
  insert into share_links (document_id, token_hash, created_by, expires_at)
    values (d.id, share_token_hash(v_token), auth.uid(), p_expires_at) returning id into v_id;
  perform write_audit('SHARE_LINK_CREATED', v_id::text, null, jsonb_build_object('document_id', d.id, 'document_number', d.number, 'expires_at', p_expires_at));
  return jsonb_build_object('link_id', v_id, 'token', v_token, 'expires_at', p_expires_at);
end $$;

-- The Owner or the person who made the link can revoke it.
create function revoke_share_link(p_link_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare l share_links%rowtype;
begin
  perform require_full_access();
  select * into l from share_links where id = p_link_id for update;
  if not found or not (is_owner() or l.created_by = auth.uid()) then raise exception 'LINK_NOT_FOUND' using errcode = 'P0001'; end if;
  if l.revoked_at is not null then raise exception 'LINK_ALREADY_REVOKED' using errcode = 'P0001'; end if;
  update share_links set revoked_at = now(), revoked_by = auth.uid() where id = l.id;
  perform write_audit('SHARE_LINK_REVOKED', l.id::text, jsonb_build_object('document_id', l.document_id), null);
end $$;

-- Links for one document, without any token. Owner sees all, others see their own.
create function list_share_links(p_document_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null or not (is_owner() or has_capability('documents.share')) then raise exception 'CAPABILITY_DENIED documents.share' using errcode = '42501'; end if;
  if not can_read_document(p_document_id) then raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('link_id', l.id, 'created_at', l.created_at, 'expires_at', l.expires_at, 'revoked_at', l.revoked_at,
      'state', share_link_state(l, now()), 'view_count', (select count(*) from share_views v where v.link_id = l.id),
      'last_viewed_at', (select max(v.viewed_at) from share_views v where v.link_id = l.id)) order by l.created_at, l.id)
    from share_links l where l.document_id = p_document_id and (is_owner() or l.created_by = auth.uid())), '[]'::jsonb);
end $$;

-- 5. Customer side (callable without a login) ----------------------------------------------------------------------------------
-- Too many failures from one client key in a minute: stop answering for that key.
create function share_throttled(p_client_key text, p_now timestamptz) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select (select count(*) from share_link_failures f where f.client_key = p_client_key and f.at > p_now - interval '1 minute') >= 10 $$;

create function share_note_failure(p_client_key text, p_hash text, p_now timestamptz) returns void
language sql security definer set search_path = public, pg_temp as
$$ insert into share_link_failures (client_key, token_prefix, at) values (p_client_key, left(p_hash, 8), p_now) $$;

revoke execute on function share_throttled(text, timestamptz), share_note_failure(text, text, timestamptz) from public, anon, authenticated;

-- Shared lookup: returns the link when it is active and its document is shareable, else null.
create function share_lookup(p_token text, p_now timestamptz) returns share_links
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare l share_links%rowtype;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return null; end if;
  select * into l from share_links where token_hash = share_token_hash(p_token);
  if not found or share_link_state(l, p_now) <> 'active' then return null; end if;
  return l;
end $$;
revoke execute on function share_lookup(text, timestamptz) from public, anon, authenticated;

create function share_client_ok(p_client_key text) returns boolean language sql immutable as
$$ select p_client_key is not null and length(p_client_key) between 1 and 100 $$;
revoke execute on function share_client_ok(text) from public, anon, authenticated;

-- Link previews (WhatsApp, Facebook, Slack, Google, crawlers, scanners): business name and document type only. Never counted.
create function share_preview_core(p_token text, p_client_key text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare l share_links%rowtype; d documents%rowtype; v_h text;
begin
  if not share_client_ok(p_client_key) then raise exception 'CLIENT_KEY_REQUIRED' using errcode = 'P0001'; end if;
  if share_throttled(p_client_key, p_now) then return jsonb_build_object('available', false, 'rate_limited', true); end if;
  l := share_lookup(p_token, p_now);
  if l.id is null then
    perform share_note_failure(p_client_key, share_token_hash(coalesce(p_token, '')), p_now);
    return jsonb_build_object('available', false);
  end if;
  select * into d from documents where id = l.document_id;
  return jsonb_build_object('available', true, 'business_name', d.snapshot -> 'business' ->> 'name', 'document_type', d.doc_type);
end $$;

-- The page itself. Does NOT count a view.
create function resolve_share_link_core(p_token text, p_client_key text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare l share_links%rowtype; d documents%rowtype; pdf document_pdfs%rowtype; live boolean;
begin
  if not share_client_ok(p_client_key) then raise exception 'CLIENT_KEY_REQUIRED' using errcode = 'P0001'; end if;
  if share_throttled(p_client_key, p_now) then return jsonb_build_object('available', false, 'rate_limited', true); end if;
  l := share_lookup(p_token, p_now);
  if l.id is null then
    perform share_note_failure(p_client_key, share_token_hash(coalesce(p_token, '')), p_now);
    return jsonb_build_object('available', false);
  end if;
  select * into d from documents where id = l.document_id;
  select * into pdf from document_pdfs where document_id = d.id;
  live := d.status not in ('void', 'cancelled');
  return jsonb_build_object('available', true, 'document_type', d.doc_type, 'status', d.status, 'number', d.number,
    'snapshot', d.snapshot - 'creator_name' - 'issued_by_name',
    'pdf', case when live and pdf.document_id is not null then jsonb_build_object('storage_path', pdf.storage_path, 'ttl_seconds', 600) end,
    'expires_at', l.expires_at);
end $$;

-- The client-side beacon: counts a view once per link and client within 30 minutes.
create function record_share_view_core(p_token text, p_client_key text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare l share_links%rowtype; v_last timestamptz;
begin
  if not share_client_ok(p_client_key) then raise exception 'CLIENT_KEY_REQUIRED' using errcode = 'P0001'; end if;
  if share_throttled(p_client_key, p_now) then return jsonb_build_object('available', false, 'rate_limited', true); end if;
  l := share_lookup(p_token, p_now);
  if l.id is null then
    perform share_note_failure(p_client_key, share_token_hash(coalesce(p_token, '')), p_now);
    return jsonb_build_object('available', false);
  end if;
  perform 1 from share_links where id = l.id for update;                      -- two beacons at once cannot both count
  select max(viewed_at) into v_last from share_views where link_id = l.id and client_key = p_client_key;
  if v_last is not null and v_last > p_now - interval '30 minutes' then
    return jsonb_build_object('available', true, 'counted', false);
  end if;
  insert into share_views (link_id, client_key, viewed_at) values (l.id, p_client_key, p_now);
  return jsonb_build_object('available', true, 'counted', true);
end $$;

-- Housekeeping for the failure log (run by a scheduled job; internal).
create function prune_share_failures(p_older_than interval default interval '7 days') returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  delete from share_link_failures where at < now() - p_older_than;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function prune_share_failures(interval) from public, anon, authenticated;

-- 6. Public entry points use the real clock only: a caller can never supply the time -------------------------------------------
create function share_preview(p_token text, p_client_key text) returns jsonb
language sql security definer set search_path = public, pg_temp as $$ select share_preview_core(p_token, p_client_key, now()) $$;
create function resolve_share_link(p_token text, p_client_key text) returns jsonb
language sql security definer set search_path = public, pg_temp as $$ select resolve_share_link_core(p_token, p_client_key, now()) $$;
create function record_share_view(p_token text, p_client_key text) returns jsonb
language sql security definer set search_path = public, pg_temp as $$ select record_share_view_core(p_token, p_client_key, now()) $$;

-- 7. Privileges ----------------------------------------------------------------------------------------------------------------
revoke all on function share_preview_core(text, text, timestamptz), resolve_share_link_core(text, text, timestamptz), record_share_view_core(text, text, timestamptz) from public, anon, authenticated;
revoke all on function create_share_link(uuid, timestamptz), revoke_share_link(uuid), list_share_links(uuid) from public, anon;
grant execute on function create_share_link(uuid, timestamptz), revoke_share_link(uuid), list_share_links(uuid) to authenticated;
revoke all on function share_preview(text, text), resolve_share_link(text, text), record_share_view(text, text) from public;
grant execute on function share_preview(text, text), resolve_share_link(text, text), record_share_view(text, text) to anon, authenticated;
