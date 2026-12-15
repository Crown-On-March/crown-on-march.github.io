const e=`-- 3.1 (Crown On March POS): «الخروج من كل الأجهزة»: a founder signs his own account out everywhere (approved previews
-- signout-all 1-5, 2026-12-09). Nothing synced changes shape (sync_rules unchanged): the shop PCs learn it from one new
-- pull-only setting row.
--   * bp_signout_sessions: where this founder's account is signed in now (auth.sessions: browser, phone, the account
--     page, a PC that keeps his password session) + the shop PCs he last used + the shop PC accounts (role device).
--   * bp_signout_run: {session_id} ends one sign-in; {all: true} ends all of them, confirmed with his password or PIN
--     (sales_rules.signout.confirm), keeping the one he is using (keep) when asked; staff: true also ends every staff
--     member's cloud sign-ins; pcs: 'cut' also cuts the shop PC links (their PC accounts are banned: re-link from
--     Settings › Cloud makes a new one, 2.1.3). Writes the setting 'signout_all' {at, user, staff, keep_pc} that the PCs
--     pull: the founder (and the staff, when asked) signed in on a PC before \`at\` goes back to the PIN screen.
--     Logged as auth.signout_all / auth.signout_one (Settings › Sign-in log); the founder's phone gets a push (kind
--     'security', bp_push_security, Edge Function notify-push).
--   * At once, not after the access token's hour: bp_role() refuses a token whose sign-in (JWT session_id) no longer
--     exists (SIGNED_OUT_ALL), which the web and phone show on their sign-in page.
--   * sales_rules.signout: pcs 'keep'|'cut', stay, staff_opt, confirm 'any'|'password', who 'main'|'founders', alert,
--     idle_days (0 = off): bp_signout_idle (pg_cron, hourly) ends the founders' sign-ins not used for that long.
-- Paste in the Supabase SQL Editor after 0087 (and after 0088 / 0089 when they ship); it is safe to run twice.

-- ============================================================================ the sign-in must still exist
create or replace function bp_session_live() returns boolean language sql stable security definer set search_path = public as $$
  select bp_platform_sid() is null or exists (select 1 from auth.sessions s where s.id = bp_platform_sid())
$$;

-- every check of who the caller is goes through bp_role() (bp_require, the bp_need_* checks, the row policies): a
-- token of an ended sign-in raises SIGNED_OUT_ALL there. Tokens without a session id (service role) are not affected.
-- bp_role() runs inside the row policies (once per row), so the sign-in is looked up once per request: the checked
-- session id is kept in a setting that ends with the transaction.
create or replace function bp_role() returns text language plpgsql stable security definer set search_path = public as $$
declare sid text;
begin
  if auth.uid() is not null then
    sid := coalesce(bp_platform_sid()::text, '');
    if sid <> '' and coalesce(current_setting('bp.live_sid', true), '') <> sid then
      if not bp_session_live() then perform bp_raise('SIGNED_OUT_ALL'); end if;
      perform set_config('bp.live_sid', sid, true);
    end if;
  end if;
  return (select role from profiles where user_id = auth.uid() and active);
end $$;

-- ============================================================================ settings
create or replace function bp_signout_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('pcs', 'keep', 'stay', true, 'staff_opt', true, 'confirm', 'any', 'who', 'main', 'alert', true, 'idle_days', 30)
    || coalesce(case when jsonb_typeof(bp_sale_rules()->'signout') = 'object' then bp_sale_rules()->'signout' end, '{}'::jsonb)
$$;

-- the founder whose sign-ins these are: the caller (a founder), or on a shop PC (its device account) the founder
-- signed in there (a.user_id; the PC checks that locally)
create or replace function bp_signout_owner(a jsonb) returns uuid language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','device']); uid uuid; rk text; ok boolean;
begin
  uid := case when r = 'owner' then auth.uid() else bp_uuid_or_null(a->>'user_id') end;
  select true, owner_rank into ok, rk from staff_access where id = uid and role = 'owner' and active = 1 and deleted_at is null;
  if ok is null then perform bp_raise('FORBIDDEN'); end if;
  if bp_signout_cfg()->>'who' = 'main' and coalesce(rk, 'main') <> 'main' then perform bp_raise('FORBIDDEN'); end if;
  return uid;
end $$;

-- the password of an account (auth.users.encrypted_password; the test stub keeps it as plain text)
create or replace function bp_signout_pw_ok(uid uuid, pw text) returns boolean language plpgsql stable security definer
set search_path = public, extensions as $$
declare j jsonb;
begin
  if coalesce(pw, '') = '' then return false; end if;
  select to_jsonb(u) into j from auth.users u where u.id = uid;
  if j is null then return false; end if;
  if coalesce(j->>'encrypted_password', '') <> '' then return extensions.crypt(pw, j->>'encrypted_password') = j->>'encrypted_password'; end if;
  return coalesce(j->>'password', '') <> '' and j->>'password' = pw;
end $$;

-- last use of a sign-in (auth.sessions: refreshed_at / updated_at where the project has them)
create or replace function bp_session_last(j jsonb) returns timestamptz language sql stable set search_path = public as $$
  select greatest(nullif(j->>'created_at', '')::timestamptz, nullif(j->>'updated_at', '')::timestamptz, nullif(j->>'refreshed_at', '')::timestamptz)
$$;

-- ============================================================================ the list
create or replace function bp_signout_sessions(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_signout_owner(a); cur uuid;
begin
  cur := case when auth.uid() = uid then bp_platform_sid() end;
  perform bp_signout_idle();
  return jsonb_build_object(
    'user_id', uid,
    'current', cur,
    'cfg', bp_signout_cfg(),
    'sessions', coalesce((select jsonb_agg(x order by (x->>'current')::boolean desc, x->>'last_at' desc) from (
      select jsonb_build_object('id', s.id, 'ua', left(to_jsonb(s)->>'user_agent', 300), 'ip', to_jsonb(s)->>'ip', 'aal', to_jsonb(s)->>'aal',
               'created_at', s.created_at, 'last_at', bp_session_last(to_jsonb(s)), 'current', s.id is not distinct from cur,
               'account', exists (select 1 from platform_pins p where p.session_id = s.id)) x
        from auth.sessions s where s.user_id = uid) q), '[]'),
    -- the shop PCs where this founder signed in lately (his sign-in there is a PIN / password on the PC itself)
    'pcs_used', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'code', d.code, 'name', d.name, 'type_id', d.type_id,
               'last_seen_at', d.last_seen_at) order by d.last_seen_at desc)
        from devices d where d.kind = 'pc' and d.deleted_at is null and d.last_user_id = uid and d.last_seen_at > now() - interval '7 days'), '[]'),
    -- the shop PC links (one PC account each, 2.1.3)
    'pc_links', (select count(*) from profiles p where p.role = 'device' and p.active),
    'staff', (select count(*) from profiles p where p.role = 'staff' and p.active));
end $$;

-- ============================================================================ sign out
create or replace function bp_signout_run(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := bp_signout_owner(a); c jsonb := bp_signout_cfg(); r text := bp_role();
  cur uuid := case when auth.uid() = uid then bp_platform_sid() end;
  sid uuid := bp_uuid_or_null(a->>'session_id'); keep boolean := coalesce((a->>'keep')::boolean, true);
  staff boolean := coalesce((a->>'staff')::boolean, false) and coalesce((c->>'staff_opt')::boolean, true);
  cut boolean := a->>'pcs' = 'cut'; nm text; n int := 0; ns int := 0; np int := 0; ok boolean := false; who staff_access;
begin
  select * into who from staff_access where id = uid;
  nm := coalesce(who.display_name, 'المالك');
  -- one sign-in
  if sid is not null and not coalesce((a->>'all')::boolean, false) then
    delete from auth.sessions s where s.id = sid and s.user_id = uid;
    get diagnostics n = row_count;
    if n = 0 then perform bp_raise('NOT_FOUND'); end if;
    perform bp_log('auth.signout_one', 'auth', 'user', uid::text, nm, jsonb_build_object('session_id', sid));
    return jsonb_build_object('ok', true, 'sessions', n);
  end if;
  if not coalesce((a->>'all')::boolean, false) then perform bp_raise('INVALID_INPUT'); end if;
  -- confirmed with the founder's password, or his PIN (unless the shop asks for the password only)
  if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
  if coalesce(a->>'password', '') <> '' then ok := bp_signout_pw_ok(uid, a->>'password');
  elsif c->>'confirm' <> 'password' and coalesce(a->>'pin', '') ~ '^\\d{4,6}$' and who.pin_hash is not null then
    ok := extensions.crypt(a->>'pin', who.pin_hash) = who.pin_hash;
  end if;
  if not ok then
    perform bp_pin_failed('signout_all', jsonb_build_object('user_id', uid));
    return bp_fail(case when coalesce(a->>'password', '') <> '' or c->>'confirm' = 'password' then 'BAD_PASSWORD' else 'BAD_PIN' end);
  end if;
  delete from auth.sessions s where s.user_id = uid and not (keep and cur is not null and s.id = cur);
  get diagnostics n = row_count;
  if staff then
    delete from auth.sessions s where s.user_id in (select p.user_id from profiles p where p.role = 'staff');
    get diagnostics ns = row_count;
  end if;
  if cut then
    update auth.users u set banned_until = '2125-01-01' where u.id in (select p.user_id from profiles p where p.role = 'device' and p.active);
    get diagnostics np = row_count;
    delete from auth.sessions s where s.user_id in (select p.user_id from profiles p where p.role = 'device');
  end if;
  -- the shop PCs pull this (settings row, pull-only): sign-ins there before \`at\` end
  insert into settings(key, value, updated_at) values ('signout_all', jsonb_build_object('at', now(), 'user', uid, 'name', nm, 'staff', staff,
      'keep_pc', case when keep and r = 'device' then nullif(a->>'pc_code', '') end, 'pcs', case when cut then 'cut' else 'keep' end)::text, now())
  on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at, sync_xid = pg_current_xact_id();
  perform bp_log('auth.signout_all', 'auth', 'user', uid::text, nm,
    jsonb_build_object('sessions', n, 'staff', staff, 'staff_sessions', ns, 'pcs', case when cut then 'cut' else 'keep' end, 'pcs_cut', np, 'kept', keep), 'alert');
  return jsonb_build_object('ok', true, 'sessions', n, 'staff_sessions', ns, 'pcs_cut', np, 'pc_links', (select count(*) from profiles p where p.role = 'device' and p.active));
end $$;

-- ============================================================================ sign-ins not used for idle_days
create or replace function bp_signout_idle() returns int language plpgsql security definer set search_path = public as $$
declare d int; n int := 0;
begin
  begin d := coalesce(nullif(bp_signout_cfg()->>'idle_days', '')::int, 0); exception when others then d := 0; end;
  if d <= 0 then return 0; end if;
  delete from auth.sessions s where s.user_id in (select id from staff_access where role = 'owner' and deleted_at is null)
    and bp_session_last(to_jsonb(s)) < now() - make_interval(days => d);
  get diagnostics n = row_count;
  return n;
end $$;

do $$ begin
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    begin
      perform cron.schedule('bp-signout-idle', '17 * * * *', 'select public.bp_signout_idle()');
    exception when others then null;
    end;
  end if;
end $$;

-- ============================================================================ phone push (service role only)
create or replace function bp_push_security() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('security', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'user_id', l.entity_id,
           'name', l.entity_label, 'device_label', l.device_label, 'device_code', l.device_code, 'details', l.details, 'at', l.at))
         from activity_log l where l.category = 'auth' and l.action = 'auth.signout_all' and l.created_at > now() - interval '30 minutes'), '[]'))
$$;

-- ============================================================================ shortcut registry (signOutAll Ctrl+Shift+Q)
-- >>> GENERATED by scripts/gen-shortcuts-sql.mjs from shared/shortcuts.mjs (do not edit by hand)
create or replace function bp_shortcut_defaults() returns jsonb language sql immutable set search_path = public as $$
  select '{"help":{"combo":"F1","scope":"global"},"shortcuts":{"combo":"?","scope":"global"},"search":{"combo":"Ctrl+K","scope":"global"},"switchUser":{"combo":"Ctrl+Shift+L","scope":"global"},"close":{"combo":"Esc","scope":"global"},"clockIn":{"combo":"Ctrl+Shift+I","scope":"global"},"clockOut":{"combo":"Ctrl+Shift+O","scope":"global"},"newPurchase":{"combo":"Ctrl+Shift+P","scope":"global"},"newExpense":{"combo":"Ctrl+Shift+E","scope":"global"},"newInvoice":{"combo":"F7","scope":"pos"},"productSearch":{"combo":"F2","scope":"pos"},"customer":{"combo":"F3","scope":"pos"},"discount":{"combo":"F4","scope":"pos"},"holdInvoice":{"combo":"F8","scope":"pos"},"quickReturn":{"combo":"F6","scope":"pos"},"checkout":{"combo":"F9","scope":"pos"},"cardPay":{"combo":"F10","scope":"pos"},"printLast":{"combo":"F12","scope":"pos"},"sendWhatsapp":{"combo":"Alt+W","scope":"pos"},"clearItems":{"combo":"Ctrl+Delete","scope":"pos"},"clearInvoice":{"combo":"Alt+Delete","scope":"pos"},"removeLast":{"combo":"Ctrl+Backspace","scope":"pos"},"undoClear":{"combo":"Alt+Z","scope":"pos"},"signOutAll":{"combo":"Ctrl+Shift+Q","scope":"global"}}'::jsonb
$$;
create or replace function bp_shortcut_fixed() returns text[] language sql immutable set search_path = public as $$
  select array['Alt','Ctrl+F1','Ctrl+Shift+A','Ctrl+S','Ctrl+Shift+S','Alt+1','Alt+2','Alt+3','Alt+4','Ctrl+Enter','Ctrl+1','Ctrl+2','Ctrl+3','Ctrl+4','Ctrl+5','Ctrl+6','Ctrl+7','Ctrl+8','Ctrl+9','Alt+Y','Alt+N','Alt+P','Ctrl+Tab','Ctrl+Shift+Tab','Alt+PageDown','Alt+PageUp','Ctrl+F4']::text[]
$$;
create or replace function bp_shortcut_reserved() returns text[] language sql immutable set search_path = public as $$
  select array['Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+Y','Ctrl+A','Ctrl+P','Ctrl+R','F5','F11','Alt+F4','Ctrl+W','Tab','Enter','Ctrl+Shift+W','Ctrl+Shift+Z']::text[]
$$;
-- <<< GENERATED

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_session_live()','bp_signout_cfg()','bp_signout_owner(jsonb)','bp_signout_pw_ok(uuid,text)',
                           'bp_session_last(jsonb)','bp_signout_idle()','bp_push_security()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  grant execute on function bp_push_security() to service_role;
  grant execute on function bp_signout_idle() to service_role;
  foreach f in array array['bp_signout_sessions(jsonb)','bp_signout_run(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
