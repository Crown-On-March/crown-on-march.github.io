const e=`-- 1.9.8 (f3): the shop calendar (shared/calendar.mjs; the PC's electron/calendar.js applies the same rules).
-- Own events in calendar_events; the screen adds repairs / orders / notes / shifts from their own calls.
-- A private iCal link per person (calendar_feeds.token) is served by the Edge Function calendar-ics through
-- bp_calendar_ics (service role only).

create or replace function bp_calendar_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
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
end $$;

create or replace function bp_sales_rules_check(j jsonb) returns void language plpgsql immutable set search_path = public as $$
declare t jsonb := j->'tamara';
begin
  if exists (select 1 from unnest(array['cust_name_req','cust_phone_req','walkin_btn','save_contact','review_default','sup_name_req','sup_phone_req','save_supplier']) x where j ? x and jsonb_typeof(j->x) <> 'boolean')
     or (j ? 'req_min' and (jsonb_typeof(j->'req_min') <> 'number' or (j->>'req_min')::numeric not between 0 and 100000000))
     or (j ? 'review_ask' and coalesce(j->>'review_ask', '') not in ('required','optional','always','never'))
     or (j ? 'dupe_level' and coalesce(j->>'dupe_level', '') not in ('strict','medium','loose'))
     or (j ? 'tamara' and jsonb_typeof(t) <> 'object') then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if jsonb_typeof(t) = 'object' and (
       (t ? 'pct' and (jsonb_typeof(t->'pct') <> 'number' or (t->>'pct')::numeric not between 0 and 30))
       or (t ? 'fixed' and (jsonb_typeof(t->'fixed') <> 'number' or (t->>'fixed')::numeric not between 0 and 100000 or (t->>'fixed')::numeric <> round((t->>'fixed')::numeric)))
       or (t ? 'vat' and (jsonb_typeof(t->'vat') <> 'number' or (t->>'vat')::numeric not between 0 and 30))
       or (t ? 'payer' and coalesce(t->>'payer', '') not in ('customer','shop'))
       or (t ? 'months' and (jsonb_typeof(t->'months') <> 'array' or jsonb_array_length(t->'months') not between 1 and 12
                             or exists (select 1 from jsonb_array_elements(t->'months') m where jsonb_typeof(m) <> 'number' or m::text::numeric not between 1 and 24 or m::text::numeric <> round(m::text::numeric))))
       or exists (select 1 from unnest(array['on','staff']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  perform bp_trial_check(j->'trial'); -- b2
  perform bp_labels_check(j->'labels'); -- b7
  perform bp_data_io_check(j->'data_io'); -- b9
  perform bp_scan_check(j->'scan'); -- b10
  perform bp_orders_check(j->'orders'); -- f2
  perform bp_calendar_check(j->'calendar'); -- f3
end $$;

create table if not exists calendar_events (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(title) between 1 and 120),
  kind text not null default 'general' check (kind in ('general','staff','payment','repair','order')),
  date text not null, time text, minutes int not null default 60 check (minutes between 0 and 1440),
  repeat text not null default 'none' check (repeat in ('none','weekly','monthly','yearly')), until text,
  remind_min int not null default 0, note text check (length(note) <= 1000), user_id uuid, user_name text,
  created_by uuid, created_by_name text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists calendar_events_date on calendar_events(date);
create table if not exists calendar_feeds (
  user_id uuid primary key, token text not null unique, created_at timestamptz not null default now());
do $$ declare t text; begin
  foreach t in array array['calendar_events','calendar_feeds'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

create or replace function bp_calendar_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'on', coalesce((bp_sale_rules()->'calendar'->>'on')::boolean, true),
    'who', coalesce(bp_sale_rules()->'calendar'->>'who', 'owner_staff'),
    'staff_all', coalesce((bp_sale_rules()->'calendar'->>'staff_all')::boolean, false),
    'remind_min', coalesce((bp_sale_rules()->'calendar'->>'remind_min')::int, 60),
    'feed', coalesce((bp_sale_rules()->'calendar'->>'feed')::boolean, true),
    'show', coalesce(bp_sale_rules()->'calendar'->'show', '{}'))
$$;

-- kind 'view' | 'add' | 'edit' (shared/calendar.mjs calendarAllowed); ev = the event being changed
create or replace function bp_calendar_gate(kind text, ev calendar_events) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); c jsonb := bp_calendar_cfg();
begin
  if not (c->>'on')::boolean then perform bp_raise('CALENDAR_OFF'); end if;
  if r = 'owner' or kind = 'view' then return c || jsonb_build_object('owner', r = 'owner'); end if;
  if c->>'who' <> 'owner_staff' or (kind = 'edit' and ev.created_by is distinct from auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  return c || jsonb_build_object('owner', false);
end $$;

create or replace function bp_calendar_list(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_calendar_gate('view', null); f text := '0000-01-01'; t text := '9999-12-31'; me uuid := auth.uid();
begin
  if coalesce(a->>'from', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then f := a->>'from'; end if;
  if coalesce(a->>'to', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then t := a->>'to'; end if;
  return coalesce((select jsonb_agg(to_jsonb(e) - 'sync_xid' order by e.date, e.time) from calendar_events e
    where e.deleted_at is null and e.date <= t and (e.repeat <> 'none' or e.date >= f) and (e.until is null or e.until >= f)
      and ((c->>'owner')::boolean or (c->>'staff_all')::boolean or e.kind = 'general' or e.created_by = me or e.user_id = me)), '[]');
end $$;

create or replace function bp_calendar_people(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_calendar_gate('view', null);
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', display_name) order by case role when 'owner' then 0 else 1 end, display_name)
    from staff_access where deleted_at is null and active <> 0 and role in ('owner','staff')), '[]');
end $$;

create or replace function bp_calendar_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare old calendar_events; c jsonb; nid uuid; ti text := trim(coalesce(a->>'title', '')); k text := coalesce(nullif(a->>'kind', ''), 'general');
  d text := a->>'date'; tm text := nullif(a->>'time', ''); mi int; rp text := coalesce(nullif(a->>'repeat', ''), 'none'); un text := nullif(a->>'until', '');
  rm int; nt text := nullif(trim(coalesce(a->>'note', '')), ''); uid uuid; uname text; me text;
begin
  if coalesce(a->>'id', '') ~* '^[0-9a-f-]{36}$' then select * into old from calendar_events where id = (a->>'id')::uuid and deleted_at is null; end if;
  c := bp_calendar_gate(case when old.id is null then 'add' else 'edit' end, old);
  if ti = '' then perform bp_raise('TITLE_REQUIRED'); end if;
  if length(ti) > 120 or length(coalesce(nt, '')) > 1000 then perform bp_raise('TOO_LONG'); end if;
  if k not in ('general','staff','payment','repair','order') or rp not in ('none','weekly','monthly','yearly')
     or (tm is not null and tm !~ '^([01]\\d|2[0-3]):[0-5]\\d$') then perform bp_raise('INVALID_INPUT'); end if;
  if coalesce(d, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' or (un is not null and (un !~ '^\\d{4}-\\d{2}-\\d{2}$' or un < d)) then perform bp_raise('INVALID_DATE'); end if;
  begin perform d::date; if un is not null then perform un::date; end if; exception when others then perform bp_raise('INVALID_DATE'); end;
  mi := case when a ? 'minutes' and jsonb_typeof(a->'minutes') = 'number' then (a->>'minutes')::numeric::int when a ? 'minutes' and jsonb_typeof(a->'minutes') <> 'null' then -1 else 60 end;
  rm := case when a ? 'remind_min' and jsonb_typeof(a->'remind_min') = 'number' then (a->>'remind_min')::numeric::int when a ? 'remind_min' and jsonb_typeof(a->'remind_min') <> 'null' then -1 else (c->>'remind_min')::int end;
  if mi not between 0 and 1440 or rm not in (0, 15, 60, 180, 1440) then perform bp_raise('INVALID_INPUT'); end if;
  if coalesce(a->>'user_id', '') ~* '^[0-9a-f-]{36}$' then
    select id, display_name into uid, uname from staff_access where id = (a->>'user_id')::uuid and deleted_at is null;
  end if;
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
  perform bp_calendar_gate('edit', old);
  update calendar_events set deleted_at = now(), updated_at = now() where id = old.id;
  perform bp_log('event.delete', 'note', 'event', old.id::text, old.title, jsonb_build_object('date', old.date));
  return jsonb_build_object('ok', true);
end $$;

-- my private iCal link: {rotate?: true} -> {token, on}
create or replace function bp_calendar_feed(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_calendar_gate('view', null); tk text;
begin
  if not (c->>'feed')::boolean then perform bp_raise('FEED_OFF'); end if;
  if coalesce((a->>'rotate')::boolean, false) then delete from calendar_feeds where user_id = auth.uid(); end if;
  select token into tk from calendar_feeds where user_id = auth.uid();
  if tk is null then
    tk := replace(replace(replace(encode(extensions.gen_random_bytes(24), 'base64'), '+', '-'), '/', '_'), '=', '');
    insert into calendar_feeds(user_id, token) values (auth.uid(), tk);
  end if;
  return jsonb_build_object('token', tk, 'on', true);
end $$;

-- the feed's items for a token (Edge Function calendar-ics, service role): {name, items: [{uid,title,date,time,minutes,repeat,until,note,kind}]}
create or replace function bp_calendar_ics(tk text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare u uuid; r text; c jsonb := bp_calendar_cfg(); sh jsonb := coalesce(bp_calendar_cfg()->'show', '{}'); items jsonb := '[]'; today text := bp_today();
begin
  if not (c->>'on')::boolean or not (c->>'feed')::boolean or coalesce(tk, '') = '' then return null; end if;
  select f.user_id, s.role into u, r from calendar_feeds f join staff_access s on s.id = f.user_id and s.deleted_at is null and s.active <> 0 where f.token = tk;
  if u is null then return null; end if;
  items := coalesce((select jsonb_agg(jsonb_build_object('uid', 'ev-' || e.id, 'title', e.title, 'date', e.date, 'time', e.time, 'minutes', e.minutes, 'repeat', e.repeat,
      'until', e.until, 'note', e.note, 'kind', e.kind)) from calendar_events e
    where e.deleted_at is null and (r = 'owner' or (c->>'staff_all')::boolean or e.kind = 'general' or e.created_by = u or e.user_id = u)), '[]');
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

do $$ declare f text; begin
  foreach f in array array['bp_calendar_check(jsonb)','bp_calendar_cfg()','bp_calendar_gate(text,calendar_events)','bp_calendar_ics(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  grant execute on function bp_calendar_ics(text) to service_role;
  foreach f in array array['bp_calendar_list(jsonb)','bp_calendar_people(jsonb)','bp_calendar_save(jsonb)','bp_calendar_delete(jsonb)','bp_calendar_feed(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
