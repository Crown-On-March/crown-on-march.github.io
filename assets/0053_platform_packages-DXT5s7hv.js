const e=`-- 0053: client packages (plans) for COM POS.
--   platform_settings 'packages': the owner's version of the packages shown on the public Packages page (#/packages);
--     null = the built-in set (shared/packages.mjs). Each: { id, price (SAR a month), devices?, staff?, popular?,
--     ar: { name, tag, features[] }, en: { ... } }.
--   platform_join_requests.package and platform_clients.package: the package picked (an id, or null).
--   bp_platform_public gives visitors the packages; bp_platform_settings_save checks and stores them;
--   bp_platform_join and bp_platform_client_save take { package }.

alter table platform_join_requests add column if not exists package text check (package is null or package ~ '^[a-z0-9_-]{1,30}$');
alter table platform_clients add column if not exists package text check (package is null or package ~ '^[a-z0-9_-]{1,30}$');

alter table platform_settings drop constraint if exists platform_settings_key_check;
alter table platform_settings add constraint platform_settings_key_check
  check (key in ('trial_days', 'join_open', 'support_phone', 'support_whatsapp', 'support_email', 'domain', 'packages'));

-- a package id as stored (null when empty), or INVALID_PACKAGE
create or replace function bp_platform_package_id(v jsonb) returns text language plpgsql immutable set search_path = public as $$
declare s text;
begin
  if v is null or jsonb_typeof(v) = 'null' then return null; end if;
  if jsonb_typeof(v) <> 'string' then perform bp_raise('INVALID_PACKAGE'); end if;
  s := nullif(lower(btrim(v #>> '{}')), '');
  if s is not null and s !~ '^[a-z0-9_-]{1,30}$' then perform bp_raise('INVALID_PACKAGE'); end if;
  return s;
end $$;

-- the packages list, checked and cleaned (INVALID_PACKAGES when it does not fit)
create or replace function bp_platform_packages_check(v jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare p jsonb; l text; x jsonb; f jsonb; out jsonb := '[]'; ids text[] := '{}'; id text; one jsonb; feats jsonb;
begin
  if v is null or jsonb_typeof(v) = 'null' then return 'null'::jsonb; end if;
  if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) not between 1 and 6 or length(v::text) > 20000 then perform bp_raise('INVALID_PACKAGES'); end if;
  for p in select e from jsonb_array_elements(v) e loop
    if jsonb_typeof(p) <> 'object' then perform bp_raise('INVALID_PACKAGES'); end if;
    id := lower(coalesce(p->>'id', ''));
    if id !~ '^[a-z0-9_-]{1,30}$' or id = any(ids) then perform bp_raise('INVALID_PACKAGES'); end if;
    ids := ids || id;
    if jsonb_typeof(p->'price') <> 'number' or (p->>'price')::numeric not between 0 and 100000 then perform bp_raise('INVALID_PACKAGES'); end if;
    one := jsonb_build_object('id', id, 'price', round((p->>'price')::numeric, 2), 'popular', coalesce(p->>'popular', 'false') = 'true');
    foreach l in array array['devices', 'staff'] loop
      if p->l is null or jsonb_typeof(p->l) = 'null' then one := one || jsonb_build_object(l, null);
      elsif jsonb_typeof(p->l) = 'number' and (p->>l)::numeric = floor((p->>l)::numeric) and (p->>l)::int between 1 and 1000 then one := one || jsonb_build_object(l, (p->>l)::int);
      else perform bp_raise('INVALID_PACKAGES'); end if;
    end loop;
    foreach l in array array['ar', 'en'] loop
      x := p->l;
      if jsonb_typeof(x) <> 'object' or length(btrim(coalesce(x->>'name', ''))) not between 1 and 40 or length(coalesce(x->>'tag', '')) > 80
        or jsonb_typeof(x->'features') <> 'array' or jsonb_array_length(x->'features') > 12 then perform bp_raise('INVALID_PACKAGES'); end if;
      feats := '[]';
      for f in select e from jsonb_array_elements(x->'features') e loop
        if jsonb_typeof(f) <> 'string' or length(btrim(f #>> '{}')) > 120 then perform bp_raise('INVALID_PACKAGES'); end if;
        if btrim(f #>> '{}') <> '' then feats := feats || to_jsonb(btrim(f #>> '{}')); end if;
      end loop;
      one := one || jsonb_build_object(l, jsonb_build_object('name', btrim(x->>'name'), 'tag', btrim(coalesce(x->>'tag', '')), 'features', feats));
    end loop;
    out := out || jsonb_build_array(one);
  end loop;
  return out;
end $$;

-- the settings with their defaults (packages: null = the built-in set)
create or replace function bp_platform_settings() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('trial_days', 14, 'join_open', true, 'support_phone', '', 'support_whatsapp', '', 'support_email', '', 'domain', '', 'packages', null)
    || coalesce((select jsonb_object_agg(key, value) from platform_settings), '{}'::jsonb)
$$;

-- settings save: packages handled here, the rest as in 0048
alter function bp_platform_settings_save(jsonb) rename to bp_platform_settings_save_0048;
create or replace function bp_platform_settings_save(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); v jsonb;
begin
  if jsonb_typeof(a) <> 'object' then perform bp_raise('INVALID_INPUT'); end if;
  if a ? 'packages' then
    v := bp_platform_packages_check(a->'packages');
    if jsonb_typeof(v) = 'null' then delete from platform_settings where key = 'packages';
    else insert into platform_settings(key, value, updated_by) values ('packages', v, uid)
      on conflict (key) do update set value = excluded.value, updated_by = uid, updated_at = now();
    end if;
    perform bp_platform_log('settings.changed', null, null, jsonb_build_object('packages', coalesce(jsonb_array_length(nullif(v, 'null'::jsonb)), 0)));
  end if;
  return bp_platform_settings_save_0048(a - 'packages');
end $$;

-- public: what a visitor's page needs (+ the packages)
create or replace function bp_platform_public(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('join_open', s->'join_open', 'support_phone', s->'support_phone', 'support_whatsapp', s->'support_whatsapp',
    'support_email', s->'support_email', 'trial_days', s->'trial_days', 'packages', s->'packages')
  from (select bp_platform_settings() s) x
$$;

-- join: { ..., package? } is kept on the request
alter function bp_platform_join(jsonb) rename to bp_platform_join_0048;
create or replace function bp_platform_join(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pk text := bp_platform_package_id(a->'package'); r jsonb;
begin
  r := bp_platform_join_0048(a - 'package');
  update platform_join_requests set package = pk
    where email_key = bp_email_key(lower(btrim(coalesce(a->>'email', '')))) and status = 'new';
  return r;
end $$;

-- client save: { ..., package? } (left as it is when not given)
alter function bp_platform_client_save(jsonb) rename to bp_platform_client_save_0044;
create or replace function bp_platform_client_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pk text; r jsonb; c platform_clients;
begin
  perform bp_platform_require_admin();
  if a ? 'package' then pk := bp_platform_package_id(a->'package'); end if;
  r := bp_platform_client_save_0044(a - 'package');
  if a ? 'package' then
    update platform_clients set package = pk where id = (r->>'id')::uuid and package is distinct from pk returning * into c;
    if c.id is not null then
      perform bp_platform_log('client.updated', c.id, null, jsonb_build_object('package', coalesce(pk, '')));
      return bp_platform_client_json(c);
    end if;
  end if;
  return r;
end $$;

-- ---------- grants ----------
revoke all on function bp_platform_join(jsonb) from public;
grant execute on function bp_platform_join(jsonb) to anon, authenticated;
revoke all on function bp_platform_public(jsonb) from public;
grant execute on function bp_platform_public(jsonb) to anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['bp_platform_settings_save(jsonb)','bp_platform_client_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_platform_settings()','bp_platform_join_0048(jsonb)','bp_platform_settings_save_0048(jsonb)',
      'bp_platform_client_save_0044(jsonb)','bp_platform_package_id(jsonb)','bp_platform_packages_check(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
