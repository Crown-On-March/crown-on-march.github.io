const e=`-- 2.1 (approved 2026-12-03): staff delete, staff availability in the calendar.
--  * Staff availability: calendar_events kinds 'avail' / 'unavail' (all day or some hours, once or every week) for one
--    person (user_id). Staff add / change / delete only their own, while Settings › Calendar › availability allows it
--    (sales_rules.calendar.avail {on, lock_days, weekly, roster, see_others}) and only for dates at least lock_days
--    ahead. The owner may set anyone's. The roster planner reads them (bp_roster_avail) and, when Settings says
--    'block', bp_roster_set refuses a shift that falls on a "not available" entry (AVAIL_BLOCKED).
--    Same rules as shared/calendar.mjs (availAllowed, availClash) and electron/calendar.js / roster.js.
--  * Staff delete (Edge Function manage-staff, actions delete / restore / deleted): bp_staff_remove marks the
--    person's staff_access row deleted (past sales, expenses and shifts keep their name), turns the profile off and
--    optionally clears their future roster cells, pending requests and future availability. bp_staff_restore undoes it.
--    Service role only.
-- Safe to run twice.

-- ============================================================================ calendar: availability kinds
do $$ declare cn text; begin
  for cn in select conname from pg_constraint where conrelid = 'calendar_events'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%kind%' loop
    execute format('alter table calendar_events drop constraint %I', cn);
  end loop;
  alter table calendar_events add constraint calendar_events_kind_check
    check (kind in ('general','staff','payment','repair','order','avail','unavail'));
end $$;
create index if not exists calendar_events_user on calendar_events(user_id, kind);

create or replace function bp_calendar_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
declare v jsonb := t->'avail';
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or exists (select 1 from unnest(array['on','staff_all','feed']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')
     or (t ? 'who' and coalesce(t->>'who', '') not in ('owner_staff','owner'))
     or (t ? 'week_start' and coalesce(t->>'week_start', '') not in ('sat','sun'))
     or (t ? 'view' and coalesce(t->>'view', '') not in ('month','week','day'))
     or (t ? 'remind_min' and (jsonb_typeof(t->'remind_min') <> 'number' or (t->>'remind_min')::numeric not in (0, 15, 60, 180, 1440)))
     or (t ? 'show' and (jsonb_typeof(t->'show') <> 'object'
         or exists (select 1 from jsonb_each(t->'show') e where e.key not in ('repairs','orders','schedules','notes','shifts') or jsonb_typeof(e.value) <> 'boolean'))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if v is not null and jsonb_typeof(v) <> 'null' then
    if jsonb_typeof(v) <> 'object'
       or exists (select 1 from unnest(array['on','weekly','see_others']) x where v ? x and jsonb_typeof(v->x) <> 'boolean')
       or (v ? 'lock_days' and (jsonb_typeof(v->'lock_days') <> 'number' or (v->>'lock_days')::numeric not in (0, 1, 2, 3, 7, 14)))
       or (v ? 'roster' and coalesce(v->>'roster', '') not in ('warn','block','off')) then
      perform bp_raise('TEMPLATE_INVALID');
    end if;
  end if;
end $$;

create or replace function bp_calendar_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'on', coalesce((bp_sale_rules()->'calendar'->>'on')::boolean, true),
    'who', coalesce(bp_sale_rules()->'calendar'->>'who', 'owner_staff'),
    'staff_all', coalesce((bp_sale_rules()->'calendar'->>'staff_all')::boolean, false),
    'remind_min', coalesce((bp_sale_rules()->'calendar'->>'remind_min')::int, 60),
    'feed', coalesce((bp_sale_rules()->'calendar'->>'feed')::boolean, true),
    'show', coalesce(bp_sale_rules()->'calendar'->'show', '{}'),
    'avail', jsonb_build_object(
      'on', coalesce((bp_sale_rules()->'calendar'->'avail'->>'on')::boolean, true),
      'lock_days', coalesce((bp_sale_rules()->'calendar'->'avail'->>'lock_days')::int, 1),
      'weekly', coalesce((bp_sale_rules()->'calendar'->'avail'->>'weekly')::boolean, true),
      'roster', coalesce(nullif(bp_sale_rules()->'calendar'->'avail'->>'roster', ''), 'warn'),
      'see_others', coalesce((bp_sale_rules()->'calendar'->'avail'->>'see_others')::boolean, false)))
$$;

-- the availability rule (shared/calendar.mjs availAllowed): raises, or returns the calendar settings
-- ev_* = the entry as it will be (null on delete); old = the saved entry being changed / deleted
create or replace function bp_avail_gate(ev_user uuid, ev_date text, ev_repeat text, old calendar_events) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); c jsonb := bp_calendar_cfg(); v jsonb; first text;
begin
  if not (c->>'on')::boolean then perform bp_raise('CALENDAR_OFF'); end if;
  if r = 'owner' then return c || jsonb_build_object('owner', true); end if;
  v := c->'avail';
  if not (v->>'on')::boolean then perform bp_raise('AVAIL_OFF'); end if;
  if (ev_user is not null and ev_user is distinct from auth.uid()) or (old.id is not null and old.user_id is distinct from auth.uid()) then
    perform bp_raise('FORBIDDEN');
  end if;
  if coalesce(ev_repeat, 'none') <> 'none' and (ev_repeat <> 'weekly' or not (v->>'weekly')::boolean) then perform bp_raise('AVAIL_WEEKLY_OFF'); end if;
  first := bp_add_days(bp_today(), (v->>'lock_days')::int);
  if (ev_date is not null and ev_date < first and (old.id is null or ev_date <> old.date or coalesce(ev_repeat, 'none') = 'none'))
     or (old.id is not null and old.repeat = 'none' and old.date < first) then
    perform bp_raise('AVAIL_LOCKED');
  end if;
  return c || jsonb_build_object('owner', false);
end $$;

create or replace function bp_calendar_list(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_calendar_gate('view', null); f text := '0000-01-01'; t text := '9999-12-31'; me uuid := auth.uid();
  seeall boolean := coalesce((c->'avail'->>'on')::boolean and (c->'avail'->>'see_others')::boolean, false);
begin
  if coalesce(a->>'from', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then f := a->>'from'; end if;
  if coalesce(a->>'to', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then t := a->>'to'; end if;
  return coalesce((select jsonb_agg(to_jsonb(e) - 'sync_xid' order by e.date, e.time) from calendar_events e
    where e.deleted_at is null and e.date <= t and (e.repeat <> 'none' or e.date >= f) and (e.until is null or e.until >= f)
      and ((c->>'owner')::boolean
           or case when e.kind in ('avail','unavail') then e.user_id = me or seeall
                   else (c->>'staff_all')::boolean or e.kind = 'general' or e.created_by = me or e.user_id = me end)), '[]');
end $$;

create or replace function bp_calendar_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare old calendar_events; c jsonb; nid uuid; ti text := trim(coalesce(a->>'title', '')); k text := coalesce(nullif(a->>'kind', ''), 'general');
  d text := a->>'date'; tm text := nullif(a->>'time', ''); mi int; rp text := coalesce(nullif(a->>'repeat', ''), 'none'); un text := nullif(a->>'until', '');
  rm int; nt text := nullif(trim(coalesce(a->>'note', '')), ''); uid uuid; uname text; me text; av boolean;
begin
  if coalesce(a->>'id', '') ~* '^[0-9a-f-]{36}$' then select * into old from calendar_events where id = (a->>'id')::uuid and deleted_at is null; end if;
  av := k in ('avail','unavail') or old.kind in ('avail','unavail');
  if av then
    -- 2.1: availability: never turns into / from an ordinary event; staff only for themselves
    if old.id is not null and (old.kind in ('avail','unavail')) <> (k in ('avail','unavail')) then perform bp_raise('INVALID_INPUT'); end if;
    if bp_role() <> 'owner' or coalesce(a->>'user_id', '') !~* '^[0-9a-f-]{36}$' then a := a || jsonb_build_object('user_id', auth.uid()::text); end if;
    c := bp_avail_gate((a->>'user_id')::uuid, d, rp, old);
    if rp not in ('none','weekly') then perform bp_raise('INVALID_INPUT'); end if;
    if ti = '' then ti := case k when 'avail' then 'متاح' else 'غير متاح' end; end if;
    a := a || jsonb_build_object('remind_min', 0);
  else
    c := bp_calendar_gate(case when old.id is null then 'add' else 'edit' end, old);
  end if;
  if ti = '' then perform bp_raise('TITLE_REQUIRED'); end if;
  if length(ti) > 120 or length(coalesce(nt, '')) > 1000 then perform bp_raise('TOO_LONG'); end if;
  if k not in ('general','staff','payment','repair','order','avail','unavail') or rp not in ('none','weekly','monthly','yearly')
     or (tm is not null and tm !~ '^([01]\\d|2[0-3]):[0-5]\\d$') then perform bp_raise('INVALID_INPUT'); end if;
  if coalesce(d, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' or (un is not null and (un !~ '^\\d{4}-\\d{2}-\\d{2}$' or un < d)) then perform bp_raise('INVALID_DATE'); end if;
  begin perform d::date; if un is not null then perform un::date; end if; exception when others then perform bp_raise('INVALID_DATE'); end;
  mi := case when a ? 'minutes' and jsonb_typeof(a->'minutes') = 'number' then (a->>'minutes')::numeric::int when a ? 'minutes' and jsonb_typeof(a->'minutes') <> 'null' then -1 else 60 end;
  rm := case when a ? 'remind_min' and jsonb_typeof(a->'remind_min') = 'number' then (a->>'remind_min')::numeric::int when a ? 'remind_min' and jsonb_typeof(a->'remind_min') <> 'null' then -1 else (c->>'remind_min')::int end;
  if mi not between 0 and 1440 or rm not in (0, 15, 60, 180, 1440) then perform bp_raise('INVALID_INPUT'); end if;
  if coalesce(a->>'user_id', '') ~* '^[0-9a-f-]{36}$' then
    select id, display_name into uid, uname from staff_access where id = (a->>'user_id')::uuid and deleted_at is null;
  end if;
  if av and uid is null then perform bp_raise('INVALID_INPUT'); end if;
  select display_name into me from staff_access where id = auth.uid();
  if old.id is not null then
    nid := old.id;
    update calendar_events set title = ti, kind = k, date = d, time = tm, minutes = mi, repeat = rp, until = un, remind_min = rm, note = nt,
      user_id = uid, user_name = uname, updated_at = now() where id = nid;
  else
    nid := case when coalesce(a->>'id', '') ~* '^[0-9a-f-]{36}$' then (a->>'id')::uuid else gen_random_uuid() end;
    insert into calendar_events(id, title, kind, date, time, minutes, repeat, until, remind_min, note, user_id, user_name, created_by, created_by_name)
    values (nid, ti, k, d, tm, mi, rp, un, rm, nt, uid, uname, auth.uid(), me);
  end if;
  perform bp_log(case when old.id is null then 'event.create' else 'event.update' end, 'note', 'event', nid::text, ti, jsonb_build_object('kind', k, 'date', d, 'repeat', rp));
  return (select to_jsonb(e) - 'sync_xid' from calendar_events e where id = nid);
end $$;

create or replace function bp_calendar_delete(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare old calendar_events; i text := case when jsonb_typeof(a) = 'string' then a #>> '{}' else a->>'id' end;
begin
  if coalesce(i, '') ~* '^[0-9a-f-]{36}$' then select * into old from calendar_events where id = i::uuid and deleted_at is null; end if;
  if old.id is null then perform bp_raise('NOT_FOUND'); end if;
  if old.kind in ('avail','unavail') then perform bp_avail_gate(null, null, null, old);
  else perform bp_calendar_gate('edit', old); end if;
  update calendar_events set deleted_at = now(), updated_at = now() where id = old.id;
  perform bp_log('event.delete', 'note', 'event', old.id::text, old.title, jsonb_build_object('date', old.date));
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ roster: availability
-- The iCal feed: availability follows the same rule as the calendar (own, or everyone's when see_others is on).
create or replace function bp_calendar_ics(tk text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare u uuid; r text; c jsonb := bp_calendar_cfg(); sh jsonb := coalesce(bp_calendar_cfg()->'show', '{}'); items jsonb := '[]'; today text := bp_today();
begin
  if not (c->>'on')::boolean or not (c->>'feed')::boolean or coalesce(tk, '') = '' then return null; end if;
  select f.user_id, s.role into u, r from calendar_feeds f join staff_access s on s.id = f.user_id and s.deleted_at is null and s.active <> 0 where f.token = tk;
  if u is null then return null; end if;
  items := coalesce((select jsonb_agg(jsonb_build_object('uid', 'ev-' || e.id, 'title', e.title, 'date', e.date, 'time', e.time, 'minutes', e.minutes, 'repeat', e.repeat,
      'until', e.until, 'note', e.note, 'kind', e.kind)) from calendar_events e
    where e.deleted_at is null and (case when e.kind in ('avail','unavail')
      then r = 'owner' or e.user_id = u or coalesce((c->'avail'->>'see_others')::boolean, false)
      else r = 'owner' or (c->>'staff_all')::boolean or e.kind = 'general' or e.created_by = u or e.user_id = u end)), '[]');
  if r = 'owner' then
    if coalesce((sh->>'repairs')::boolean, true) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'rp-' || p.id, 'title', 'صيانة · ' || p.device || ' · ' || p.customer_name,
          'date', left(p.booked_at, 10), 'time', nullif(substr(p.booked_at, 12, 5), ''), 'minutes', 30, 'kind', 'repair'))
        from repairs p where p.deleted_at is null and p.status = 'booked' and p.booked_at ~ '^\\d{4}-\\d{2}-\\d{2}' and left(p.booked_at, 10) >= bp_add_days(today, -30)), '[]');
    end if;
    if coalesce((sh->>'orders')::boolean, true) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'po-' || o.id, 'title', 'استلام طلب ' || bp_order_label(o.device_code, o.order_no) || ' · ' || o.supplier,
          'date', o.expected_at, 'kind', 'order'))
        from purchase_orders o where o.deleted_at is null and o.status in ('sent','on_way','partial') and o.expected_at ~ '^\\d{4}-\\d{2}-\\d{2}$'), '[]');
    end if;
    if coalesce((sh->>'schedules')::boolean, true) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'os-' || s.id || '-' || left(s.next_at, 10), 'title', 'طلب ' || s.supplier || ' المجدول',
          'date', left(s.next_at, 10), 'time', substr(s.next_at, 12, 5), 'minutes', 15, 'kind', 'order'))
        from order_schedules s where s.deleted_at is null and s.active and s.next_at is not null), '[]');
    end if;
  end if;
  return jsonb_build_object('name', coalesce((select value from settings where key = 'shop_name'), 'Board Phone'), 'items', items);
end $$;

create or replace function bp_hm(t text) returns int language sql immutable set search_path = public as
$$ select case when coalesce(t, '') ~ '^\\d{1,2}:\\d{2}$' then split_part(t, ':', 1)::int * 60 + split_part(t, ':', 2)::int else 0 end $$;

-- is a person "not available" for a shift on a date? (shared/calendar.mjs availClash)
create or replace function bp_avail_clash(uid uuid, d text, sid text) returns boolean language plpgsql stable security definer set search_path = public as $$
declare s0 int; s1 int;
begin
  select bp_hm(x->>'start'), bp_hm(x->>'end') into s0, s1 from jsonb_array_elements(bp_roster_shifts()) x where x->>'id' = sid;
  if s0 is null then return false; end if;
  if s1 <= s0 then s1 := s1 + 1440; end if;
  return exists (select 1 from calendar_events e
    where e.deleted_at is null and e.kind = 'unavail' and e.user_id = uid
      and ((e.repeat = 'none' and e.date = d)
           or (e.repeat = 'weekly' and e.date <= d and (e.until is null or e.until >= d) and (d::date - e.date::date) % 7 = 0))
      and (e.time is null or (bp_hm(e.time) < s1 and s0 < bp_hm(e.time) + e.minutes)));
end $$;

-- {from, to?} -> {mode: 'warn' | 'block' | 'off', rows: [entries that can fall in the range]} for the roster planner
create or replace function bp_roster_avail(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare f text := bp_roster_date(coalesce(nullif(a->>'from', ''), bp_today())); t text; c jsonb := bp_calendar_cfg(); m text;
begin
  if not bp_roster_view() then perform bp_raise('FORBIDDEN'); end if;
  t := bp_roster_date(coalesce(nullif(a->>'to', ''), bp_add_days(f, 6)));
  m := case when (c->>'on')::boolean and (c->'avail'->>'on')::boolean then c->'avail'->>'roster' else 'off' end;
  return jsonb_build_object('mode', m, 'rows', case when m = 'off' then '[]'::jsonb else coalesce((select jsonb_agg(jsonb_build_object(
      'id', e.id, 'kind', e.kind, 'date', e.date, 'time', e.time, 'minutes', e.minutes, 'repeat', e.repeat, 'until', e.until, 'note', e.note,
      'user_id', e.user_id, 'user_name', e.user_name) order by e.date, e.time)
    from calendar_events e where e.deleted_at is null and e.kind in ('avail','unavail') and e.date <= t
      and (e.repeat <> 'none' or e.date >= f) and (e.until is null or e.until >= f)), '[]') end);
end $$;

create or replace function bp_roster_set(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d text := bp_roster_date(a->>'work_date'); sid text := a->>'shift_id'; uid uuid := bp_uuid_or_null(a->>'user_id'); old roster; r roster; c jsonb;
begin
  if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
  if not exists (select 1 from jsonb_array_elements(bp_roster_shifts()) x where x->>'id' = sid) then perform bp_raise('NOT_FOUND'); end if;
  if uid is null or not exists (select 1 from staff_access where id = uid and deleted_at is null) then perform bp_raise('NOT_FOUND'); end if;
  if (a->>'on') = 'false' then
    r := bp_roster_clear(bp_uuid5('roster:' || d || ':' || sid || ':' || uid::text), false);
    return case when r.id is null then null else to_jsonb(r) - 'sync_xid' end;
  end if;
  select * into old from roster where id = bp_uuid5('roster:' || d || ':' || sid || ':' || uid::text);
  -- 2.1: Settings › Calendar › availability › roster = 'block': no new shift on a "not available" entry
  c := bp_calendar_cfg();
  if (c->>'on')::boolean and (c->'avail'->>'on')::boolean and c->'avail'->>'roster' = 'block'
     and not (old.id is not null and old.deleted_at is null and old.status <> 'removed') and bp_avail_clash(uid, d, sid) then
    perform bp_raise('AVAIL_BLOCKED');
  end if;
  r := bp_roster_write(d, sid, uid, case when old.id is not null and old.deleted_at is null and old.status = 'extra' then 'extra' else 'planned' end,
                       null, true, nullif(trim(coalesce(a->>'note', '')), ''));
  return to_jsonb(r) - 'sync_xid';
end $$;

-- ============================================================================ staff delete / restore (service role)
-- a: {user_id, clear_future (default true)} -> {user_id, display_name, deleted_at, shifts, requests, availability}
create or replace function bp_staff_remove(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); t staff_access; today text := bp_today(); n1 int := 0; n2 int := 0; n3 int := 0;
begin
  select * into t from staff_access where id = uid for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.role <> 'staff' then perform bp_raise('CANNOT_CHANGE_OWNER'); end if;
  if t.deleted_at is not null then perform bp_raise('ALREADY_DELETED'); end if;
  update profiles set active = false where user_id = uid and role = 'staff';
  update staff_access set active = 0, deleted_at = now(), updated_at = now() where id = uid returning * into t;
  if coalesce((a->>'clear_future')::boolean, true) then
    with x as (update roster set status = 'removed', pub = null, deleted_at = now(), updated_at = now()
               where user_id = uid and deleted_at is null and work_date >= today returning 1) select count(*) into n1 from x;
    with x as (update roster_requests set status = 'cancelled', updated_at = now()
               where (user_id = uid or other_user_id = uid) and status = 'pending' and deleted_at is null returning 1) select count(*) into n2 from x;
    with x as (update calendar_events set deleted_at = now(), updated_at = now()
               where user_id = uid and kind in ('avail','unavail') and deleted_at is null
                 and ((repeat = 'none' and date >= today) or repeat <> 'none') returning 1) select count(*) into n3 from x;
  end if;
  return jsonb_build_object('user_id', uid, 'display_name', t.display_name, 'deleted_at', t.deleted_at, 'shifts', n1, 'requests', n2, 'availability', n3);
end $$;

create or replace function bp_staff_restore(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); t staff_access;
begin
  select * into t from staff_access where id = uid for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.role <> 'staff' then perform bp_raise('CANNOT_CHANGE_OWNER'); end if;
  if t.deleted_at is null then perform bp_raise('NOT_DELETED'); end if;
  update staff_access set deleted_at = null, updated_at = now() where id = uid;
  update profiles set active = true where user_id = uid and role = 'staff';
  update staff_access set active = 1, updated_at = now() where id = uid returning * into t;
  return jsonb_build_object('user_id', uid, 'display_name', t.display_name);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_staff_remove(jsonb)', 'bp_staff_restore(jsonb)', 'bp_avail_clash(uuid, text, text)', 'bp_avail_gate(uuid, text, text, calendar_events)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function bp_staff_remove(jsonb) to service_role';
    execute 'grant execute on function bp_staff_restore(jsonb) to service_role';
  end if;
  foreach f in array array['bp_roster_avail(jsonb)', 'bp_calendar_save(jsonb)', 'bp_calendar_delete(jsonb)', 'bp_calendar_list(jsonb)', 'bp_roster_set(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
