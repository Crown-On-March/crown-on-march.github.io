const e=`-- 0078: feature tiers for the client packages (shared/tiers.mjs).
--   Every platform feature sits in one tier: standard ⊂ premium ⊂ comprehensive.
--   platform_settings.packages: each package may now carry { tier } (standard | premium | comprehensive); kept by the
--     check, null when not given (the page then uses the package's place: 1st standard, 2nd premium, 3rd comprehensive).
--   platform_settings 'feature_tiers': the owner's moves of features to another tier, { featureId: tier }; null = the
--     built-in tiers. Visitors get it with the packages (bp_platform_public) so the comparison shows the owner's version.
-- No rename and no drop of a function: every function here is replaced in place.

alter table platform_settings drop constraint if exists platform_settings_key_check;
alter table platform_settings add constraint platform_settings_key_check
  check (key in ('trial_days', 'join_open', 'support_phone', 'support_whatsapp', 'support_email', 'domain', 'packages', 'feature_tiers'));

-- a tier id (null when empty), or INVALID_PACKAGES
create or replace function bp_platform_tier_id(v jsonb) returns text language plpgsql immutable set search_path = public as $$
begin
  if v is null or jsonb_typeof(v) = 'null' then return null; end if;
  if jsonb_typeof(v) <> 'string' or (v #>> '{}') not in ('standard', 'premium', 'comprehensive') then perform bp_raise('INVALID_PACKAGES'); end if;
  return v #>> '{}';
end $$;

-- the packages list checked as in 0053, each with its tier kept
create or replace function bp_platform_packages_tiers_check(v jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare base jsonb := bp_platform_packages_check(v); out jsonb := '[]'; i int;
begin
  if jsonb_typeof(base) = 'null' then return base; end if;
  for i in 0 .. jsonb_array_length(base) - 1 loop
    out := out || jsonb_build_array(base->i || jsonb_build_object('tier', bp_platform_tier_id(v->i->'tier')));
  end loop;
  return out;
end $$;

-- the owner's feature moves, checked ({ id: tier }, at most 100), or INVALID_FEATURE_TIERS; null/{} = none
create or replace function bp_platform_feature_tiers_check(v jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare k text; x jsonb;
begin
  if v is null or jsonb_typeof(v) = 'null' then return 'null'::jsonb; end if;
  if jsonb_typeof(v) <> 'object' or (select count(*) from jsonb_object_keys(v)) > 100 then perform bp_raise('INVALID_FEATURE_TIERS'); end if;
  for k, x in select key, value from jsonb_each(v) loop
    if k !~ '^[a-z0-9_-]{1,30}$' or jsonb_typeof(x) <> 'string' or (x #>> '{}') not in ('standard', 'premium', 'comprehensive') then
      perform bp_raise('INVALID_FEATURE_TIERS');
    end if;
  end loop;
  return case when v = '{}'::jsonb then 'null'::jsonb else v end;
end $$;

-- the settings with their defaults (+ feature_tiers: null = the built-in tiers)
create or replace function bp_platform_settings() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('trial_days', 14, 'join_open', true, 'support_phone', '', 'support_whatsapp', '', 'support_email', '', 'domain', '',
      'packages', null, 'feature_tiers', null)
    || coalesce((select jsonb_object_agg(key, value) from platform_settings), '{}'::jsonb)
$$;

-- settings save: packages (with tiers) and feature_tiers here, the rest as in 0048
create or replace function bp_platform_settings_save(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); v jsonb; k text;
begin
  if jsonb_typeof(a) <> 'object' then perform bp_raise('INVALID_INPUT'); end if;
  foreach k in array array['packages', 'feature_tiers'] loop
    if a ? k then
      v := case k when 'packages' then bp_platform_packages_tiers_check(a->k) else bp_platform_feature_tiers_check(a->k) end;
      if jsonb_typeof(v) = 'null' then delete from platform_settings where key = k;
      else insert into platform_settings(key, value, updated_by) values (k, v, uid)
        on conflict (key) do update set value = excluded.value, updated_by = uid, updated_at = now();
      end if;
      perform bp_platform_log('settings.changed', null, null, jsonb_build_object(k,
        case when jsonb_typeof(v) = 'array' then jsonb_array_length(v) when jsonb_typeof(v) = 'object' then (select count(*) from jsonb_object_keys(v)) else 0 end));
    end if;
  end loop;
  return bp_platform_settings_save_0048(a - 'packages' - 'feature_tiers');
end $$;

-- public: what a visitor's page needs (+ the owner's feature tiers)
create or replace function bp_platform_public(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('join_open', s->'join_open', 'support_phone', s->'support_phone', 'support_whatsapp', s->'support_whatsapp',
    'support_email', s->'support_email', 'trial_days', s->'trial_days', 'packages', s->'packages', 'feature_tiers', s->'feature_tiers')
  from (select bp_platform_settings() s) x
$$;

-- ---------- grants ----------
revoke all on function bp_platform_public(jsonb) from public;
grant execute on function bp_platform_public(jsonb) to anon, authenticated;
revoke all on function bp_platform_settings_save(jsonb) from public, anon;
grant execute on function bp_platform_settings_save(jsonb) to authenticated;
do $$ declare f text; begin
  foreach f in array array['bp_platform_settings()','bp_platform_tier_id(jsonb)','bp_platform_packages_tiers_check(jsonb)','bp_platform_feature_tiers_check(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
