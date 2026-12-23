-- 0033: get_my_session(), the one read the staff app makes after sign-in: who the person is, which role they hold, what they may do, and the access mode.
-- The app uses it ONLY to decide what to show. It never replaces a server check: every function still checks the capability and the access mode itself, so a
-- hidden button is never the lock. Whole-kobo caps are returned as text, never as a number. An inactive or unknown person gets CAPABILITY_DENIED.
-- Run after 0032. Nothing here changes data.

create function get_my_session() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p profiles%rowtype; v_owner boolean; v_mode text; v_reason text; v_role text; v_caps jsonb;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  select * into p from profiles where user_id = auth.uid() and active;
  if not found then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  v_owner := is_owner();
  select a.mode, a.reason into v_mode, v_reason from app_access() a;
  select r.name into v_role from roles r where r.id = p.role_id;
  if v_owner then
    v_caps := coalesce((select jsonb_agg(jsonb_build_object('code', c.code, 'cap_kobo', null) order by c.code) from capabilities c), '[]'::jsonb);
  else
    v_caps := coalesce((select jsonb_agg(jsonb_build_object('code', rc.capability, 'cap_kobo', rc.cap_kobo::text) order by rc.capability)
                        from role_capabilities rc join capabilities c on c.code = rc.capability where rc.role_id = p.role_id), '[]'::jsonb);
  end if;
  return jsonb_build_object('user_id', p.user_id, 'full_name', p.full_name, 'is_owner', v_owner, 'role_name', coalesce(v_role, case when v_owner then 'Owner' else null end),
    'mode', v_mode, 'reason', v_reason, 'capabilities', v_caps);
end $$;

revoke all on function get_my_session() from public, anon;
grant execute on function get_my_session() to authenticated;
