const e=`-- 0012: Board Phone POS 1.5 — attendance through sign-in, devices labelled "<name or type> · <person>",
-- staff insights. docs/spec-1.5.md.
--
-- Run after 0011_v14.sql. Re-runnable: only \`create ... if not exists\`, \`create or replace\`,
-- \`alter table ... add column if not exists\`, constraints added inside \`if not exists\` blocks,
-- \`insert ... on conflict\` and grants. It never removes a table, a column, a row or a function, so 1.3 / 1.4 apps
-- keep working against it. (0010's grant loop revokes every bp_* function it does not list: if 0010 is ever run
-- again, run 0011 and then this file after it, so the 1.4 and 1.5 channels get their grants back.)
--
--   * attendance: method (manual | station | signin | switch | auto_close | owner_edit), needs_review, reviewed_by,
--     reviewed_at, last_activity_at, edit_reason, device_id, device_type. A punch is inserted once; afterwards only
--     the undo (deleted_at), the review columns, its time and edit_reason change (last writer wins on updated_at).
--   * clock-in on sign-in (bp_attendance_signin), its 2-minute undo (bp_attendance_undo, log attendance.undo),
--     the automatic clock-out of a forgotten shift (bp_attendance_auto_close: shift end + auto_out_after_min,
--     needs_review = true, last_activity_at = the person's last sale or logged action; id = bp_uuid5(<in id> ||
--     ':auto_close') as on the PC) and the owner's review / edit (bp_attendance_review).
--   * attendance_settings gains auto_in_on_signin, signin_pc_only, include_owner, end_shift_prompt,
--     auto_out_after_min, auto_out_time, edit_roles, edit_reason_required, geofence_radius_m, web_limit,
--     staff_own_only, punch_station (defaults in bp_settings_defaults). Phone check-in stays a separate button,
--     limited to geofence_radius_m around the shop when web_limit = 'location' and the shop location is set.
--   * devices: one row per PC / browser (id = the PC's local device_id, or the browser's localStorage id sent in
--     the x-bp-device header and in a.device_id). name, type_id, blocked are set by the owner (settings.edit);
--     the types live in the setting device_types. Punches and log rows carry device_id / device_type, and their
--     device_label becomes "<device name, else its type>".
--   * bp_insights_staff: the facts of Insights > Staff (electron/insights.js staffFacts returns the same object).
--   * bp_me reports sync_rules 12: a 1.5 PC holds its devices rows and the device_types setting in the outbox
--     until it sees 12, then sends the punches an older cloud kept without their 1.5 columns again.

-- ============================================================================ attendance: new columns
alter table attendance add column if not exists method text not null default 'manual';
alter table attendance add column if not exists needs_review boolean default false;
alter table attendance add column if not exists reviewed_by uuid;
alter table attendance add column if not exists reviewed_at timestamptz;
alter table attendance add column if not exists last_activity_at text;
alter table attendance add column if not exists edit_reason text;
alter table attendance add column if not exists device_id uuid;
alter table attendance add column if not exists device_type text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'attendance_method_ok') then
    alter table attendance add constraint attendance_method_ok
      check (method in ('manual','station','signin','switch','auto_close','owner_edit'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'attendance_edit_reason_ok') then
    alter table attendance add constraint attendance_edit_reason_ok check (edit_reason is null or length(edit_reason) <= 200);
  end if;
end $$;
create index if not exists attendance_review on attendance(needs_review) where needs_review;
create index if not exists attendance_user on attendance(user_id, work_date);

-- ============================================================================ activity log: the device
alter table activity_log add column if not exists device_id uuid;
alter table activity_log add column if not exists device_type text;

-- ============================================================================ devices
create table if not exists devices (
  id uuid primary key,
  kind text not null default 'web',
  code text,
  name text,
  type_id text not null default 'personal',
  blocked boolean not null default false,
  last_seen_at timestamptz, last_user_id uuid, last_user_name text, user_agent text, updated_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'devices_kind_ok') then
    alter table devices add constraint devices_kind_ok check (kind in ('pc','web'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'devices_name_ok') then
    alter table devices add constraint devices_name_ok check (name is null or length(name) <= 40);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'devices_type_ok') then
    alter table devices add constraint devices_type_ok check (type_id ~ '^[a-z0-9_-]{1,24}$');
  end if;
end $$;
create index if not exists devices_sync_xid on devices(sync_xid);
alter table devices enable row level security;
revoke all on devices from anon, authenticated;
create or replace trigger devices_xid before update on devices for each row execute function bp_touch_xid();

-- ============================================================================ settings defaults (+ 1.5 keys)
create or replace function bp_settings_defaults() returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'invoice_template', '{"paper":"80","lang":"ar","font":"m","copies":1,"show":{"logo":true,"vat_no":true,"qr":true,"customer":true,"cashier":true,"barcode":false,"discount":true,"thanks":true,"policy":true,"social":true},"header_ar":"","header_en":"","footer_ar":"شكراً لزيارتكم","footer_en":"Thank you for your visit","policy_ar":"","policy_en":"","social":""}',
    'invoice_logo', '',
    'report_templates', '{"daily_sales":{"paper":"A4","format":"xlsx"},"pnl":{"paper":"A4","format":"pdf"},"inventory":{"paper":"A4L","format":"xlsx"},"staff":{"paper":"A4","format":"xlsx"},"purchases":{"paper":"A4","format":"pdf"}}',
    'attendance_settings', '{"shifts":[{"id":"am","name_ar":"الصباحية","name_en":"Morning","start":"09:00","end":"17:00","staff":[]},{"id":"pm","name_ar":"المسائية","name_en":"Evening","start":"15:00","end":"23:00","staff":[]}],"grace_min":10,"break_min":30,"day_cutoff":"03:00","allow_web":true,"save_location":true,"require_location":false,"shop_lat":null,"shop_lng":null,"auto_in_on_signin":true,"signin_pc_only":true,"include_owner":false,"end_shift_prompt":true,"auto_out_after_min":30,"auto_out_time":"shift_end","edit_roles":["owner"],"edit_reason_required":true,"geofence_radius_m":150,"web_limit":"location","staff_own_only":true,"punch_station":true}',
    'card_settings', '{"require_approval":true,"accepted":["mada","visa","mastercard","applepay"]}',
    'sales_rules', '{"edit_window_h":24,"return_days":7}',
    'device_types', '{"types":[{"id":"store","name_ar":"كمبيوتر المحل","name_en":"Store PC","attendance":true,"color":"#2F55D4","icon":"pc"},{"id":"personal","name_ar":"جهاز شخصي","name_en":"Personal device","attendance":false,"color":"#7B5CE0","icon":"phone"}]}')
$$;

-- setting values: the 1.3 JSON keys, plus device_types and the 1.5 attendance keys checked for their types
create or replace function bp_setting_check(k text, v text) returns text language plpgsql immutable as $$
declare j jsonb;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules', 'device_types') then
    if v is null or length(v) > 8000 then perform bp_raise('TEMPLATE_INVALID'); end if;
    begin j := v::jsonb; exception when others then perform bp_raise('TEMPLATE_INVALID'); end;
    if jsonb_typeof(j) <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_template' then -- ZATCA: the QR code is always printed
      j := j || jsonb_build_object('show', (case when jsonb_typeof(j->'show') = 'object' then j->'show' else '{}' end) || '{"qr":true}');
    end if;
    if k = 'attendance_settings' then
      if (j ? 'auto_out_after_min' and (jsonb_typeof(j->'auto_out_after_min') <> 'number' or (j->>'auto_out_after_min')::numeric not between 0 and 720))
         or (j ? 'geofence_radius_m' and (jsonb_typeof(j->'geofence_radius_m') <> 'number' or (j->>'geofence_radius_m')::numeric not between 10 and 5000))
         or (j ? 'auto_out_time' and coalesce(j->>'auto_out_time', '') not in ('shift_end', 'last_activity'))
         or (j ? 'web_limit' and coalesce(j->>'web_limit', '') not in ('location', 'none', 'wifi'))
         or (j ? 'edit_roles' and jsonb_typeof(j->'edit_roles') <> 'array') then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'device_types' and jsonb_typeof(j->'types') <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    return j::text;
  elsif k = 'invoice_logo' then
    v := coalesce(v, '');
    if v = '' then return ''; end if;
    if length(v) > 120000 then perform bp_raise('LOGO_TOO_LARGE'); end if;
    if v !~ '^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$' then perform bp_raise('TEMPLATE_INVALID'); end if;
    return v;
  end if;
  return v;
end $$;

-- ============================================================================ devices: helpers
-- the browser's device id (x-bp-device request header), or null
create or replace function bp_header_device() returns uuid language plpgsql stable as $$
declare v text;
begin
  begin v := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-bp-device';
  exception when others then v := null; end;
  return bp_uuid_or_null(v);
end $$;

-- the device types: the stored list, with the two built-in types always there
create or replace function bp_device_types() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare stored jsonb := bp_json_setting('device_types') -> 'types';
  defs jsonb := (bp_settings_defaults() ->> 'device_types')::jsonb -> 'types'; out jsonb := '[]'; d jsonb;
begin
  if stored is null or jsonb_typeof(stored) <> 'array' then stored := '[]'; end if;
  for d in select x from jsonb_array_elements(defs) x loop
    if not exists (select 1 from jsonb_array_elements(stored) s where s->>'id' = d->>'id') then out := out || jsonb_build_array(d || '{"builtin":true}'); end if;
  end loop;
  return out || coalesce((select jsonb_agg(s || jsonb_build_object('builtin', exists (select 1 from jsonb_array_elements(defs) z where z->>'id' = s->>'id')))
                            from jsonb_array_elements(stored) s where jsonb_typeof(s) = 'object' and coalesce(s->>'id', '') ~ '^[a-z0-9_-]{1,24}$'), '[]');
end $$;

create or replace function bp_device_type(tid text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select x from jsonb_array_elements(bp_device_types()) x where x->>'id' = tid limit 1),
                  (select x from jsonb_array_elements(bp_device_types()) x where x->>'id' = 'personal' limit 1))
$$;

-- does a sign-in on a device of this type clock in? (signin_pc_only off: every device)
create or replace function bp_device_counts(tid text, cfg jsonb) returns boolean language sql stable security definer set search_path = public as $$
  select case when coalesce((cfg->>'signin_pc_only')::boolean, true) = false then true
              else coalesce((bp_device_type(coalesce(tid, 'personal'))->>'attendance')::boolean, false) end
$$;

-- 'جوال · iPhone · Safari' from the caller's User-Agent (spec 1.3 5.1); 1.5: the name the owner gave this browser
-- in Settings > Devices, else its type
create or replace function bp_device_label() returns text language plpgsql stable security definer set search_path = public as $$
declare ua text := ''; kind text; os text; br text; d devices;
begin
  select * into d from devices where id = bp_header_device() and deleted_at is null;
  if d.id is not null then return coalesce(nullif(d.name, ''), bp_device_type(d.type_id)->>'name_ar', 'جهاز شخصي'); end if;
  begin ua := coalesce(nullif(current_setting('request.headers', true), '')::jsonb ->> 'user-agent', '');
  exception when others then ua := ''; end;
  if ua = '' then return 'ويب'; end if;
  kind := case when ua ~* 'ipad|tablet' then 'جهاز لوحي' when ua ~* 'iphone|android.*mobile|mobile' then 'جوال' else 'متصفح' end;
  os := case when ua ~* 'iphone' then 'iPhone' when ua ~* 'ipad' then 'iPad' when ua ~* 'android' then 'Android'
             when ua ~* 'windows' then 'Windows' when ua ~* 'mac os' then 'Mac' when ua ~* 'linux' then 'Linux' else null end;
  br := case when ua ~* 'edg/' then 'Edge' when ua ~* 'samsungbrowser' then 'Samsung' when ua ~* 'fxios|firefox' then 'Firefox'
             when ua ~* 'crios|chrome' then 'Chrome' when ua ~* 'safari' then 'Safari' else null end;
  return concat_ws(' · ', kind, os, br);
end $$;

-- the caller's browser (a web device; a PC's id is never taken by a browser)
create or replace function bp_web_device(a jsonb) returns devices language plpgsql stable security definer set search_path = public as $$
declare d devices; did uuid := coalesce(bp_uuid_or_null(a->>'device_id'), bp_header_device());
begin
  if did is null then return null; end if;
  select * into d from devices where id = did and kind = 'web' and deleted_at is null;
  return d;
end $$;

-- activity log writer: as 0010, plus the device of the caller
create or replace function bp_log(p_action text, p_category text, p_entity_type text default null, p_entity_id text default null,
  p_entity_label text default null, p_details jsonb default '{}', p_severity text default 'info', p_ref uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare lid uuid := gen_random_uuid(); pr profiles; d devices;
begin
  select * into pr from profiles where user_id = auth.uid();
  select * into d from devices where id = bp_header_device() and deleted_at is null;
  insert into activity_log(id, at, local_at, actor_id, actor_name, actor_role, device_code, device_label, source, action, category,
                           entity_type, entity_id, entity_label, severity, ref_id, details, device_id, device_type)
  values (lid, clock_timestamp(), bp_now_local(), auth.uid(), coalesce(pr.display_name, 'النظام'), pr.role, 'W', bp_device_label(), 'web',
          p_action, p_category, p_entity_type, p_entity_id, p_entity_label, coalesce(p_severity, 'info'), p_ref, coalesce(p_details, '{}'),
          d.id, coalesce(d.type_id, 'personal'));
  return lid;
end $$;

create or replace function bp_device_json(d devices) returns jsonb language sql stable as $$
  select (to_jsonb(d) - 'sync_xid' - 'user_agent') || jsonb_build_object('self', d.id = bp_header_device())
$$;

-- {device_id, user_agent?}: the browser says who uses it now (after a sign-in and at app start). A new browser is
-- a personal device. Returns {device, types, blocked} (blocked: the owner blocked it; staff are signed out).
create or replace function bp_devices_touch(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); did uuid := bp_uuid_or_null(a->>'device_id'); d devices; who staff_access;
  ua text;
begin
  if did is null then perform bp_raise('INVALID_INPUT'); end if;
  begin ua := left(coalesce(nullif(a->>'user_agent', ''), nullif(current_setting('request.headers', true), '')::jsonb ->> 'user-agent'), 300);
  exception when others then ua := left(a->>'user_agent', 300); end;
  select * into who from staff_access where id = auth.uid();
  select * into d from devices where id = did;
  if d.id is not null and d.kind <> 'web' then perform bp_raise('DEVICE_INVALID'); end if;
  insert into devices(id, kind, code, type_id, last_seen_at, last_user_id, last_user_name, user_agent)
  values (did, 'web', 'W', 'personal', now(), auth.uid(), who.display_name, ua)
  on conflict (id) do update set last_seen_at = now(), last_user_id = excluded.last_user_id, last_user_name = excluded.last_user_name,
                                 user_agent = coalesce(excluded.user_agent, devices.user_agent), updated_at = now()
  returning * into d;
  return jsonb_build_object('device', bp_device_json(d), 'types', bp_device_types(), 'blocked', d.blocked and r <> 'owner');
end $$;

-- {} -> {devices, types, self}: everyone signed in (to show "<device> · <person>")
create or replace function bp_devices_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff','device']);
begin
  return jsonb_build_object(
    'devices', coalesce((select jsonb_agg(bp_device_json(d) order by d.kind, d.created_at, d.id) from devices d where d.deleted_at is null), '[]'),
    'types', bp_device_types(), 'self', bp_header_device());
end $$;

-- {id, name?, type_id?, blocked?}: settings.edit (the owner always); log device.update
create or replace function bp_devices_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('settings', 'edit'); did uuid := bp_id_arg(a); d devices; n devices; nm text; tid text; bl boolean;
  ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}';
begin
  select * into d from devices where id = did and deleted_at is null;
  if d.id is null then perform bp_raise('NOT_FOUND'); end if;
  nm := d.name; tid := d.type_id; bl := d.blocked;
  if a ? 'name' then
    nm := nullif(btrim(coalesce(a->>'name', '')), '');
    if length(nm) > 40 then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if a ? 'type_id' then
    tid := a->>'type_id';
    if not exists (select 1 from jsonb_array_elements(bp_device_types()) x where x->>'id' = tid) then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if a ? 'blocked' then
    if jsonb_typeof(a->'blocked') <> 'boolean' then perform bp_raise('INVALID_INPUT'); end if;
    bl := (a->>'blocked')::boolean;
  end if;
  if bl and did = bp_header_device() then perform bp_raise('DEVICE_SELF'); end if;
  if nm is distinct from d.name then ch := ch || 'name'::text; b := b || jsonb_build_object('name', d.name); af := af || jsonb_build_object('name', nm); end if;
  if tid is distinct from d.type_id then ch := ch || 'type_id'::text; b := b || jsonb_build_object('type_id', d.type_id); af := af || jsonb_build_object('type_id', tid); end if;
  if bl is distinct from d.blocked then ch := ch || 'blocked'::text; b := b || jsonb_build_object('blocked', d.blocked); af := af || jsonb_build_object('blocked', bl); end if;
  if array_length(ch, 1) is null then return bp_device_json(d); end if;
  update devices set name = nm, type_id = tid, blocked = bl, updated_by = auth.uid(), updated_at = now() where id = did returning * into n;
  perform bp_log('device.update', 'settings', 'device', did::text, coalesce(nm, bp_device_type(tid)->>'name_ar'), jsonb_build_object('before', b, 'after', af));
  return bp_device_json(n);
end $$;

-- {types:[{id, name_ar, name_en?, attendance, color?, icon?}]}: the whole list; the built-in two stay; a type still
-- used by a device cannot go (TYPE_IN_USE)
create or replace function bp_devices_save_types(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('settings', 'edit'); x jsonb; out jsonb := '[]'; ids text[] := '{}'; before jsonb := bp_device_types(); v text;
  defs jsonb := (bp_settings_defaults() ->> 'device_types')::jsonb -> 'types';
begin
  if jsonb_typeof(a->'types') <> 'array' then perform bp_raise('INVALID_INPUT'); end if;
  for x in select e from jsonb_array_elements(a->'types') e loop
    if jsonb_typeof(x) <> 'object' or coalesce(x->>'id', '') !~ '^[a-z0-9_-]{1,24}$' or (x->>'id') = any(ids)
       or nullif(btrim(coalesce(x->>'name_ar', '')), '') is null or length(x->>'name_ar') > 40 or length(coalesce(x->>'name_en', '')) > 40
       or (nullif(x->>'color', '') is not null and (x->>'color') !~ '^#[0-9a-fA-F]{6}$')
       or (nullif(x->>'icon', '') is not null and (x->>'icon') not in ('pc','phone','tablet','laptop','store','tool')) then
      perform bp_raise('INVALID_INPUT');
    end if;
    ids := ids || (x->>'id');
    out := out || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', x->>'id', 'name_ar', btrim(x->>'name_ar'),
      'name_en', nullif(btrim(coalesce(x->>'name_en', '')), ''), 'attendance', coalesce((x->>'attendance')::boolean, false),
      'color', nullif(x->>'color', ''), 'icon', nullif(x->>'icon', ''))));
  end loop;
  for x in select e from jsonb_array_elements(defs) e loop
    if not ((x->>'id') = any(ids)) then out := jsonb_build_array(x) || out; ids := ids || (x->>'id'); end if;
  end loop;
  if jsonb_array_length(out) > 12 then perform bp_raise('INVALID_INPUT'); end if;
  if exists (select 1 from devices d where d.deleted_at is null and not (d.type_id = any(ids))) then perform bp_raise('TYPE_IN_USE'); end if;
  v := jsonb_build_object('types', out)::text;
  perform set_config('bp.nolog', '1', true);
  insert into settings(key, value, updated_at) values ('device_types', v, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform set_config('bp.nolog', '', true);
  perform bp_log('device.types', 'settings', 'settings', null, 'device_types',
    jsonb_build_object('before', (select jsonb_agg(concat_ws(':', y->>'id', y->>'name_ar', case when (y->>'attendance')::boolean then '1' else '0' end)) from jsonb_array_elements(before) y),
                       'after', (select jsonb_agg(concat_ws(':', y->>'id', y->>'name_ar', case when (y->>'attendance')::boolean then '1' else '0' end)) from jsonb_array_elements(out) y)));
  return bp_device_types();
end $$;

-- ============================================================================ attendance: helpers
-- the attendance settings with the 1.5 defaults filled in
create or replace function bp_att_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select bp_json_setting('attendance_settings')
$$;
-- may review / edit punches: the owner; edit_roles may add the supervisor preset
create or replace function bp_att_may_edit(cfg jsonb) returns boolean language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); p text;
begin
  if r = 'owner' then return true; end if;
  if r <> 'staff' then return false; end if;
  select preset into p from staff_access where id = auth.uid() and active = 1 and deleted_at is null;
  return p is not null and jsonb_typeof(cfg->'edit_roles') = 'array' and (cfg->'edit_roles') ? p;
end $$;
-- the shift that lists the person, else the one whose window (start - 60 .. end) holds the time, else the nearest start
create or replace function bp_att_pick_shift(cfg jsonb, uid uuid, now_l text) returns text language plpgsql immutable as $$
declare sh text; mins int := bp_hhmm_min(substr(now_l, 12, 5));
  shifts jsonb := case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end;
begin
  sh := (select x->>'id' from jsonb_array_elements(shifts) x where jsonb_typeof(x->'staff') = 'array' and (x->'staff') ? uid::text limit 1);
  if sh is not null then return sh; end if;
  return (select x->>'id' from jsonb_array_elements(shifts) x
           where bp_hhmm_min(x->>'start') is not null
           order by case when (((mins - (bp_hhmm_min(x->>'start') - 60)) % 1440) + 1440) % 1440
                              < coalesce(nullif((((coalesce(bp_hhmm_min(x->>'end'), bp_hhmm_min(x->>'start') + 480) - (bp_hhmm_min(x->>'start') - 60)) % 1440) + 1440) % 1440, 0), 1440)
                         then 0 else 1 end,
                    least(abs(bp_hhmm_min(x->>'start') - mins), 1440 - abs(bp_hhmm_min(x->>'start') - mins)) limit 1);
end $$;
-- the shift's start / end on a work date as local text (an end before the start is the next day)
create or replace function bp_att_window(cfg jsonb, sid text, wd text) returns text[] language plpgsql immutable as $$
declare s jsonb; st int; en int;
begin
  s := (select x from jsonb_array_elements(case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end) x where x->>'id' = sid limit 1);
  if s is null or bp_hhmm_min(s->>'start') is null then return null; end if;
  st := bp_hhmm_min(s->>'start'); en := coalesce(bp_hhmm_min(s->>'end'), st + 480);
  if en <= st then en := en + 1440; end if;
  return array[to_char(wd::date + st * interval '1 minute', 'YYYY-MM-DD HH24:MI:SS'), to_char(wd::date + en * interval '1 minute', 'YYYY-MM-DD HH24:MI:SS')];
end $$;
create or replace function bp_att_late(cfg jsonb, sid text, wd text, at text) returns int language plpgsql immutable as $$
declare w text[] := bp_att_window(cfg, sid, wd); diff int;
begin
  if w is null then return 0; end if;
  diff := floor(extract(epoch from (at::timestamp - w[1]::timestamp)) / 60);
  return case when diff > coalesce((cfg->>'grace_min')::int, 0) then diff else 0 end;
end $$;
create or replace function bp_att_work_date(cfg jsonb, at text) returns text language sql immutable as $$
  select to_char(at::timestamp - coalesce(bp_hhmm_min(cfg->>'day_cutoff'), 0) * interval '1 minute', 'YYYY-MM-DD')
$$;

-- ============================================================================ attendance: phone check-in (as 0010, + method, device, geofence)
create or replace function bp_attendance_clock(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','staff']); cfg jsonb := bp_att_cfg(); k text := a->>'kind';
  uid uuid := coalesce(bp_uuid_or_null(a->>'user_id'), auth.uid()); who staff_access; loc jsonb := a->'location';
  lat double precision; lng double precision; acc int; dist int; now_l text := bp_now_local(); wd text; last attendance; sh text;
  rw attendance; slat double precision; slng double precision; keep boolean := coalesce((cfg->>'save_location')::boolean, true);
  dev devices := bp_web_device(a); m text := 'manual'; radius int := coalesce((cfg->>'geofence_radius_m')::int, 150);
begin
  if k is null or k not in ('in','out') then perform bp_raise('INVALID_INPUT'); end if;
  if not coalesce((cfg->>'allow_web')::boolean, true) then perform bp_raise('ATTENDANCE_WEB_OFF'); end if;
  if dev.blocked and r <> 'owner' then perform bp_raise('DEVICE_BLOCKED'); end if;
  if jsonb_typeof(loc) = 'object' then
    begin
      lat := (loc->>'lat')::double precision; lng := (loc->>'lng')::double precision; acc := round((loc->>'accuracy')::numeric);
    exception when others then perform bp_raise('INVALID_INPUT'); end;
    if lat not between -90 and 90 or lng not between -180 and 180 then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  begin slat := (cfg->>'shop_lat')::double precision; slng := (cfg->>'shop_lng')::double precision; exception when others then slat := null; end;
  -- phone check-in limited to the shop's location (web_limit 'location', once the shop location is saved)
  if coalesce(cfg->>'web_limit', 'location') = 'location' and slat is not null and slng is not null and (lat is null or lng is null) then
    perform bp_raise('LOCATION_REQUIRED');
  end if;
  if coalesce((cfg->>'require_location')::boolean, false) and (lat is null or lng is null) then perform bp_raise('LOCATION_REQUIRED'); end if;
  if lat is not null and lng is not null and slat is not null and slng is not null then
    dist := round(2 * 6371000 * asin(sqrt(power(sin(radians(lat - slat) / 2), 2)
                                    + cos(radians(slat)) * cos(radians(lat)) * power(sin(radians(lng - slng) / 2), 2))));
    if coalesce(cfg->>'web_limit', 'location') = 'location' and dist > radius then perform bp_raise('OUT_OF_RANGE'); end if;
  end if;
  if uid <> auth.uid() then
    -- another person at this device: only with that person's own PIN
    if coalesce((cfg->>'punch_station')::boolean, true) = false then perform bp_raise('STATION_OFF'); end if;
    if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
    select * into who from staff_access where id = uid and active = 1 and role in ('owner','staff') and deleted_at is null;
    if who.id is null then perform bp_raise('NOT_FOUND'); end if;
    if who.pin_hash is null then perform bp_raise('PIN_NOT_SET'); end if;
    if coalesce(a->>'pin', '') !~ '^\\d{4,6}$' or extensions.crypt(a->>'pin', who.pin_hash) <> who.pin_hash then
      return bp_pin_failed('attendance', jsonb_build_object('user_id', uid));
    end if;
    m := 'station';
  else
    select * into who from staff_access where id = uid;
  end if;
  wd := bp_att_work_date(cfg, now_l);
  select * into last from attendance where user_id = uid and work_date = wd and deleted_at is null order by local_at desc, created_at desc limit 1;
  if k = 'in' and last.kind = 'in' then perform bp_raise('ALREADY_IN'); end if;
  if k = 'out' and (last.id is null or last.kind = 'out') then perform bp_raise('NOT_IN'); end if;
  if k = 'out' then sh := last.shift_id; end if;
  if sh is null then sh := bp_att_pick_shift(cfg, uid, now_l); end if;
  insert into attendance(id, user_id, user_name, kind, local_at, work_date, shift_id, device_code, device_label, source, lat, lng, accuracy_m, distance_m,
                         created_by, method, device_id, device_type)
  values (gen_random_uuid(), uid, coalesce(who.display_name, '?'), k, now_l, wd, sh, 'W', bp_device_label(), 'web',
          case when keep then lat end, case when keep then lng end, acc, dist, auth.uid(), m, dev.id, coalesce(dev.type_id, 'personal'))
  returning * into rw;
  perform bp_log('attendance.' || k, 'attendance', 'attendance', rw.id::text, rw.user_name,
                 jsonb_strip_nulls(jsonb_build_object('work_date', wd, 'shift_id', sh, 'distance_m', dist, 'method', m, 'user_id', case when uid <> auth.uid() then uid end)));
  return to_jsonb(rw) - 'sync_xid';
end $$;

-- ============================================================================ attendance: clock-in on sign-in
-- {kind: 'signin' | 'switch', device_id}: the first sign-in while the person is not on the clock clocks them in,
-- when auto_in_on_signin is on, the device's type counts (signin_pc_only: only store devices) and, for the owner,
-- include_owner is on. -> {clock: {id, local_at, method, late_min, on_time, shift, undo_until} | null, reason}
create or replace function bp_attendance_signin(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); cfg jsonb := bp_att_cfg(); kind text := coalesce(nullif(a->>'kind', ''), 'signin');
  dev devices := bp_web_device(a); now_l text := bp_now_local(); wd text; last attendance; sh text; rw attendance; who staff_access;
  late int; w text[]; s jsonb;
begin
  if kind not in ('signin', 'switch') then perform bp_raise('INVALID_INPUT'); end if;
  if not coalesce((cfg->>'auto_in_on_signin')::boolean, true) then return jsonb_build_object('clock', null, 'reason', 'off'); end if;
  if r = 'owner' and not coalesce((cfg->>'include_owner')::boolean, false) then return jsonb_build_object('clock', null, 'reason', 'owner'); end if;
  if dev.blocked and r <> 'owner' then perform bp_raise('DEVICE_BLOCKED'); end if;
  if not bp_device_counts(coalesce(dev.type_id, 'personal'), cfg) then return jsonb_build_object('clock', null, 'reason', 'device'); end if;
  wd := bp_att_work_date(cfg, now_l);
  select * into last from attendance where user_id = auth.uid() and work_date = wd and deleted_at is null order by local_at desc, created_at desc limit 1;
  if last.kind = 'in' then return jsonb_build_object('clock', null, 'reason', 'already_in'); end if;
  select * into who from staff_access where id = auth.uid();
  sh := bp_att_pick_shift(cfg, auth.uid(), now_l);
  insert into attendance(id, user_id, user_name, kind, local_at, work_date, shift_id, device_code, device_label, source, created_by, method, device_id, device_type)
  values (gen_random_uuid(), auth.uid(), coalesce(who.display_name, '?'), 'in', now_l, wd, sh, 'W', bp_device_label(), 'web', auth.uid(), kind, dev.id, coalesce(dev.type_id, 'personal'))
  returning * into rw;
  late := case when last.id is null then bp_att_late(cfg, sh, wd, now_l) else 0 end;
  perform bp_log('attendance.in', 'attendance', 'attendance', rw.id::text, rw.user_name, jsonb_build_object('work_date', wd, 'method', kind, 'late_min', late));
  w := bp_att_window(cfg, sh, wd);
  s := (select x from jsonb_array_elements(case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end) x where x->>'id' = sh limit 1);
  return jsonb_build_object('clock', jsonb_build_object('id', rw.id, 'user_id', rw.user_id, 'local_at', rw.local_at, 'method', kind, 'late_min', late, 'on_time', late = 0,
    'undo_until', to_char((rw.created_at + interval '2 minutes') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'shift', case when s is null then null else jsonb_build_object('id', s->>'id', 'name_ar', s->>'name_ar', 'name_en', s->>'name_en', 'start', s->>'start', 'end', s->>'end') end));
end $$;

-- {id}: take back a clock-in made by a sign-in, within 2 minutes (the person, or the owner); log attendance.undo
create or replace function bp_attendance_undo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); aid uuid := bp_id_arg(a); x attendance;
begin
  select * into x from attendance where id = aid for update;
  if x.id is null or x.deleted_at is not null then perform bp_raise('NOT_FOUND'); end if;
  if x.user_id <> auth.uid() and r <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
  if x.method not in ('signin', 'switch') or x.kind <> 'in' then perform bp_raise('UNDO_NOT_ALLOWED'); end if;
  if now() - x.created_at > interval '2 minutes' then perform bp_raise('UNDO_EXPIRED'); end if;
  update attendance set deleted_at = now(), updated_at = now() where id = aid returning * into x;
  perform bp_log('attendance.undo', 'attendance', 'attendance', aid::text, x.user_name,
                 jsonb_build_object('user_id', x.user_id, 'work_date', x.work_date, 'local_at', x.local_at, 'method', x.method));
  return to_jsonb(x) - 'sync_xid';
end $$;

-- the person's last sale or logged action between two local times
create or replace function bp_att_last_activity(uid uuid, f text, t text) returns text language sql stable security definer set search_path = public as $$
  select max(x) from (
    select max(left(sold_at, 19)) x from sales where created_by = uid and sold_at >= f and sold_at <= t
    union all
    select max(left(local_at, 19)) from activity_log where actor_id = uid and local_at >= f and local_at <= t and action not like 'attendance.%') z
$$;

-- Close forgotten shifts (as electron/attendance.js autoClose): an open clock-in whose shift ended more than
-- auto_out_after_min ago gets a clock-out at the shift end (or the last activity, never after the shift end),
-- method auto_close, needs_review. Called by the web app at start and every 5 minutes. -> {closed}
create or replace function bp_attendance_auto_close(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff','device']); cfg jsonb := bp_att_cfg(); now_l text := bp_now_local();
  aft int := greatest(coalesce((cfg->>'auto_out_after_min')::int, 30), 0); x attendance; sh text; w text[]; en text; last text; at text; n int := 0;
  oid uuid;
begin
  perform set_config('bp.nolog', '1', true);
  for x in
    select i.* from attendance i where i.deleted_at is null and i.kind = 'in' and i.work_date >= bp_add_days(left(now_l, 10), -3)
       and not exists (select 1 from attendance o where o.user_id = i.user_id and o.work_date = i.work_date and o.deleted_at is null
                        and (o.local_at > i.local_at or (o.local_at = i.local_at and o.created_at > i.created_at)))
  loop
    sh := coalesce(x.shift_id, bp_att_pick_shift(cfg, x.user_id, x.local_at));
    w := bp_att_window(cfg, sh, x.work_date);
    en := coalesce(w[2], to_char(x.local_at::timestamp + interval '8 hours', 'YYYY-MM-DD HH24:MI:SS'));
    if now_l::timestamp < en::timestamp + aft * interval '1 minute' then continue; end if;
    oid := bp_uuid5(x.id::text || ':auto_close');
    if exists (select 1 from attendance z where z.id = oid) then continue; end if;
    last := bp_att_last_activity(x.user_id, x.local_at, to_char(en::timestamp + aft * interval '1 minute', 'YYYY-MM-DD HH24:MI:SS'));
    at := en;
    if coalesce(cfg->>'auto_out_time', 'shift_end') = 'last_activity' and last is not null then at := least(last, en); end if;
    if at < x.local_at then at := x.local_at; end if;
    insert into attendance(id, user_id, user_name, kind, local_at, work_date, shift_id, device_code, device_label, source, method, needs_review, last_activity_at)
    values (oid, x.user_id, x.user_name, 'out', at, x.work_date, sh, 'W', 'تلقائي', 'web', 'auto_close', true, last)
    on conflict (id) do nothing;
    if found then
      n := n + 1;
      insert into activity_log(id, at, local_at, actor_id, actor_name, actor_role, device_code, device_label, source, action, category,
                               entity_type, entity_id, entity_label, severity, details)
      values (gen_random_uuid(), clock_timestamp(), now_l, null, 'النظام', null, 'W', 'تلقائي', 'web', 'attendance.auto_close', 'attendance',
              'attendance', oid::text, x.user_name, 'info', jsonb_build_object('user_id', x.user_id, 'work_date', x.work_date, 'at', at, 'last_activity_at', last));
    end if;
  end loop;
  perform set_config('bp.nolog', '', true);
  return jsonb_build_object('closed', n);
end $$;

-- {id, choice: 'shift_end' | 'last_activity' | 'edit', local_at?, reason?}: the owner (or edit_roles) approves an
-- automatic clock-out at the shift end / the last activity, or edits any punch's time (owner_edit; a reason when
-- edit_reason_required). Hours of an automatic clock-out count only once reviewed.
create or replace function bp_attendance_review(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cfg jsonb := bp_att_cfg(); aid uuid := bp_id_arg(a); x attendance; ch text := a->>'choice'; reason text := nullif(btrim(coalesce(a->>'reason', '')), '');
  at text; m text; w text[]; v text; prev text;
begin
  perform bp_require(array['owner','staff']);
  if not bp_att_may_edit(cfg) then perform bp_raise('FORBIDDEN'); end if;
  select * into x from attendance where id = aid and deleted_at is null for update;
  if x.id is null then perform bp_raise('NOT_FOUND'); end if;
  if ch is null or ch not in ('shift_end', 'last_activity', 'edit') then perform bp_raise('INVALID_INPUT'); end if;
  if length(reason) > 200 then perform bp_raise('INVALID_INPUT'); end if;
  at := x.local_at; m := x.method;
  if ch = 'shift_end' then
    if x.method <> 'auto_close' then perform bp_raise('INVALID_INPUT'); end if;
    w := bp_att_window(cfg, x.shift_id, x.work_date);
    if w is not null then at := w[2]; end if;
  elsif ch = 'last_activity' then
    if x.method <> 'auto_close' or x.last_activity_at is null then perform bp_raise('INVALID_INPUT'); end if;
    at := x.last_activity_at;
  else
    v := replace(btrim(coalesce(a->>'local_at', '')), 'T', ' ');
    if v !~ '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}(:\\d{2})?$' then perform bp_raise('INVALID_INPUT'); end if;
    at := case when length(v) = 16 then v || ':00' else v end;
    if coalesce((cfg->>'edit_reason_required')::boolean, true) and reason is null then perform bp_raise('REASON_REQUIRED'); end if;
    if bp_att_work_date(cfg, at) <> x.work_date then perform bp_raise('INVALID_INPUT'); end if;
    m := 'owner_edit';
  end if;
  if x.kind = 'out' then
    select local_at into prev from attendance where user_id = x.user_id and work_date = x.work_date and kind = 'in' and deleted_at is null and local_at <= x.local_at
     order by local_at desc limit 1;
    if prev is not null and at < prev then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  update attendance set local_at = at, method = m, needs_review = false, reviewed_by = auth.uid(), reviewed_at = now(), edit_reason = reason, updated_at = now()
   where id = aid returning * into x;
  perform bp_log(case when ch = 'edit' then 'attendance.edit' else 'attendance.review' end, 'attendance', 'attendance', aid::text, x.user_name,
                 jsonb_build_object('user_id', x.user_id, 'work_date', x.work_date, 'choice', ch, 'after', at, 'reason', reason));
  return to_jsonb(x) - 'sync_xid';
end $$;

-- owner and edit_roles: everyone; others their own rows (everyone's when staff_own_only is off)
create or replace function bp_attendance_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', '');
  target uuid := bp_uuid_or_null(a->>'user_id'); cfg jsonb := bp_att_cfg();
begin
  if r <> 'owner' and not bp_att_may_edit(cfg) and coalesce((cfg->>'staff_own_only')::boolean, true) then
    if target is not null and target <> auth.uid() then perform bp_raise('FORBIDDEN'); end if;
    target := auth.uid();
  end if;
  return coalesce((select jsonb_agg(to_jsonb(x) - 'sync_xid' order by x.local_at, x.created_at) from attendance x
                    where x.deleted_at is null and (f = '' or x.work_date >= f) and (t = '' or x.work_date <= t)
                      and (target is null or x.user_id = target)), '[]');
end $$;

-- ============================================================================ insights: staff (Insights > Staff)
-- {to?, days?} -> {from, to, days, people:[{id, name, role, preset}], punches:[{id, user_id, kind, local_at, work_date, shift_id,
--  method, needs_review}], sales:[{user_id, d, hour, total, count}]}; reports.view (the owner always). Same object as
-- electron/insights.js staffFacts; every figure is computed by the screen (src/lib/staffInsights.js).
create or replace function bp_insights_staff(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); t text; n int; f text; t1 text; v_people jsonb; v_p jsonb; v_s jsonb;
begin
  a := coalesce(a, '{}');
  t := coalesce(nullif(a->>'to', ''), bp_today());
  if t !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  n := case when coalesce(a->>'days', '') ~ '^\\d{1,4}$' then (a->>'days')::int else 30 end;
  n := least(greatest(n, 1), 366);
  f := bp_add_days(t, 1 - n); t1 := bp_add_days(t, 1);
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.display_name, 'role', s.role, 'preset', case when s.role = 'owner' then 'owner' else s.preset end)
                            order by case when s.role = 'owner' then 0 else 1 end, s.display_name collate "C", s.id::text collate "C"), '[]')
    into v_people from staff_access s where s.deleted_at is null and s.active = 1 and s.role in ('owner','staff');
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'user_id', x.user_id, 'kind', x.kind, 'local_at', x.local_at, 'work_date', x.work_date,
                            'shift_id', x.shift_id, 'method', x.method, 'needs_review', coalesce(x.needs_review, false))
                            order by x.local_at collate "C", x.id::text collate "C"), '[]')
    into v_p from attendance x where x.deleted_at is null and x.work_date >= f and x.work_date <= t;
  select coalesce(jsonb_agg(jsonb_build_object('user_id', z.u, 'd', z.d, 'hour', z.h, 'total', z.tot, 'count', z.cnt)
                            order by z.u::text collate "C", z.d collate "C", z.h), '[]')
    into v_s from (select created_by u, left(sold_at, 10) d, substr(sold_at, 12, 2)::int h, sum(total) tot, count(*) cnt
                     from sales where status = 'paid' and deleted_at is null and created_by is not null and sold_at >= f and sold_at < t1
                    group by 1, 2, 3) z;
  return jsonb_build_object('from', f, 'to', t, 'days', n, 'people', v_people, 'punches', v_p, 'sales', v_s);
end $$;

-- ============================================================================ settings: + device_types
create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text; old text; ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}';
  allowed constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width',
                                   'invoice_template','invoice_logo','report_templates','attendance_settings','card_settings','sales_rules'];
begin
  perform bp_require(array['owner','staff']);
  if jsonb_typeof(a) <> 'object' or not exists (select 1 from jsonb_object_keys(a) x where x = any(allowed)) then
    return bp_settings_get(); -- e.g. only the (per-device) language
  end if;
  perform bp_need('settings', 'edit');
  perform set_config('bp.nolog', '1', true);
  for k, v in select * from jsonb_each_text(a) loop
    if not k = any(allowed) then continue; end if;
    v := bp_setting_check(k, v);
    select value into old from settings where key = k;
    if found and old is not distinct from v then continue; end if;
    insert into settings(key, value, updated_at) values (k, v, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
    ch := ch || k;
    b := b || jsonb_build_object(k, case when k = 'invoice_logo' and coalesce(old, '') <> '' then '[logo]' else old end);
    af := af || jsonb_build_object(k, case when k = 'invoice_logo' and coalesce(v, '') <> '' then '[logo]' else v end);
  end loop;
  perform set_config('bp.nolog', '', true);
  if array_length(ch, 1) > 0 then
    perform bp_log('settings.update', 'settings', 'settings', null, array_to_string(ch, ', '), jsonb_build_object('before', b, 'after', af));
  end if;
  return bp_settings_get();
end $$;

-- ============================================================================ me: sync_rules 12
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 12,
           'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
           'preset', coalesce(sa.preset, case when p.role = 'owner' then 'owner' else 'custom' end),
           'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
           'photo', (select ph.photo from user_photos ph where ph.id = p.user_id and ph.deleted_at is null))
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p left join staff_access sa on sa.id = p.user_id where p.user_id = auth.uid() and p.active
$$;

-- ============================================================================ sync: + devices (appended last), attendance / activity_log columns
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'staff_access'       then array['id','display_name','username','email','role','active','preset','perms','pin_hash','pin_set_at','phone','created_at','updated_at','deleted_at']
    when 'user_prefs'         then array['id','prefs','created_at','updated_at','deleted_at']
    when 'adjustments'        then array['id','doc_type','device_code','doc_no','sale_id','sale_label','purpose','edit_id','reason_code','reason_text','customer_name',
                                         'total','vat','vat_rate','cost_total','method','paid','card_provider','card_type','card_last4','card_approval','card_rrn',
                                         'card_terminal','card_entry','approval_id','approved_by','approved_by_name','issued_at','created_by','created_by_name',
                                         'created_at','updated_at','deleted_at']
    when 'adjustment_items'   then array['id','adjustment_id','ref_item_id','product_id','name','qty','price','cost','line_total','restock','reason_code','created_at','updated_at','deleted_at']
    when 'sale_edits'         then array['id','sale_id','version','reason_code','reason_text','before','after','cn_id','dn_id','net','device_code','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'attendance'         then array['id','user_id','user_name','kind','local_at','work_date','shift_id','device_code','device_label','source','lat','lng','accuracy_m','distance_m','created_by','created_at','updated_at','deleted_at',
                                         'method','needs_review','reviewed_by','reviewed_at','last_activity_at','edit_reason','device_id','device_type']
    when 'approvals'          then array['id','kind','status','requested_by','requested_by_name','device_code','amount','limit_value','details','decided_by','decided_by_name','decided_at','method','used_ref','expires_at','created_at','updated_at','deleted_at']
    when 'activity_log'       then array['id','at','local_at','actor_id','actor_name','actor_role','device_code','device_label','source','action','category','entity_type','entity_id','entity_label','severity','ref_id','details','created_at',
                                         'device_id','device_type']
    when 'user_photos'        then array['id','photo','updated_by','created_at','updated_at','deleted_at']
    when 'devices'            then array['id','kind','code','name','type_id','blocked','last_seen_at','last_user_id','last_user_name','user_agent','updated_by','created_at','updated_at','deleted_at']
  end $$;

-- bp_sync_push: as in 0011, plus
--  * attendance: a new punch as before (this PC's own, source pc); a punch the cloud already has takes only the
--    1.5 changes (undo, review, edit: local_at, method, needs_review, reviewed_by, reviewed_at, last_activity_at,
--    edit_reason, deleted_at) when newer (updated_at), whichever device made it (the owner reviews web punches on the PC)
--  * devices: last writer wins (name, type, blocked; the PC's own row with its last user)
create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text; c text;
  applied int := 0; rejected jsonb := '[]';
  rank constant text[] := bp_sync_tables();
  rid uuid; att_old attendance; att_new boolean;
begin
  perform bp_require(array['owner','device']);
  perform set_config('bp.sync', '1', true);
  select * into me from profiles where user_id = auth.uid();

  for ch in
    select e from jsonb_array_elements(coalesce(a->'changes','[]')) e
    order by array_position(rank, e->>'table'), (e->'row'->>'created_at') nulls first
  loop
    t := ch->>'table';
    r := ch->'row';
    begin
      if t is null or not (t = any(rank)) then perform bp_raise('BAD_TABLE'); end if;
      if t = 'staff_access' then perform bp_raise('READ_ONLY_TABLE'); end if;
      if r is null or jsonb_typeof(r) <> 'object' then perform bp_raise('BAD_ROW'); end if;
      cols := bp_sync_cols(t);
      key := case when t = 'settings' then 'key' else 'id' end;

      if t <> 'activity_log' then
        r := r || jsonb_build_object('updated_at', to_jsonb(least(coalesce((r->>'updated_at')::timestamptz, now()), now())));
      end if;
      if r ? 'created_at' and (r->>'created_at') is not null then
        r := r || jsonb_build_object('created_at', to_jsonb(least((r->>'created_at')::timestamptz, now())));
      end if;
      if t = 'activity_log' then
        r := r || jsonb_build_object('at', to_jsonb(least(coalesce((r->>'at')::timestamptz, now()), now())));
      end if;
      foreach c in array case t when 'user_prefs' then array['prefs'] when 'sale_edits' then array['before','after']
                                 when 'approvals' then array['details'] when 'activity_log' then array['details'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        if (r->c) is null or jsonb_typeof(r->c) = 'null' then r := r || jsonb_build_object(c, '{}'::jsonb); end if;
      end loop;
      -- booleans the PC keeps as 0 / 1
      foreach c in array case t when 'attendance' then array['needs_review'] when 'devices' then array['blocked'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'number' then r := r || jsonb_build_object(c, (r->>c)::numeric <> 0); end if;
      end loop;
      if t in ('sales','expenses','purchases','notes') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t = 'sales' and coalesce(r->>'credit_applied', '') = '' then r := r || '{"credit_applied":0}'; end if;
      if t = 'sales' and coalesce(r->>'card_part', '') = '' then r := r || '{"card_part":0}'; end if;
      if t = 'attendance' and coalesce(r->>'method', '') = '' then r := r || '{"method":"manual"}'; end if;
      if t in ('sales','purchases') then
        r := (r - 'customer_phone') || jsonb_build_object('device_code', coalesce(nullif(r->>'device_code',''), me.device_code, 'A'));
        if (r->>'device_code') in ('W','PW') then
          rid := (r->>'id')::uuid;
          if t = 'sales' then
            if coalesce(r->>'status','') <> 'void'
               or not exists (select 1 from sales s where s.id = rid and s.device_code = r->>'device_code') then
              perform bp_raise('RESERVED_SERIES');
            end if;
          elsif not exists (select 1 from purchases p where p.id = rid and p.device_code = r->>'device_code') then
            perform bp_raise('RESERVED_SERIES');
          end if;
        end if;
      end if;
      if t = 'adjustments' and (r->>'device_code') = 'W'
         and not exists (select 1 from adjustments x where x.id = (r->>'id')::uuid) then
        perform bp_raise('RESERVED_SERIES');
      end if;

      -- a punch the cloud already has: only its 1.5 changes, when newer. A punch an older cloud took without the
      -- 1.5 columns (sent again by the PC on the upgrade, same updated_at) gets its method and device filled in.
      att_old := null;
      if t = 'attendance' then select * into att_old from attendance x where x.id = bp_uuid_or_null(r->>'id'); end if;
      if t = 'attendance' and att_old.id is not null then
        att_new := (r->>'updated_at')::timestamptz > att_old.updated_at;
        update attendance x set
            local_at = case when att_new then coalesce(nullif(r->>'local_at', ''), x.local_at) else x.local_at end,
            method = case when att_new or x.method = 'manual' then coalesce(nullif(r->>'method', ''), x.method) else x.method end,
            needs_review = case when att_new or x.device_type is null then coalesce((r->>'needs_review')::boolean, x.needs_review) else x.needs_review end,
            reviewed_by = case when att_new and r ? 'reviewed_by' then bp_uuid_or_null(r->>'reviewed_by') else x.reviewed_by end,
            reviewed_at = case when att_new and r ? 'reviewed_at' then (r->>'reviewed_at')::timestamptz else x.reviewed_at end,
            last_activity_at = case when (att_new or x.last_activity_at is null) and r ? 'last_activity_at' then r->>'last_activity_at' else x.last_activity_at end,
            edit_reason = case when att_new and r ? 'edit_reason' then r->>'edit_reason' else x.edit_reason end,
            deleted_at = case when att_new and r ? 'deleted_at' then (r->>'deleted_at')::timestamptz else x.deleted_at end,
            device_id = coalesce(x.device_id, bp_uuid_or_null(r->>'device_id')),
            device_type = coalesce(x.device_type, nullif(r->>'device_type', '')),
            updated_at = greatest(x.updated_at, (r->>'updated_at')::timestamptz)
         where x.id = att_old.id
           and (att_new or (x.device_type is null and coalesce(r->>'device_type', '') <> ''));
        applied := applied + 1;
        continue;
      end if;

      if t in ('activity_log','attendance')
         or (t = 'approvals' and not exists (select 1 from approvals x where x.id = (r->>'id')::uuid)) then
        if coalesce(r->>'source', 'pc') <> 'pc'
           or coalesce(r->>'device_code', '') in ('', 'W', 'PW')
           or (me.device_code is not null and (r->>'device_code') <> me.device_code) then
          perform bp_raise('RESERVED_SERIES');
        end if;
        if t <> 'approvals' then r := r || '{"source":"pc"}'; end if;
        r := r || jsonb_build_object('device_label', nullif(left(coalesce(r->>'device_label', ''), 60), ''));
      end if;
      if t = 'activity_log' and nullif(r->>'actor_id', '') is not null
         and not exists (select 1 from staff_access x where x.id = bp_uuid_or_null(r->>'actor_id')) then
        perform bp_raise('BAD_ACTOR');
      end if;
      if t = 'user_photos' then
        if not exists (select 1 from staff_access x where x.id = bp_uuid_or_null(r->>'id') and x.role in ('owner','staff')) then
          perform bp_raise('BAD_ACTOR');
        end if;
        r := r || jsonb_build_object('photo', bp_photo_check(r->>'photo'));
      end if;
      if t = 'devices' then
        r := r || jsonb_build_object('kind', case when r->>'kind' in ('pc','web') then r->>'kind' else 'pc' end,
                                     'type_id', coalesce(nullif(r->>'type_id', ''), 'personal'), 'blocked', coalesce((r->>'blocked')::boolean, false));
      end if;
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', x), ',') from unnest(cols) x);

      if t in ('sale_items','stock_moves','purchase_items','adjustments','adjustment_items','sale_edits','attendance','activity_log') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        execute format('insert into sales (%s) select %s from jsonb_populate_record(null::sales, $1) on conflict (id) do update
                          set status = case when sales.status = ''paid'' and excluded.status = ''void'' then ''void'' else sales.status end,
                              card_provider = coalesce(sales.card_provider, excluded.card_provider),
                              card_type = coalesce(sales.card_type, excluded.card_type),
                              card_last4 = coalesce(sales.card_last4, excluded.card_last4),
                              card_approval = coalesce(sales.card_approval, excluded.card_approval),
                              card_rrn = coalesce(sales.card_rrn, excluded.card_rrn),
                              card_terminal = coalesce(sales.card_terminal, excluded.card_terminal),
                              card_entry = coalesce(sales.card_entry, excluded.card_entry),
                              credit_applied = case when sales.credit_applied = 0 then excluded.credit_applied else sales.credit_applied end,
                              credit_ref = coalesce(sales.credit_ref, excluded.credit_ref),
                              cash_received = coalesce(sales.cash_received, excluded.cash_received),
                              cash_change = coalesce(sales.cash_change, excluded.cash_change),
                              card_part = case when sales.card_part = 0 then excluded.card_part else sales.card_part end,
                              updated_at = greatest(sales.updated_at, excluded.updated_at)
                          where (sales.status = ''paid'' and excluded.status = ''void'')
                             or (sales.credit_applied = 0 and excluded.credit_applied > 0)
                             or (sales.card_entry is null and excluded.card_entry is not null)
                             or (sales.cash_received is null and excluded.cash_received is not null)
                             or (sales.card_part = 0 and excluded.card_part > 0)', collist, collist) using r;
      elsif t = 'purchases' then
        execute format('insert into purchases (%s) select %s from jsonb_populate_record(null::purchases, $1) on conflict (id) do update
                          set status = case when excluded.status = ''void'' then ''void'' else purchases.status end,
                              photos = (select coalesce(jsonb_agg(distinct x), ''[]'') from jsonb_array_elements(purchases.photos || excluded.photos) x),
                              updated_at = greatest(purchases.updated_at, excluded.updated_at)
                          where (excluded.status = ''void'' and purchases.status <> ''void'')
                             or not (purchases.photos @> excluded.photos)', collist, collist) using r;
      elsif t = 'approvals' then
        execute format('insert into approvals (%s) select %s from jsonb_populate_record(null::approvals, $1) on conflict (id) do update
                          set status = excluded.status, decided_by = excluded.decided_by, decided_by_name = excluded.decided_by_name,
                              decided_at = excluded.decided_at, method = excluded.method, used_ref = excluded.used_ref,
                              updated_at = greatest(approvals.updated_at, excluded.updated_at)
                          where bp_approval_rank(excluded.status) > bp_approval_rank(approvals.status)', collist, collist) using r;
      else
        setlist := (select string_agg(format('%I = excluded.%I', x, x), ',') from unnest(cols) x where x not in ('id','key','created_at','created_by','created_by_name'));
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (%I) do update set %s
                          where excluded.updated_at > %I.updated_at',
                       t, collist, collist, t, key, setlist, t) using r;
      end if;
      applied := applied + 1;
    exception when others then
      rejected := rejected || jsonb_build_object('table', t, 'id', coalesce(r->>'id', r->>'key'), 'error', sqlerrm);
    end;
  end loop;

  insert into audit_log(user_id, action, detail)
    values (auth.uid(), 'sync_push', jsonb_build_object('applied', applied, 'rejected', jsonb_array_length(rejected)));
  return jsonb_build_object('applied', applied, 'rejected', rejected, 'server_time', now());
end $$;

-- ============================================================================ grants
-- new client channels for signed-in users; helpers are not callable by clients. Functions replaced here keep
-- the grants 0010 / 0011 gave them (create or replace keeps privileges); they are stated again for clarity.
-- Re-grant note: 0010's grant loop revokes every bp_* function it does not list. If 0010 is run again, run 0011
-- and then this file after it.
revoke all on function bp_header_device() from public, anon, authenticated;
revoke all on function bp_device_types() from public, anon, authenticated;
revoke all on function bp_device_type(text) from public, anon, authenticated;
revoke all on function bp_device_counts(text, jsonb) from public, anon, authenticated;
revoke all on function bp_device_label() from public, anon, authenticated;
revoke all on function bp_web_device(jsonb) from public, anon, authenticated;
revoke all on function bp_device_json(devices) from public, anon, authenticated;
revoke all on function bp_log(text, text, text, text, text, jsonb, text, uuid) from public, anon, authenticated;
revoke all on function bp_att_cfg() from public, anon, authenticated;
revoke all on function bp_att_may_edit(jsonb) from public, anon, authenticated;
revoke all on function bp_att_pick_shift(jsonb, uuid, text) from public, anon, authenticated;
revoke all on function bp_att_window(jsonb, text, text) from public, anon, authenticated;
revoke all on function bp_att_late(jsonb, text, text, text) from public, anon, authenticated;
revoke all on function bp_att_work_date(jsonb, text) from public, anon, authenticated;
revoke all on function bp_att_last_activity(uuid, text, text) from public, anon, authenticated;
revoke all on function bp_settings_defaults() from public, anon, authenticated;
revoke all on function bp_setting_check(text, text) from public, anon, authenticated;
revoke all on function bp_devices_touch(jsonb) from public, anon;
revoke all on function bp_devices_list(jsonb) from public, anon;
revoke all on function bp_devices_save(jsonb) from public, anon;
revoke all on function bp_devices_save_types(jsonb) from public, anon;
revoke all on function bp_attendance_clock(jsonb) from public, anon;
revoke all on function bp_attendance_signin(jsonb) from public, anon;
revoke all on function bp_attendance_undo(jsonb) from public, anon;
revoke all on function bp_attendance_auto_close(jsonb) from public, anon;
revoke all on function bp_attendance_review(jsonb) from public, anon;
revoke all on function bp_attendance_list(jsonb) from public, anon;
revoke all on function bp_insights_staff(jsonb) from public, anon;
revoke all on function bp_settings_save(jsonb) from public, anon;
revoke all on function bp_me(jsonb) from public, anon;
revoke all on function bp_sync_push(jsonb) from public, anon;
grant execute on function bp_devices_touch(jsonb) to authenticated;
grant execute on function bp_devices_list(jsonb) to authenticated;
grant execute on function bp_devices_save(jsonb) to authenticated;
grant execute on function bp_devices_save_types(jsonb) to authenticated;
grant execute on function bp_attendance_clock(jsonb) to authenticated;
grant execute on function bp_attendance_signin(jsonb) to authenticated;
grant execute on function bp_attendance_undo(jsonb) to authenticated;
grant execute on function bp_attendance_auto_close(jsonb) to authenticated;
grant execute on function bp_attendance_review(jsonb) to authenticated;
grant execute on function bp_attendance_list(jsonb) to authenticated;
grant execute on function bp_insights_staff(jsonb) to authenticated;
grant execute on function bp_settings_save(jsonb) to authenticated;
grant execute on function bp_me(jsonb) to authenticated;
grant execute on function bp_sync_push(jsonb) to authenticated;
revoke all on function bp_sync_tables() from public, anon, authenticated;
revoke all on function bp_sync_cols(text) from public, anon, authenticated;
`;export{e as default};
