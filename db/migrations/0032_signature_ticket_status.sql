-- 0032_signature_ticket_status.sql
-- Playbook 11.11, step 6 (screens), server side. Run after 0031.
-- The Signature and Stamp screen must show the Owner what the worker did with the file: still cleaning, cleaned (with a preview), or refused (and why).
-- Until now only the worker could see a ticket. This adds ONE read function for the Owner who asked for the ticket. It changes nothing.
-- The browser still never names a hash or a path: the answer carries the cleaned file's storage path for the server function that signs the preview
-- link; that function removes it before the answer reaches the browser.

create function get_signature_ticket(p_ticket uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare t signature_tickets%rowtype; v_state text;
begin
  perform require_capability('settings.manage');
  select * into t from signature_tickets where id = p_ticket;
  -- Another person's ticket and a ticket that does not exist get the same answer.
  if not found or t.requested_by is distinct from auth.uid() then raise exception 'TICKET_NOT_FOUND' using errcode = 'P0001'; end if;
  v_state := case when t.status = 'waiting' and t.expires_at <= now() then 'expired' else t.status end;
  return jsonb_build_object(
    'state', v_state,                                                    -- waiting, cleaned, rejected, saved or expired
    'reject_code', t.reject_code,
    'width', t.result_width, 'height', t.result_height,
    'expires_at', t.expires_at,
    'preview_path', case when t.status in ('cleaned', 'saved') and t.expires_at > now() then 'signatures/' || t.result_sha256 || '.png' end);
end $$;

revoke all on function get_signature_ticket(uuid) from public, anon, authenticated;
grant execute on function get_signature_ticket(uuid) to authenticated;
