-- 0020_grants_hardening.sql: close permissions that hosted Supabase leaves open by default.
-- Supabase gives anon and authenticated execute on every new function, and all rights on every new table, view and sequence, in
-- the public schema. A migration that only writes "revoke ... from public" therefore leaves those two roles with an explicit grant.
-- An audit of migrations 0000 to 0019 under those defaults found:
--   * app_access, is_full_access, require_full_access and current_annual_fee_kobo could be run by anonymous visitors
--     (they reveal the subscription state and the annual fee); current_annual_fee_kobo could also be run by any signed-in person.
--   * the view maintenance_summary granted insert, update, delete and truncate to both roles (the insert-only trigger on the
--     log it reads from already blocks any change, but the privilege should not exist).
--   * every sequence granted usage to both roles.
-- Tables were already closed: explicit revokes, row-level security on, select only for signed-in people.
-- The three share-link functions stay open to anon on purpose: a customer opens a link without signing in.
--
-- Finally, the default privileges are closed, so a function, table or sequence added by a later migration starts with no access
-- for anon and authenticated, and must be granted on purpose (every migration already grants what it means to expose).

revoke execute on function app_access(timestamptz), is_full_access(), require_full_access(), current_annual_fee_kobo(timestamptz) from public, anon;
-- Signed-in people may still ask for the access state (the app shows a banner). The fee is read inside the subscription functions only.
revoke execute on function current_annual_fee_kobo(timestamptz) from authenticated;

revoke all on maintenance_summary from public, anon, authenticated;
grant select on maintenance_summary to authenticated;

revoke all on all sequences in schema public from public, anon, authenticated;

-- PostgreSQL gives every new function "execute for everyone" unless that built-in default is removed, and the IN SCHEMA form cannot
-- remove it, so the first statement has no schema. It applies to functions created by the role running this migration from now on.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
alter default privileges in schema public revoke all on tables from public, anon, authenticated;
alter default privileges in schema public revoke all on sequences from public, anon, authenticated;
