-- 0021: the customer share entry points are for the server side only (Playbook 7.5, 10.5).
--
-- Finding: share_preview, resolve_share_link and record_share_view took a client key from the caller, and any visitor could call them
-- directly with `anon`. A caller could therefore invent a new key on every request, which switches off the per-client rate limit (7.5) and
-- the 30 minute "count once" rule for views. The client key must be worked out by the server from the request, so the three functions now
-- run only for the service role (the share edge function). Visitors and signed-in people can no longer call them at all.
--
-- The service role exists on every Supabase project. Where it does not exist (a plain Postgres), nothing is granted and the functions are
-- simply closed to everyone until a role for the share function is chosen.

revoke all on function share_preview(text, text), resolve_share_link(text, text), record_share_view(text, text) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function share_preview(text, text), resolve_share_link(text, text), record_share_view(text, text) to service_role;
  end if;
end $$;
