const e=`-- 0044: owner admin platform, part 1 (the control layer).
-- The software's owner (a platform admin) manages client accounts from the owner admin page (account.html):
--   * platform_admins   who may use the owner admin. Seeded with this cloud's shop owner (see the end of the file).
--   * platform_clients  one row per client business: name, business type, the owner's changes to the type's layout
--                       (shared/business-types.mjs), status.
--   * platform_trials   free trials by e-mail (Gmail): the address may sign in with Google until expires_at.
--                       Granted, extended and revoked by a platform admin; never deleted (history).
--   * platform_log      what the admins did (append-only).
-- Not the shop's own "trial period" of 1.9.8 (trial_resets, 0031): that one resets a shop's test data.
--
-- How a trial is enforced (on the server, not by the screen):
--   1. bp_platform_me: the page asks who the signed-in person is; a trial that expired or was revoked answers
--      expired / revoked, and the page signs out.
--   2. bp_auth_access_token_hook (Supabase Auth hook "Customize Access Token"): GoTrue refuses to issue or refresh
--      a token for a person who has no shop account, is not a platform admin and has no live trial. So an expired
--      trial cannot sign in again, and a session that is open dies at its next refresh (within the token's life).
--      Turn it on once in the Supabase dashboard: Authentication > Hooks > Customize Access Token >
--      Postgres function public.bp_auth_access_token_hook. People with a shop account (profiles) are never touched.
--   3. A trial person has no row in profiles, so bp_role() is null for them and every shop function refuses them.
--      They see none of this cloud's shop data. Giving each client its own shop data (a client id on every shop
--      table, one shared database) is the next part; it will let a live trial use its own shop.

-- ---------- tables ----------
create table if not exists platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_by uuid,
  added_at timestamptz not null default now()
);

create or replace function bp_platform_types() returns text[] language sql immutable set search_path = public as $$
  select array['restaurant','coffee_shop','clothing','fruit_veg','bookstore','phone_store','supermarket','mini_market','salon','tailoring']
$$;

create table if not exists platform_clients (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 120),
  business_type text not null check (business_type = any(bp_platform_types())),
  layout jsonb not null default '{}',
  status text not null default 'trial' check (status in ('trial', 'active', 'suspended')),
  contact_email text check (contact_email is null or length(contact_email) <= 254),
  phone text check (phone is null or length(phone) <= 40),
  note text check (note is null or length(note) <= 1000),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists platform_trials (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references platform_clients(id) on delete restrict,
  email text not null check (length(email) between 3 and 254),
  email_key text not null,
  starts_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text check (revoke_reason is null or revoke_reason in ('revoked', 'replaced')),
  user_id uuid references auth.users(id) on delete set null, -- the Google account that used it (first sign-in)
  claimed_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  check (expires_at > starts_at)
);
-- one open (not revoked) trial per e-mail; an expired one is closed as 'replaced' when the e-mail gets a new trial
create unique index if not exists platform_trials_open_email on platform_trials(email_key) where revoked_at is null;
create index if not exists platform_trials_client on platform_trials(client_id, created_at desc);
create index if not exists platform_trials_user on platform_trials(user_id) where user_id is not null;

create table if not exists platform_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_id uuid,
  action text not null,
  client_id uuid,
  trial_id uuid,
  details jsonb not null default '{}'
);
create index if not exists platform_log_client on platform_log(client_id, at desc);

do $$ declare t text; begin
  foreach t in array array['platform_admins','platform_clients','platform_trials','platform_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

create or replace function bp_platform_log_immutable() returns trigger language plpgsql set search_path = public as
$$ begin perform bp_raise('LEDGER_IMMUTABLE'); return null; end $$;
create or replace trigger platform_log_no_change before update or delete on platform_log
  for each row execute function bp_platform_log_immutable();

-- ---------- helpers ----------
-- the key an e-mail is matched by (shared/business-types.mjs emailKey): lower case; Gmail ignores dots and +tag
create or replace function bp_email_key(e text) returns text language plpgsql immutable set search_path = public as $$
declare v text := lower(btrim(coalesce(e, ''))); pos int; n text; d text;
begin
  pos := length(v) - strpos(reverse(v), '@') + 1;
  if strpos(v, '@') < 2 then return v; end if;
  n := left(v, pos - 1); d := substr(v, pos + 1);
  if d in ('gmail.com', 'googlemail.com') then
    n := replace(split_part(n, '+', 1), '.', ''); d := 'gmail.com';
  end if;
  return n || '@' || d;
end $$;

create or replace function bp_platform_is_admin(uid uuid default auth.uid()) returns boolean
language sql stable security definer set search_path = public as $$
  select uid is not null and exists (select 1 from platform_admins a where a.user_id = uid)
$$;

create or replace function bp_platform_require_admin() returns uuid language plpgsql stable security definer set search_path = public as $$
begin
  if not bp_platform_is_admin(auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  return auth.uid();
end $$;

-- did this auth user sign in with Google? (a trial is for the Google account of that address only, so nobody can
-- take a trial by signing up with the same address and a password)
create or replace function bp_platform_google(uid uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from auth.users u where u.id = uid
    and (coalesce(u.raw_app_meta_data->'providers', '[]'::jsonb) ? 'google' or u.raw_app_meta_data->>'provider' = 'google'))
$$;

-- the open trial of this auth user (by its e-mail), live or not; null when there is none
create or replace function bp_platform_trial_of(uid uuid) returns platform_trials
language sql stable security definer set search_path = public as $$
  select t.* from platform_trials t join auth.users u on u.id = uid
  where t.revoked_at is null and t.email_key = bp_email_key(u.email) and bp_platform_google(uid)
  order by t.created_at desc limit 1
$$;

-- may this auth user use a trial right now? (the later shop part checks this in bp_role)
create or replace function bp_platform_trial_live(uid uuid default auth.uid()) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select t.expires_at > now() and t.starts_at <= now() and c.status <> 'suspended'
                   from platform_trials t join platform_clients c on c.id = t.client_id
                   where t.id = (bp_platform_trial_of(uid)).id), false)
$$;

create or replace function bp_platform_log(p_action text, p_client uuid, p_trial uuid, p_details jsonb default '{}') returns void
language sql security definer set search_path = public as $$
  insert into platform_log(actor_id, action, client_id, trial_id, details) values (auth.uid(), p_action, p_client, p_trial, coalesce(p_details, '{}'))
$$;

-- the owner's changes to a type's layout (shared/business-types.mjs cleanLayout): refused when not that shape
create or replace function bp_platform_layout_check(l jsonb) returns void language plpgsql immutable set search_path = public as $$
declare feats text[] := array['orders','contacts','repairs','roster','calendar','vaults','dayclose','labels','variants','tables','kitchen','modifiers','weighing','expiry'];
begin
  if l is null or jsonb_typeof(l) <> 'object' or length(l::text) > 20000
     or exists (select 1 from jsonb_object_keys(l) k where k not in ('features', 'categories', 'sale_screen')) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
  if l ? 'features' and (jsonb_typeof(l->'features') <> 'object'
      or exists (select 1 from jsonb_each(l->'features') f where not (f.key = any(feats)) or jsonb_typeof(f.value) <> 'boolean')) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
  if l ? 'categories' and (jsonb_typeof(l->'categories') <> 'array' or jsonb_array_length(l->'categories') > 40
      or exists (select 1 from jsonb_array_elements(l->'categories') c
                 where jsonb_typeof(c) <> 'object' or jsonb_typeof(c->'ar') <> 'string' or jsonb_typeof(c->'en') <> 'string'
                    or length(btrim(c->>'ar')) not between 1 and 60 or length(c->>'en') > 60
                    or exists (select 1 from jsonb_object_keys(c) k where k not in ('ar', 'en')))) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
  if l ? 'sale_screen' and (jsonb_typeof(l->'sale_screen') <> 'object'
      or exists (select 1 from jsonb_object_keys(l->'sale_screen') k where k not in ('view', 'photos'))
      or (l->'sale_screen' ? 'view' and coalesce(l->'sale_screen'->>'view', '') not in ('grid', 'list'))
      or (l->'sale_screen' ? 'photos' and jsonb_typeof(l->'sale_screen'->'photos') <> 'boolean')) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
end $$;

-- a trial row as the pages see it (state worked out on the server, with the server's clock)
create or replace function bp_platform_trial_json(t platform_trials) returns jsonb language sql stable security definer set search_path = public as $$
  select case when t.id is null then null else
    (to_jsonb(t) - 'email_key') || jsonb_build_object(
      'state', case when t.revoked_at is not null then 'revoked' when t.expires_at <= now() then 'expired'
                    when t.starts_at > now() then 'scheduled' else 'active' end,
      'days_left', case when t.revoked_at is null and t.expires_at > now()
                        then ceil(extract(epoch from (t.expires_at - now())) / 86400)::int else 0 end,
      'google_email', (select u.email from auth.users u where u.id = t.user_id)) end
$$;

create or replace function bp_platform_client_json(c platform_clients) returns jsonb language sql stable security definer set search_path = public as $$
  select to_jsonb(c) || jsonb_build_object(
    'trial', bp_platform_trial_json((select t from platform_trials t where t.client_id = c.id order by t.created_at desc limit 1)),
    'trials', (select count(*) from platform_trials t where t.client_id = c.id))
$$;

create or replace function bp_platform_days(v jsonb, dflt int) returns int language plpgsql immutable set search_path = public as $$
begin
  if v is null or jsonb_typeof(v) = 'null' then return dflt; end if;
  if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric <> round((v #>> '{}')::numeric) or (v #>> '{}')::numeric not between 1 and 90 then
    perform bp_raise('INVALID_DAYS');
  end if;
  return (v #>> '{}')::int;
end $$;

-- ---------- who am I (every signed-in person) ----------
-- { admin, member (has a shop account here), email, google, trial: {…, client: {id, name, business_type, layout}} | null }
-- A trial is linked to the Google account on its first sign-in (user_id, claimed_at).
create or replace function bp_platform_me(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); t platform_trials; c platform_clients; em text;
begin
  if uid is null then perform bp_raise('AUTH_EXPIRED'); end if;
  select u.email into em from auth.users u where u.id = uid;
  t := bp_platform_trial_of(uid);
  if t.id is not null and t.user_id is null then
    update platform_trials set user_id = uid, claimed_at = now() where id = t.id returning * into t;
    perform bp_platform_log('trial.claimed', t.client_id, t.id, jsonb_build_object('email', em));
  end if;
  if t.id is not null then select * into c from platform_clients where id = t.client_id; end if;
  return jsonb_build_object(
    'admin', bp_platform_is_admin(uid),
    'member', exists (select 1 from profiles p where p.user_id = uid and p.active),
    'email', em,
    'google', bp_platform_google(uid),
    'trial', case when t.id is null then null else bp_platform_trial_json(t) || jsonb_build_object(
      'live', bp_platform_trial_live(uid),
      'client', jsonb_build_object('id', c.id, 'name', c.name, 'business_type', c.business_type, 'layout', c.layout, 'status', c.status)) end);
end $$;

-- ---------- owner admin ----------
create or replace function bp_platform_clients_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_platform_require_admin();
  return coalesce((select jsonb_agg(bp_platform_client_json(c) order by c.created_at desc) from platform_clients c), '[]');
end $$;

create or replace function bp_platform_client_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c platform_clients;
begin
  perform bp_platform_require_admin();
  select * into c from platform_clients where id = bp_uuid_or_null(a->>'id');
  if c.id is null then perform bp_raise('NOT_FOUND'); end if;
  return bp_platform_client_json(c) || jsonb_build_object(
    'trial_history', coalesce((select jsonb_agg(bp_platform_trial_json(t) order by t.created_at desc) from platform_trials t where t.client_id = c.id), '[]'),
    'log', coalesce((select jsonb_agg(to_jsonb(l) order by l.at desc) from (select * from platform_log where client_id = c.id order by at desc limit 50) l), '[]'));
end $$;

-- create (no id) or change a client: { id?, name, business_type, layout?, status?, contact_email?, phone?, note? }
create or replace function bp_platform_client_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); cid uuid := bp_uuid_or_null(a->>'id'); c platform_clients; old platform_clients;
  nm text := btrim(coalesce(a->>'name', '')); ty text := coalesce(a->>'business_type', '');
  lay jsonb := coalesce(a->'layout', '{}'::jsonb); st text := coalesce(nullif(a->>'status', ''), 'trial');
  em text := nullif(btrim(coalesce(a->>'contact_email', '')), '');
begin
  if length(nm) not between 1 and 120 then perform bp_raise('INVALID_NAME'); end if;
  if not (ty = any(bp_platform_types())) then perform bp_raise('INVALID_TYPE'); end if;
  if st not in ('trial', 'active', 'suspended') then perform bp_raise('INVALID_INPUT'); end if;
  if em is not null and em !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' then perform bp_raise('INVALID_EMAIL'); end if;
  perform bp_platform_layout_check(lay);
  if cid is null then
    insert into platform_clients(name, business_type, layout, status, contact_email, phone, note, created_by)
    values (nm, ty, lay, st, lower(em), left(nullif(btrim(coalesce(a->>'phone', '')), ''), 40), left(nullif(btrim(coalesce(a->>'note', '')), ''), 1000), uid)
    returning * into c;
    perform bp_platform_log('client.created', c.id, null, jsonb_build_object('name', c.name, 'business_type', c.business_type));
  else
    select * into old from platform_clients where platform_clients.id = cid for update;
    if old.id is null then perform bp_raise('NOT_FOUND'); end if;
    update platform_clients set name = nm, business_type = ty, layout = lay, status = st, contact_email = lower(em),
      phone = left(nullif(btrim(coalesce(a->>'phone', '')), ''), 40), note = left(nullif(btrim(coalesce(a->>'note', '')), ''), 1000), updated_at = now()
    where platform_clients.id = old.id returning * into c;
    perform bp_platform_log('client.updated', c.id, null, jsonb_strip_nulls(jsonb_build_object(
      'name', case when old.name <> c.name then c.name end,
      'business_type', case when old.business_type <> c.business_type then c.business_type end,
      'status', case when old.status <> c.status then c.status end,
      'layout', case when old.layout <> c.layout then true end)));
  end if;
  return bp_platform_client_json(c);
end $$;

-- give an e-mail a free trial of a client: { client_id, email, days? (default 14, 1..90) }
-- An e-mail has one open trial at a time: a live one must be extended or revoked instead; an expired one is
-- closed as 'replaced'.
create or replace function bp_platform_trial_grant(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); cid uuid := bp_uuid_or_null(a->>'client_id');
  em text := lower(btrim(coalesce(a->>'email', ''))); k text; d int := bp_platform_days(a->'days', 14);
  prev platform_trials; t platform_trials;
begin
  if not exists (select 1 from platform_clients where id = cid) then perform bp_raise('NOT_FOUND'); end if;
  if em !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' or length(em) > 254 then perform bp_raise('INVALID_EMAIL'); end if;
  k := bp_email_key(em);
  select * into prev from platform_trials where email_key = k and revoked_at is null for update;
  if prev.id is not null and prev.expires_at > now() then perform bp_raise('TRIAL_EXISTS'); end if;
  if prev.id is not null then
    update platform_trials set revoked_at = now(), revoked_by = uid, revoke_reason = 'replaced' where id = prev.id;
  end if;
  insert into platform_trials(client_id, email, email_key, starts_at, expires_at, created_by)
  values (cid, em, k, now(), now() + make_interval(days => d), uid) returning * into t;
  perform bp_platform_log('trial.granted', cid, t.id, jsonb_build_object('email', em, 'days', d, 'expires_at', t.expires_at));
  return bp_platform_trial_json(t);
end $$;

-- more days on a trial that is not revoked: { id, days (1..90) }; days count from its end, or from now when expired
create or replace function bp_platform_trial_extend(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); t platform_trials; d int := bp_platform_days(a->'days', null);
begin
  if d is null then perform bp_raise('INVALID_DAYS'); end if;
  select * into t from platform_trials where id = bp_uuid_or_null(a->>'id') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.revoked_at is not null then perform bp_raise('TRIAL_REVOKED'); end if;
  update platform_trials set expires_at = greatest(expires_at, now()) + make_interval(days => d) where id = t.id returning * into t;
  perform bp_platform_log('trial.extended', t.client_id, t.id, jsonb_build_object('days', d, 'expires_at', t.expires_at));
  return bp_platform_trial_json(t);
end $$;

-- end a trial now: { id }
create or replace function bp_platform_trial_revoke(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); t platform_trials;
begin
  select * into t from platform_trials where id = bp_uuid_or_null(a->>'id') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.revoked_at is not null then return bp_platform_trial_json(t); end if;
  update platform_trials set revoked_at = now(), revoked_by = uid, revoke_reason = 'revoked' where id = t.id returning * into t;
  perform bp_platform_log('trial.revoked', t.client_id, t.id, jsonb_build_object('email', t.email));
  return bp_platform_trial_json(t);
end $$;

-- ---------- Supabase Auth hook: Customize Access Token ----------
-- Runs as supabase_auth_admin each time GoTrue issues or refreshes a token. Refuses only a person with no shop
-- account (profiles), who is not a platform admin and has no live trial; everyone else gets the token unchanged.
create or replace function bp_auth_access_token_hook(event jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(event->>'user_id');
begin
  if uid is null
     or exists (select 1 from profiles p where p.user_id = uid)
     or bp_platform_is_admin(uid)
     or bp_platform_trial_live(uid) then
    return jsonb_build_object('claims', event->'claims');
  end if;
  return jsonb_build_object('error', jsonb_build_object('http_code', 403,
    'message', case when (bp_platform_trial_of(uid)).id is not null then 'TRIAL_EXPIRED' else 'NOT_ALLOWED' end));
end $$;

-- ---------- grants ----------
do $$ declare f text; begin
  foreach f in array array['bp_platform_me(jsonb)','bp_platform_clients_list(jsonb)','bp_platform_client_get(jsonb)','bp_platform_client_save(jsonb)',
                           'bp_platform_trial_grant(jsonb)','bp_platform_trial_extend(jsonb)','bp_platform_trial_revoke(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- helpers are for the functions above only
  foreach f in array array['bp_platform_is_admin(uuid)','bp_platform_require_admin()','bp_platform_google(uuid)','bp_platform_trial_of(uuid)',
                           'bp_platform_trial_live(uuid)','bp_platform_log(text,uuid,uuid,jsonb)','bp_platform_trial_json(platform_trials)',
                           'bp_platform_client_json(platform_clients)','bp_auth_access_token_hook(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant usage on schema public to supabase_auth_admin;
    grant execute on function bp_auth_access_token_hook(jsonb) to supabase_auth_admin;
  end if;
end $$;

-- ---------- first platform admin ----------
-- This cloud's shop owner (the earliest active owner) runs the platform. More admins are added by SQL for now:
--   insert into platform_admins(user_id) select id from auth.users where email = '<their e-mail>';
insert into platform_admins(user_id)
select p.user_id from profiles p where p.role = 'owner' and p.active order by p.created_at, p.user_id limit 1
on conflict do nothing;
`;export{e as default};
