const e=`-- 3.0 (Crown On March POS): the Team screen + one central calendar (approved previews staff-calendar 0-6, 2026-12-09;
-- shared/teamcal.mjs). No new table or column, nothing synced changes shape (sync_rules unchanged).
--   * roster_requests.kind 'avail': a weekly availability change that waits for the owner (reason = 'AV1:<dow>.<shift>,...',
--     work_date = the date it starts). bp_roster_request accepts it; bp_roster_decide lets only the owner approve it and
--     never touches the roster for it (the screen saves the new weekly pattern before it approves).
--   * swaps: the colleague agrees or refuses first ({id, peer: true|false}; agreed = still pending with decided_by =
--     the colleague). With attendance_settings.roster_opts.swap_peer (default on) a planner approves only after that.
--     bp_roster_week / bp_roster_mine also list the swaps asked WITH me.
--   * sales_rules.calendar: view 'agenda', place, hijri, dash, agenda, bday_days, layers {<layer>: {on, color, who, ical}},
--     avail.approve (bp_calendar_check, bp_calendar_cfg, bp_avail_gate: a staff member's weekly pattern then changes
--     only through a request).
--   * bp_calendar_ics: the private iCal link follows the layers' «in the iCal link» switches and also lists published
--     shifts, approved days off, customer orders, offers ending and customer birthdays when those are on.
-- Paste in the Supabase SQL Editor after 0084 (and after 0085 / 0086 when they ship); it is safe to run twice.

do $$ begin
  if exists (select 1 from pg_constraint where conname = 'roster_requests_kind_ok') then
    alter table roster_requests drop constraint roster_requests_kind_ok;
  end if;
  alter table roster_requests add constraint roster_requests_kind_ok check (kind in ('swap','leave','avail'));
end $$;

-- attendance_settings.roster_opts.swap_peer (default on)
create or replace function bp_swap_peer() returns boolean language sql stable set search_path = public as $$
  select coalesce(case when jsonb_typeof(bp_att_cfg()->'roster_opts'->'swap_peer') = 'boolean' then (bp_att_cfg()->'roster_opts'->>'swap_peer')::boolean end, true)
$$;

-- ============================================================================ requests
create or replace function bp_roster_request(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text := a->>'kind'; d text := bp_roster_date(a->>'work_date'); sid text := nullif(a->>'shift_id', ''); oth uuid; q roster_requests;
  rsn text := left(nullif(trim(coalesce(a->>'reason', '')), ''), 300);
begin
  if auth.uid() is null or bp_role() not in ('owner','staff') then perform bp_raise('FORBIDDEN'); end if;
  if k is null or k not in ('swap','leave','avail') then perform bp_raise('INVALID_INPUT'); end if;
  if d < bp_today() then perform bp_raise('INVALID_INPUT'); end if;
  if k = 'avail' then
    sid := null;
    if coalesce(a->>'reason', '') !~ '^AV1:[0-6.A-Za-z0-9_,-]*$' or char_length(a->>'reason') > 300 then perform bp_raise('INVALID_INPUT'); end if;
    rsn := a->>'reason';
    if exists (select 1 from roster_requests where deleted_at is null and status = 'pending' and user_id = auth.uid() and kind = 'avail') then
      perform bp_raise('DUPLICATE');
    end if;
  end if;
  if k = 'swap' then
    if sid is null then perform bp_raise('INVALID_INPUT'); end if;
    if not exists (select 1 from roster where id = bp_uuid5('roster:' || d || ':' || sid || ':' || auth.uid()::text)
                    and deleted_at is null and pub in ('planned','extra')) then perform bp_raise('NOT_SCHEDULED'); end if;
    oth := bp_uuid_or_null(a->>'other_user_id');
    if oth is null or oth = auth.uid() or bp_roster_name(oth) is null then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if exists (select 1 from roster_requests where deleted_at is null and status = 'pending' and user_id = auth.uid() and work_date = d
              and kind = k and coalesce(shift_id, '') = coalesce(sid, '')) then perform bp_raise('DUPLICATE'); end if;
  insert into roster_requests(id, kind, user_id, user_name, work_date, shift_id, other_user_id, other_user_name, reason, status)
  values (gen_random_uuid(), k, auth.uid(), coalesce(bp_roster_name(auth.uid()), bp_actor_name()), d, sid, oth, bp_roster_name(oth), rsn, 'pending')
  returning * into q;
  perform bp_log('roster.' || k, 'attendance', 'roster_request', q.id::text, d, jsonb_build_object('shift_id', sid, 'other_user_id', oth));
  return to_jsonb(q) - 'sync_xid';
end $$;

-- {id, approve} (planners; 'avail' the owner), {id, cancel: true} (the person, while pending), {id, peer: bool} (the colleague of a swap)
create or replace function bp_roster_decide(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare q roster_requests; st text; x roster;
begin
  select * into q from roster_requests where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if q.id is null then perform bp_raise('NOT_FOUND'); end if;
  if q.status <> 'pending' then perform bp_raise('ALREADY_DECIDED'); end if;
  if jsonb_typeof(a->'peer') = 'boolean' then
    if q.kind <> 'swap' or q.other_user_id is distinct from auth.uid() then perform bp_raise('NOT_PEER'); end if;
    update roster_requests set status = case when (a->>'peer')::boolean then 'pending' else 'rejected' end,
                               decided_by = auth.uid(), decided_by_name = bp_actor_name(), decided_at = bp_now_local(),
                               updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = q.id returning * into q;
    perform bp_log(case when (a->>'peer')::boolean then 'roster.peer_ok' else 'roster.peer_no' end, 'attendance', 'roster_request', q.id::text, q.user_name,
                   jsonb_build_object('work_date', q.work_date));
    return to_jsonb(q) - 'sync_xid';
  end if;
  if (a->>'cancel') = 'true' then
    if not (q.user_id = auth.uid() or bp_roster_edit()) then perform bp_raise('FORBIDDEN'); end if;
    st := 'cancelled';
  else
    if q.kind = 'avail' then
      if bp_role() <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
    elsif not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
    st := case when (a->>'approve') = 'true' then 'approved' else 'rejected' end;
  end if;
  if st = 'approved' and q.kind = 'swap' and bp_swap_peer() and q.decided_by is distinct from q.other_user_id then
    perform bp_raise('PEER_PENDING');
  end if;
  if st = 'approved' then
    if q.kind = 'swap' then
      perform bp_roster_clear(bp_uuid5('roster:' || q.work_date || ':' || q.shift_id || ':' || q.user_id::text), true);
      perform bp_roster_write(q.work_date, q.shift_id, q.other_user_id, 'planned', 'planned', false, null);
    elsif q.kind = 'leave' then
      for x in select * from roster where deleted_at is null and user_id = q.user_id and work_date = q.work_date
                                      and (q.shift_id is null or shift_id = q.shift_id) loop
        perform bp_roster_clear(x.id, true);
      end loop;
    end if;
  end if;
  update roster_requests set status = st, decided_by = auth.uid(), decided_by_name = bp_actor_name(), decided_at = bp_now_local(),
                             updated_at = greatest(now(), updated_at + interval '1 millisecond')
   where id = q.id returning * into q;
  perform bp_log('roster.' || st, 'attendance', 'roster_request', q.id::text, q.user_name, jsonb_build_object('kind', q.kind, 'work_date', q.work_date));
  return to_jsonb(q) - 'sync_xid';
end $$;

-- the week: as 0015, and the swaps asked with me
create or replace function bp_roster_week(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := bp_roster_date(coalesce(nullif(a->>'from', ''), bp_today())); t text; v boolean; rows_ jsonb; reqs jsonb; drafts int := 0;
begin
  if bp_role() not in ('owner','staff') then perform bp_raise('FORBIDDEN'); end if;
  t := bp_add_days(f, 6);
  v := bp_roster_view();
  select coalesce(jsonb_agg(to_jsonb(r) - 'sync_xid' order by r.work_date, r.shift_id, r.user_name), '[]'),
         count(*) filter (where case when r.status = 'removed' then r.pub is not null else r.status is distinct from r.pub end)
    into rows_, drafts
    from roster r where r.deleted_at is null and r.work_date between f and t
     and (v or (r.pub is not null and r.pub <> 'declined'));
  select coalesce(jsonb_agg(to_jsonb(q) - 'sync_xid' order by q.created_at desc), '[]') into reqs
    from roster_requests q where q.deleted_at is null and (q.work_date between f and t or q.status = 'pending')
     and (v or q.user_id = auth.uid() or q.other_user_id = auth.uid());
  return jsonb_build_object('from', f, 'to', t,
    'dates', (select jsonb_agg(bp_add_days(f, i) order by i) from generate_series(0, 6) i),
    'shifts', bp_roster_shifts(), 'staff', coalesce(bp_att_cfg()->'roster_staff', '{}'),
    'overtime_in_reports', coalesce((bp_att_cfg()->>'overtime_in_reports')::boolean, false),
    'people', bp_roster_people(), 'rows', rows_, 'requests', reqs, 'drafts', case when v then drafts else 0 end,
    'can_edit', bp_roster_edit(), 'can_view', v, 'minutes', bp_roster_minutes());
end $$;

create or replace function bp_roster_mine(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := bp_roster_date(coalesce(nullif(a->>'from', ''), bp_today())); t text := bp_add_days(f, 13); rows_ jsonb; nxt jsonb;
  r roster; s jsonb; st text; en text; now_l text := bp_now_local(); cfg jsonb := bp_att_cfg();
begin
  if auth.uid() is null or bp_role() not in ('owner','staff') then perform bp_raise('FORBIDDEN'); end if;
  select coalesce(jsonb_agg(to_jsonb(x) - 'sync_xid' order by x.work_date, x.shift_id), '[]') into rows_
    from roster x where x.user_id = auth.uid() and x.deleted_at is null and x.work_date between f and t and x.pub in ('planned','extra');
  for r in select * from roster x where x.user_id = auth.uid() and x.deleted_at is null and x.work_date between f and t
                                    and x.pub in ('planned','extra') order by x.work_date, x.shift_id loop
    select x into s from jsonb_array_elements(bp_roster_shifts()) x where x->>'id' = r.shift_id;
    if s is null then continue; end if;
    st := r.work_date || ' ' || (s->>'start') || ':00';
    en := case when bp_hhmm_min(s->>'end') <= bp_hhmm_min(s->>'start') then bp_add_days(r.work_date, 1) else r.work_date end || ' ' || (s->>'end') || ':00';
    if en > now_l then nxt := (to_jsonb(r) - 'sync_xid') || jsonb_build_object('start', st, 'end', en, 'shift', s); exit; end if;
  end loop;
  return jsonb_build_object('from', f, 'to', t, 'rows', rows_, 'shifts', bp_roster_shifts(), 'minutes', bp_roster_minutes(),
    'staff', coalesce(cfg->'roster_staff'->(auth.uid()::text), '{}'), 'next', nxt,
    'requests', (select coalesce(jsonb_agg(to_jsonb(q) - 'sync_xid' order by q.created_at desc), '[]')
                   from (select * from roster_requests where (user_id = auth.uid() or other_user_id = auth.uid()) and deleted_at is null
                         order by created_at desc limit 30) q),
    'reminder_before_min', coalesce(nullif(cfg->>'reminder_before_min', '')::numeric, 60), 'people', bp_roster_people());
end $$;

-- ============================================================================ calendar settings
create or replace function bp_calendar_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
declare v jsonb := t->'avail'; ly record;
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or exists (select 1 from unnest(array['on','staff_all','feed','hijri','dash','agenda']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')
     or (t ? 'who' and coalesce(t->>'who', '') not in ('owner_staff','owner'))
     or (t ? 'week_start' and coalesce(t->>'week_start', '') not in ('sat','sun'))
     or (t ? 'view' and coalesce(t->>'view', '') not in ('month','week','day','agenda'))
     or (t ? 'place' and coalesce(t->>'place', '') not in ('section','tools'))
     or (t ? 'remind_min' and (jsonb_typeof(t->'remind_min') <> 'number' or (t->>'remind_min')::numeric not in (0, 15, 60, 180, 1440)))
     or (t ? 'bday_days' and (jsonb_typeof(t->'bday_days') <> 'number' or (t->>'bday_days')::numeric not in (0, 1, 3, 7)))
     or (t ? 'show' and (jsonb_typeof(t->'show') <> 'object'
         or exists (select 1 from jsonb_each(t->'show') e where e.key not in ('repairs','orders','schedules','notes','shifts') or jsonb_typeof(e.value) <> 'boolean'))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if t ? 'layers' then
    if jsonb_typeof(t->'layers') <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    for ly in select * from jsonb_each(t->'layers') loop
      if ly.key not in ('shifts','leave','avail','payment','repair','custorder','purchase','offer','bday','notes','general')
         or jsonb_typeof(ly.value) <> 'object'
         or exists (select 1 from jsonb_object_keys(ly.value) k where k not in ('on','color','who','ical'))
         or exists (select 1 from unnest(array['on','ical']) x where ly.value ? x and jsonb_typeof(ly.value->x) <> 'boolean')
         or (ly.value ? 'color' and coalesce(ly.value->>'color', '') !~ '^#[0-9a-fA-F]{6}$')
         or (ly.value ? 'who' and coalesce(ly.value->>'who', '') not in ('all','super','owner')) then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end loop;
  end if;
  if v is not null and jsonb_typeof(v) <> 'null' then
    if jsonb_typeof(v) <> 'object'
       or exists (select 1 from unnest(array['on','weekly','see_others','approve']) x where v ? x and jsonb_typeof(v->x) <> 'boolean')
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
    'layers', coalesce(bp_sale_rules()->'calendar'->'layers', '{}'),
    'avail', jsonb_build_object(
      'on', coalesce((bp_sale_rules()->'calendar'->'avail'->>'on')::boolean, true),
      'lock_days', coalesce((bp_sale_rules()->'calendar'->'avail'->>'lock_days')::int, 1),
      'weekly', coalesce((bp_sale_rules()->'calendar'->'avail'->>'weekly')::boolean, true),
      'roster', coalesce(nullif(bp_sale_rules()->'calendar'->'avail'->>'roster', ''), 'warn'),
      'see_others', coalesce((bp_sale_rules()->'calendar'->'avail'->>'see_others')::boolean, false),
      'approve', coalesce((bp_sale_rules()->'calendar'->'avail'->>'approve')::boolean, false)))
$$;

-- the availability rule (shared/calendar.mjs availAllowed), with 3.0's approval of weekly changes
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
  if (v->>'approve')::boolean and (ev_repeat = 'weekly' or (old.id is not null and old.repeat = 'weekly')) then perform bp_raise('AVAIL_NEEDS_APPROVAL'); end if;
  first := bp_add_days(bp_today(), (v->>'lock_days')::int);
  if (ev_date is not null and ev_date < first and (old.id is null or ev_date <> old.date or coalesce(ev_repeat, 'none') = 'none'))
     or (old.id is not null and old.repeat = 'none' and old.date < first) then
    perform bp_raise('AVAIL_LOCKED');
  end if;
  return c || jsonb_build_object('owner', false);
end $$;

-- ============================================================================ the iCal link
-- is a layer in the iCal link? (sales_rules.calendar.layers.<k>.ical, else shared/teamcal.mjs's default; a layer turned
-- off is never in it)
create or replace function bp_cal_ical(c jsonb, k text, dflt boolean) returns boolean language sql immutable set search_path = public as $$
  select coalesce(case when jsonb_typeof(c->'layers'->k->'on') = 'boolean' then (c->'layers'->k->>'on')::boolean end, true)
     and coalesce(case when jsonb_typeof(c->'layers'->k->'ical') = 'boolean' then (c->'layers'->k->>'ical')::boolean end, dflt)
$$;

create or replace function bp_calendar_ics(tk text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare u uuid; r text; c jsonb := bp_calendar_cfg(); sh jsonb := coalesce(bp_calendar_cfg()->'show', '{}'); items jsonb := '[]'; today text := bp_today();
  shifts jsonb := bp_roster_shifts(); y int := extract(year from now() at time zone 'Asia/Riyadh')::int;
begin
  if not (c->>'on')::boolean or not (c->>'feed')::boolean or coalesce(tk, '') = '' then return null; end if;
  select f.user_id, s.role into u, r from calendar_feeds f join staff_access s on s.id = f.user_id and s.deleted_at is null and s.active <> 0 where f.token = tk;
  if u is null then return null; end if;
  items := coalesce((select jsonb_agg(jsonb_build_object('uid', 'ev-' || e.id, 'title', e.title, 'date', e.date, 'time', e.time, 'minutes', e.minutes, 'repeat', e.repeat,
      'until', e.until, 'note', e.note, 'kind', e.kind)) from calendar_events e
    where e.deleted_at is null
      and (case when e.kind in ('avail','unavail') then bp_cal_ical(c, 'avail', false)
                when e.kind = 'staff' then bp_cal_ical(c, 'shifts', true)
                when e.kind = 'payment' then bp_cal_ical(c, 'payment', true)
                when e.kind = 'repair' then bp_cal_ical(c, 'repair', true)
                when e.kind = 'order' then bp_cal_ical(c, 'purchase', true)
                else bp_cal_ical(c, 'general', true) end)
      and (case when e.kind in ('avail','unavail')
      then r = 'owner' or e.user_id = u or coalesce((c->'avail'->>'see_others')::boolean, false)
      else r = 'owner' or (c->>'staff_all')::boolean or e.kind = 'general' or e.created_by = u or e.user_id = u end)), '[]');
  -- published shifts (mine; the owner everyone's) from 7 days back
  if bp_cal_ical(c, 'shifts', true) and coalesce((sh->>'shifts')::boolean, true) then
    items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'sh-' || x.id, 'title', 'مناوبة ' || coalesce(s->>'name_ar', x.shift_id) || case when r = 'owner' then ' · ' || coalesce(x.user_name, '') else '' end,
        'date', x.work_date, 'time', s->>'start',
        'minutes', ((bp_hm(s->>'end') - bp_hm(s->>'start') + 1440) % 1440), 'kind', 'staff'))
      from roster x join lateral (select j as s from jsonb_array_elements(shifts) j where j->>'id' = x.shift_id limit 1) z on true
      where x.deleted_at is null and x.pub in ('planned','extra') and x.work_date >= bp_add_days(today, -7) and (r = 'owner' or x.user_id = u)), '[]');
  end if;
  -- approved days off (mine; the owner everyone's)
  if bp_cal_ical(c, 'leave', true) then
    items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'lv-' || q.id, 'title', 'إجازة · ' || coalesce(q.user_name, ''), 'date', q.work_date, 'kind', 'leave'))
      from roster_requests q where q.deleted_at is null and q.kind = 'leave' and q.status = 'approved' and q.work_date >= bp_add_days(today, -30)
        and (r = 'owner' or q.user_id = u)), '[]');
  end if;
  if r = 'owner' then
    if bp_cal_ical(c, 'repair', true) and coalesce((sh->>'repairs')::boolean, true) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'rp-' || p.id, 'title', 'صيانة · ' || p.device || ' · ' || p.customer_name,
          'date', left(p.booked_at, 10), 'time', nullif(substr(p.booked_at, 12, 5), ''), 'minutes', 30, 'kind', 'repair'))
        from repairs p where p.deleted_at is null and p.status = 'booked' and p.booked_at ~ '^\\d{4}-\\d{2}-\\d{2}' and left(p.booked_at, 10) >= bp_add_days(today, -30)), '[]');
    end if;
    if bp_cal_ical(c, 'purchase', true) and coalesce((sh->>'orders')::boolean, true) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'po-' || o.id, 'title', 'استلام طلب ' || bp_order_label(o.device_code, o.order_no) || ' · ' || o.supplier,
          'date', o.expected_at, 'kind', 'order'))
        from purchase_orders o where o.deleted_at is null and o.status in ('sent','on_way','partial') and o.expected_at ~ '^\\d{4}-\\d{2}-\\d{2}$'), '[]');
    end if;
    if bp_cal_ical(c, 'purchase', true) and coalesce((sh->>'schedules')::boolean, true) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'os-' || s.id || '-' || left(s.next_at, 10), 'title', 'طلب ' || s.supplier || ' المجدول',
          'date', left(s.next_at, 10), 'time', substr(s.next_at, 12, 5), 'minutes', 15, 'kind', 'order'))
        from order_schedules s where s.deleted_at is null and s.active and s.next_at is not null), '[]');
    end if;
    if bp_cal_ical(c, 'custorder', false) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'co-' || o.id, 'title', 'طلب عميل · ' || o.name || coalesce(' · ' || o.customer_name, ''),
          'date', left(o.expected_at, 10), 'kind', 'custorder'))
        from customer_orders o where o.deleted_at is null and o.status in ('requested','ordered','arrived','notified') and coalesce(o.expected_at, '') ~ '^\\d{4}-\\d{2}-\\d{2}'), '[]');
    end if;
    if bp_cal_ical(c, 'offer', false) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'of-' || p.id || '-' || (bp_offer_of(p.offer)->>'to'), 'title', 'ينتهي عرض ' || p.name,
          'date', bp_offer_of(p.offer)->>'to', 'kind', 'offer'))
        from products p where p.deleted_at is null and bp_offer_of(p.offer)->>'end' = 'date'
          and coalesce(bp_offer_of(p.offer)->>'to', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' and bp_offer_of(p.offer)->>'to' >= bp_add_days(today, -7)), '[]');
    end if;
    if bp_cal_ical(c, 'bday', false) then
      items := items || coalesce((select jsonb_agg(jsonb_build_object('uid', 'bd-' || k.id, 'title', '🎂 عيد ميلاد ' || k.name,
          'date', y::text || substr(k.extra::jsonb->>'birthday', 5), 'repeat', 'yearly', 'kind', 'bday'))
        from contacts k where k.deleted_at is null and k.extra ~ '^\\s*\\{' and coalesce(k.extra::jsonb->>'birthday', '') ~ '^\\d{4}-\\d{2}-\\d{2}$'
          and substr(k.extra::jsonb->>'birthday', 6) <> '02-29'), '[]');
    end if;
  end if;
  return jsonb_build_object('name', coalesce((select value from settings where key = 'shop_name'), 'Board Phone'), 'items', items);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_calendar_check(jsonb)','bp_calendar_cfg()','bp_calendar_ics(text)','bp_swap_peer()','bp_cal_ical(jsonb,text,boolean)',
                           'bp_avail_gate(uuid,text,text,calendar_events)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  grant execute on function bp_calendar_ics(text) to service_role;
  foreach f in array array['bp_roster_request(jsonb)','bp_roster_decide(jsonb)','bp_roster_week(jsonb)','bp_roster_mine(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
