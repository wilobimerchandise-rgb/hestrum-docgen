-- 0023: the device's public key, for the sync edge function (Playbook 10.6 "the server stores its public half"; 12.6 sync).
--
-- The edge function must check each request's ECDSA signature (Postgres cannot), so it needs the registered public key. The `sync_service` role
-- reads no table (migration 0013), so until now it had no way to get it. This function hands out exactly that: the key and whether the device is
-- revoked, for one device id, to `sync_service` only. It changes nothing (not even last_seen_at: a request that has not yet proved its signature
-- must not look like contact from the device). An unknown device raises DEVICE_UNKNOWN, the same as the two sync functions.

create function sync_device_key(p_device_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d devices%rowtype;
begin
  select * into d from devices where id = p_device_id;
  if not found then raise exception 'DEVICE_UNKNOWN' using errcode = 'P0001'; end if;
  return jsonb_build_object('device_id', d.id, 'public_key', d.public_key, 'revoked', d.revoked_at is not null);
end $$;

revoke all on function sync_device_key(uuid) from public, anon, authenticated;
grant execute on function sync_device_key(uuid) to sync_service;
