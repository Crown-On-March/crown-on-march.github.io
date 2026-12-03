const e=`-- 0045: secure sign-in for the account page (owner admin + free-trial clients).
--  1. Google only: the owner admin and trial pages need a Google sign-in (amr "oauth"). The POS keeps its own sign-in.
--  2. Authenticator app: every session must also pass a TOTP code (Supabase MFA, aal2).
--  3. A 6-digit PIN per session (one device's sign-in): after the full sign-in the person sets a PIN; on each visit the
--     PIN unlocks that session for 30 minutes (sliding). 5 wrong PINs end the session (its refresh tokens go) and the
--     next visit needs Google + the authenticator again. The PIN only ever unlocks the session it was set on.
-- Enforced here, not only on the screen: every owner admin function goes through bp_platform_require_secure().

create table if not exists platform_pins (
  session_id uuid primary key,               -- auth.sessions.id of that device's sign-in (JWT claim session_id)
  user_id uuid not null references auth.users(id) on delete cascade,
  salt text not null,
  pin_hash text not null,
  fails int not null default 0,
  unlocked_until timestamptz,
  ended_at timestamptz,                      -- 5 wrong PINs: the session is over, even while its access token lives
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table platform_pins enable row level security;
revoke all on platform_pins from public, anon, authenticated;
create index if not exists platform_pins_user on platform_pins(user_id);

-- the caller's JWT claims (PostgREST request.jwt.claims)
create or replace function bp_platform_claims() returns jsonb language sql stable set search_path = public as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;

-- newest timestamp (epoch seconds) of an authentication method in this session's amr, null when it was not used
create or replace function bp_platform_amr_at(m text) returns bigint language sql stable set search_path = public as $$
  select max(coalesce((e->>'timestamp')::bigint, 0))
  from jsonb_array_elements(case when jsonb_typeof(bp_platform_claims()->'amr') = 'array' then bp_platform_claims()->'amr' else '[]'::jsonb end) e
  where e->>'method' = m
$$;

create or replace function bp_platform_sid() returns uuid language sql stable set search_path = public as $$
  select bp_uuid_or_null(bp_platform_claims()->>'session_id')
$$;

-- where this session stands: google (not a Google sign-in) | mfa (no authenticator code yet) | pin_new (no PIN set)
-- | ended (5 wrong PINs) | locked (PIN needed) | open
create or replace function bp_platform_lock_state() returns text
language plpgsql stable security definer set search_path = public as $$
declare p platform_pins; sid uuid := bp_platform_sid();
begin
  if bp_platform_amr_at('oauth') is null then return 'google'; end if;
  if coalesce(bp_platform_claims()->>'aal', '') <> 'aal2' or bp_platform_amr_at('totp') is null then return 'mfa'; end if;
  if sid is null then return 'google'; end if;
  select * into p from platform_pins where session_id = sid and user_id = auth.uid();
  if p.session_id is null then return 'pin_new'; end if;
  if p.ended_at is not null then return 'ended'; end if;
  if p.unlocked_until is null or p.unlocked_until <= now() then return 'locked'; end if;
  return 'open';
end $$;

-- every owner admin function (and the later shop functions of a trial client) starts here
create or replace function bp_platform_require_secure() returns void
language plpgsql security definer set search_path = public as $$
declare s text := bp_platform_lock_state();
begin
  if auth.uid() is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if s = 'google' then perform bp_raise('GOOGLE_REQUIRED'); end if;
  if s = 'mfa' then perform bp_raise('MFA_REQUIRED'); end if;
  if s = 'pin_new' then perform bp_raise('PIN_REQUIRED'); end if;
  if s = 'ended' then perform bp_raise('SESSION_ENDED'); end if;
  if s = 'locked' then perform bp_raise('PIN_LOCKED'); end if;
  update platform_pins set unlocked_until = now() + interval '30 minutes' where session_id = bp_platform_sid();
end $$;

create or replace function bp_platform_require_admin() returns uuid language plpgsql volatile security definer set search_path = public as $$
begin
  if not bp_platform_is_admin(auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  perform bp_platform_require_secure();
  return auth.uid();
end $$;
-- they call require_admin, which now slides the unlock time
alter function bp_platform_clients_list(jsonb) volatile;
alter function bp_platform_client_get(jsonb) volatile;

-- a PIN that is easy to guess is refused
create or replace function bp_platform_pin_weak(p text) returns boolean language sql immutable set search_path = public as $$
  select p ~ '^(\\d)\\1{5}$' or p = any(array['012345','123456','234567','345678','456789','567890','098765','987654','876543','765432','654321','543210','121212','112233','123123','111222'])
$$;

create or replace function bp_platform_pin_hash(salt text, sid uuid, pin text) returns text language sql immutable set search_path = public as $$
  select encode(sha256(convert_to(salt || ':' || sid::text || ':' || pin, 'UTF8')), 'hex')
$$;

-- set (or change, while unlocked) this session's PIN. A new PIN needs a fresh authenticator code (last 15 minutes).
create or replace function bp_platform_pin_set(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); sid uuid := bp_platform_sid(); pin text := coalesce(a->>'pin', ''); s text := bp_platform_lock_state(); salt text;
begin
  if uid is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if s = 'google' then perform bp_raise('GOOGLE_REQUIRED'); end if;
  if s = 'mfa' then perform bp_raise('MFA_REQUIRED'); end if;
  if s = 'ended' then perform bp_raise('SESSION_ENDED'); end if;
  if s = 'locked' then perform bp_raise('PIN_LOCKED'); end if;
  if s = 'pin_new' and coalesce(bp_platform_amr_at('totp'), 0) < extract(epoch from now()) - 900 then perform bp_raise('MFA_REQUIRED'); end if;
  if pin !~ '^\\d{6}$' then perform bp_raise('PIN_FORMAT'); end if;
  if bp_platform_pin_weak(pin) then perform bp_raise('PIN_WEAK'); end if;
  salt := replace(gen_random_uuid()::text, '-', '');
  insert into platform_pins(session_id, user_id, salt, pin_hash, unlocked_until)
  values (sid, uid, salt, bp_platform_pin_hash(salt, sid, pin), now() + interval '30 minutes')
  on conflict (session_id) do update set salt = excluded.salt, pin_hash = excluded.pin_hash, fails = 0,
    unlocked_until = excluded.unlocked_until, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

-- unlock this session with its PIN. Never raises on a wrong PIN (the try count must be kept): returns
-- { ok: true } | { ok: false, left: n } | { ok: false, left: 0, ended: true }
create or replace function bp_platform_pin_unlock(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); sid uuid := bp_platform_sid(); p platform_pins; s text := bp_platform_lock_state();
begin
  if uid is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if s = 'google' then perform bp_raise('GOOGLE_REQUIRED'); end if;
  if s = 'mfa' then perform bp_raise('MFA_REQUIRED'); end if;
  if s = 'pin_new' then perform bp_raise('PIN_REQUIRED'); end if;
  select * into p from platform_pins where session_id = sid and user_id = uid for update;
  if p.ended_at is not null then return jsonb_build_object('ok', false, 'left', 0, 'ended', true); end if;
  if bp_platform_pin_hash(p.salt, sid, coalesce(a->>'pin', '')) = p.pin_hash then
    update platform_pins set fails = 0, unlocked_until = now() + interval '30 minutes', updated_at = now() where session_id = sid;
    return jsonb_build_object('ok', true);
  end if;
  update platform_pins set fails = fails + 1, unlocked_until = null, updated_at = now(),
    ended_at = case when fails + 1 >= 5 then now() end where session_id = sid returning * into p;
  if p.ended_at is null then return jsonb_build_object('ok', false, 'left', 5 - p.fails); end if;
  -- 5 wrong: end the sign-in itself, so its refresh token cannot get a new access token
  begin
    delete from auth.sessions where id = sid;
  exception when others then null;
  end;
  return jsonb_build_object('ok', false, 'left', 0, 'ended', true);
end $$;

-- lock now (the page does this when it opens, so each visit asks for the PIN)
create or replace function bp_platform_lock(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then perform bp_raise('AUTH_EXPIRED'); end if;
  update platform_pins set unlocked_until = null, updated_at = now() where session_id = bp_platform_sid() and user_id = auth.uid() and ended_at is null;
  return jsonb_build_object('ok', true);
end $$;

-- who am I: 0044's answer + lock (bp_platform_lock_state) and pin_left. The trial details only once unlocked.
alter function bp_platform_me(jsonb) rename to bp_platform_me_0044;
create or replace function bp_platform_me(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb := bp_platform_me_0044(a); s text := bp_platform_lock_state(); f int;
begin
  select fails into f from platform_pins where session_id = bp_platform_sid() and user_id = auth.uid();
  r := r || jsonb_build_object('lock', s, 'pin_left', 5 - coalesce(f, 0),
    'access', case when (r->>'admin')::boolean then 'admin' when r->'trial' <> 'null'::jsonb then 'trial' else 'none' end);
  if s <> 'open' then r := r || jsonb_build_object('trial', case when r->'trial' = 'null'::jsonb then null else jsonb_build_object('locked', true) end); end if;
  return r;
end $$;

-- ---------- grants ----------
do $$ declare f text; begin
  foreach f in array array['bp_platform_me(jsonb)','bp_platform_pin_set(jsonb)','bp_platform_pin_unlock(jsonb)','bp_platform_lock(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_platform_me_0044(jsonb)','bp_platform_claims()','bp_platform_amr_at(text)','bp_platform_sid()','bp_platform_lock_state()',
                           'bp_platform_require_secure()','bp_platform_require_admin()','bp_platform_pin_weak(text)','bp_platform_pin_hash(text,uuid,text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
