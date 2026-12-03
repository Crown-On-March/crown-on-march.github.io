const e=`-- 0048: the platform's Settings page (owner admin): settings the owner can change, plus read-only server details.
--   platform_settings  key -> value: trial_days (the trial a new client gets, 1..90), join_open (the "Join now"
--                      page takes requests), support_phone / support_whatsapp / support_email (shown to trial
--                      people and after a join request), domain (the platform's own address, once connected).
-- bp_platform_settings_get: the settings + the server (database version, applied migrations, counts) + the admins.
-- bp_platform_public: the few settings a visitor's page needs (no sign-in).
-- bp_platform_join (0047) now refuses requests while join_open is off.

create table if not exists platform_settings (
  key text primary key check (key in ('trial_days', 'join_open', 'support_phone', 'support_whatsapp', 'support_email', 'domain')),
  value jsonb not null,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table platform_settings enable row level security;
revoke all on platform_settings from public, anon, authenticated;

-- the settings with their defaults
create or replace function bp_platform_settings() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('trial_days', 14, 'join_open', true, 'support_phone', '', 'support_whatsapp', '', 'support_email', '', 'domain', '')
    || coalesce((select jsonb_object_agg(key, value) from platform_settings), '{}'::jsonb)
$$;

create or replace function bp_platform_settings_get(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare mig jsonb := '[]'; nmig int := 0; mfa uuid[] := '{}';
begin
  perform bp_platform_require_admin();
  -- Supabase records applied migrations here (not every database has it)
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    execute 'select count(*)::int, coalesce(jsonb_agg(x order by x.version desc) filter (where x.rn <= 8), ''[]'')
             from (select version, name, row_number() over (order by version desc) rn from supabase_migrations.schema_migrations) x'
      into nmig, mig;
  end if;
  if to_regclass('auth.mfa_factors') is not null then
    execute 'select coalesce(array_agg(distinct user_id), ''{}'') from auth.mfa_factors where status::text = ''verified''' into mfa;
  end if;
  return jsonb_build_object(
    'settings', bp_platform_settings(),
    'server', jsonb_build_object(
      'db_version', split_part(version(), ' on ', 1),
      'db_size', pg_size_pretty(pg_database_size(current_database())),
      'migrations', mig, 'migrations_count', nmig,
      'counts', jsonb_build_object(
        'clients', (select count(*) from platform_clients),
        'live_trials', (select count(*) from platform_trials where revoked_at is null and expires_at > now()),
        'join_new', (select count(*) from platform_join_requests where status = 'new'),
        'shop_users', (select count(*) from profiles where active))),
    'admins', coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'google', bp_platform_google(u.id),
        'authenticator', u.id = any(mfa),
        'since', pa.added_at) order by pa.added_at)
      from platform_admins pa join auth.users u on u.id = pa.user_id), '[]'));
end $$;

-- { trial_days?, join_open?, support_phone?, support_whatsapp?, support_email?, domain? } -> the settings
create or replace function bp_platform_settings_save(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); k text; v jsonb; s text; changed jsonb := '{}';
begin
  if jsonb_typeof(a) <> 'object' then perform bp_raise('INVALID_INPUT'); end if;
  for k, v in select e.key, e.value from jsonb_each(a) e loop
    if k = 'trial_days' then
      if jsonb_typeof(v) <> 'number' or (v::text)::numeric <> floor((v::text)::numeric) or (v::text)::int not between 1 and 90 then perform bp_raise('INVALID_DAYS'); end if;
    elsif k = 'join_open' then
      if jsonb_typeof(v) <> 'boolean' then perform bp_raise('INVALID_INPUT'); end if;
    elsif k in ('support_phone', 'support_whatsapp') then
      if jsonb_typeof(v) <> 'string' then perform bp_raise('INVALID_INPUT'); end if;
      s := bp_platform_phone(v #>> '{}');
      if s <> '' and s !~ '^\\+?[0-9]{8,15}$' then perform bp_raise('INVALID_PHONE'); end if;
      v := to_jsonb(s);
    elsif k = 'support_email' then
      if jsonb_typeof(v) <> 'string' then perform bp_raise('INVALID_INPUT'); end if;
      s := lower(btrim(v #>> '{}'));
      if s <> '' and (s !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' or length(s) > 254) then perform bp_raise('INVALID_EMAIL'); end if;
      v := to_jsonb(s);
    elsif k = 'domain' then
      if jsonb_typeof(v) <> 'string' then perform bp_raise('INVALID_INPUT'); end if;
      s := lower(btrim(regexp_replace(v #>> '{}', '^https?://|/.*$', '', 'g')));
      if s <> '' and (s !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,24}$' or length(s) > 253) then perform bp_raise('INVALID_DOMAIN'); end if;
      v := to_jsonb(s);
    else
      perform bp_raise('INVALID_INPUT');
    end if;
    insert into platform_settings(key, value, updated_by) values (k, v, uid)
      on conflict (key) do update set value = excluded.value, updated_by = uid, updated_at = now();
    changed := changed || jsonb_build_object(k, v);
  end loop;
  if changed <> '{}' then perform bp_platform_log('settings.changed', null, null, changed); end if;
  return bp_platform_settings();
end $$;

-- public: what a visitor's page needs
create or replace function bp_platform_public(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('join_open', s->'join_open', 'support_phone', s->'support_phone', 'support_whatsapp', s->'support_whatsapp',
    'support_email', s->'support_email', 'trial_days', s->'trial_days')
  from (select bp_platform_settings() s) x
$$;

-- "Join now" can be switched off
alter function bp_platform_join(jsonb) rename to bp_platform_join_0047;
create or replace function bp_platform_join(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not coalesce((bp_platform_settings()->>'join_open')::boolean, true) then perform bp_raise('JOIN_CLOSED'); end if;
  return bp_platform_join_0047(a);
end $$;

-- ---------- grants ----------
revoke all on function bp_platform_join(jsonb) from public;
grant execute on function bp_platform_join(jsonb) to anon, authenticated;
revoke all on function bp_platform_public(jsonb) from public;
grant execute on function bp_platform_public(jsonb) to anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['bp_platform_settings_get(jsonb)','bp_platform_settings_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_platform_settings()','bp_platform_join_0047(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
