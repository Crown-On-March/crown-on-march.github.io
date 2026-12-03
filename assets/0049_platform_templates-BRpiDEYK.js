const e=`-- 0049: the owner edits any business type from the dashboard. Each type's built-in template lives in
-- shared/business-types.mjs; the owner's own version is stored here as changes on top of it (same shape as a
-- client's layout, checked by bp_platform_layout_check), plus an optional icon. A client's layout is then
-- built-in template + owner's version + the client's own changes, so editing a type reaches every client that kept
-- the default. Removing a row (saving an empty version) goes back to the built-in template.

create table if not exists platform_type_templates (
  type_id text primary key check (type_id = any(bp_platform_types())),
  layout jsonb not null default '{}',
  icon text check (icon is null or length(icon) between 1 and 16),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table platform_type_templates enable row level security;
revoke all on platform_type_templates from public, anon, authenticated;

-- every type the owner changed: { <type id>: { layout, icon, updated_at } }
create or replace function bp_platform_templates(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
begin
  perform bp_platform_require_admin();
  return coalesce((select jsonb_object_agg(type_id, jsonb_build_object('layout', layout, 'icon', icon, 'updated_at', updated_at))
    from platform_type_templates), '{}');
end $$;

-- { type, layout, icon? }: the owner's version of a type; an empty layout and no icon go back to the built-in one
create or replace function bp_platform_template_save(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); ty text := a->>'type'; lay jsonb := coalesce(a->'layout', '{}');
  ic text := nullif(btrim(coalesce(a->>'icon', '')), '');
begin
  if ty is null or not (ty = any(bp_platform_types())) then perform bp_raise('INVALID_TYPE'); end if;
  perform bp_platform_layout_check(lay);
  if ic is not null and length(ic) > 16 then perform bp_raise('INVALID_INPUT'); end if;
  if lay = '{}'::jsonb and ic is null then
    delete from platform_type_templates where type_id = ty;
    perform bp_platform_log('type.reset', null, null, jsonb_build_object('type', ty));
  else
    insert into platform_type_templates(type_id, layout, icon, updated_by) values (ty, lay, ic, uid)
      on conflict (type_id) do update set layout = excluded.layout, icon = excluded.icon, updated_by = uid, updated_at = now();
    perform bp_platform_log('type.changed', null, null, jsonb_build_object('type', ty, 'layout', lay, 'icon', ic));
  end if;
  return bp_platform_templates();
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_platform_templates(jsonb)','bp_platform_template_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
