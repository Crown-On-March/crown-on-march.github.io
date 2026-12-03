const e=`-- 0015: Board Phone POS 1.8 — the staff roster (docs/spec-1.8.md): who works which shift on which date, published to
-- the staff, swap / leave requests, clock-ins outside the roster that the owner approves or declines, and the
-- attendance taking the shift (lateness, automatic clock-out) from the published roster.
--
-- Run after 0014_v17_invoice_links.sql. Re-runnable: only \`create ... if not exists\`, \`create or replace\`, constraints
-- added inside \`if not exists\` blocks and grants. It never removes a table, a column, a row or a function, so 1.3 – 1.7
-- apps keep working against it. (0010's grant loop revokes every bp_* function it does not list: if 0010 is ever run
-- again, run 0011 – 0014 and then this file after it.)
--
--   * roster: one row per cell (date, shift, person), id = bp_uuid5('roster:<date>:<shift>:<user>') as on the PC.
--     status = the planner's view (planned | extra | removed | declined), pub = what the staff and the attendance see
--     (NULL until published). roster_requests: swap (give my shift to a colleague) / leave, pending until decided.
--   * the shifts (times, min_staff, days, break_min) and each person's weekly_hours / rest_day stay in the
--     attendance_settings setting (roster_staff, overtime_in_reports, off_roster_approval, reminder_before_min).
--   * bp_att_pick_shift reads the published roster first (as electron/attendance.js pickShift).
--   * RPCs bp_roster_* (the same objects as electron/roster.js).
--   * permissions: area roster (view / edit); the supervisor preset gets view + edit.
--   * 1.8.1: categories.parent_id / icon (category > brand / company on the sale screen); bp_categories_sort / _delete.
--   * bp_me reports sync_rules 15: a 1.8 PC holds its roster rows until it sees 15.

-- ============================================================================ tables
create table if not exists roster (
  id uuid primary key,
  work_date text not null,
  shift_id text not null,
  user_id uuid not null,
  user_name text,
  status text not null default 'planned',
  pub text,
  note text,
  created_by uuid, updated_by uuid, published_at text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists roster_requests (
  id uuid primary key,
  kind text not null,
  user_id uuid not null,
  user_name text,
  work_date text not null,
  shift_id text,
  other_user_id uuid, other_user_name text,
  reason text,
  status text not null default 'pending',
  decided_by uuid, decided_by_name text, decided_at text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'roster_status_ok') then
    alter table roster add constraint roster_status_ok check (status in ('planned','extra','removed','declined'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'roster_pub_ok') then
    alter table roster add constraint roster_pub_ok check (pub is null or pub in ('planned','extra','declined'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'roster_date_ok') then
    alter table roster add constraint roster_date_ok check (work_date ~ '^\\d{4}-\\d{2}-\\d{2}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'roster_requests_kind_ok') then
    alter table roster_requests add constraint roster_requests_kind_ok check (kind in ('swap','leave'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'roster_requests_status_ok') then
    alter table roster_requests add constraint roster_requests_status_ok check (status in ('pending','approved','rejected','cancelled'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'roster_requests_date_ok') then
    alter table roster_requests add constraint roster_requests_date_ok check (work_date ~ '^\\d{4}-\\d{2}-\\d{2}$');
  end if;
end $$;

create unique index if not exists roster_cell on roster(work_date, shift_id, user_id);
create index if not exists roster_user on roster(user_id, work_date);
create index if not exists roster_sync_xid on roster(sync_xid);
create index if not exists roster_requests_date on roster_requests(work_date);
create index if not exists roster_requests_sync_xid on roster_requests(sync_xid);

alter table roster enable row level security;
alter table roster_requests enable row level security;
revoke all on roster, roster_requests from anon, authenticated;
create or replace trigger roster_xid before update on roster for each row execute function bp_touch_xid();
create or replace trigger roster_requests_xid before update on roster_requests for each row execute function bp_touch_xid();

-- ============================================================================ permissions: area roster (view / edit)
create or replace function bp_perm_areas() returns text[] language sql immutable as
$$ select array['pos','sales','purchases','expenses','products','reports','notes','settings','vaults','close','customers','roster'] $$;

create or replace function bp_perm_unused(area text, action text) returns boolean language sql immutable as $$
  select (area = 'pos' and action = 'delete') or (area = 'reports' and action in ('add','edit','delete'))
      or (area = 'settings' and action in ('add','delete')) or (area = 'close' and action in ('edit','delete'))
      or (area = 'roster' and action in ('add','delete'))
$$;

-- shared/perms.json presets
create or replace function bp_perm_preset(name text) returns jsonb language plpgsql immutable set search_path = public as $$
begin
  return case name
    when 'cashier' then bp_perm_letters('{"pos":"vae","sales":"v","products":"v","notes":"va","close":"va","customers":"va"}',
      '{"max_discount_pct":0,"see_cost":false,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":false,"own_sales_only":true}')
    when 'supervisor' then bp_perm_letters('{"pos":"vae","sales":"vae","purchases":"va","expenses":"va","products":"vae","reports":"v","notes":"vaed","vaults":"va","close":"va","customers":"vae","roster":"ve"}',
      '{"max_discount_pct":10,"see_cost":false,"edit_price":false,"refund_limit":50000,"open_drawer":true,"export":false,"own_sales_only":false}')
    when 'accountant' then bp_perm_letters('{"sales":"v","purchases":"vae","expenses":"vaed","products":"v","reports":"v","notes":"va","settings":"v","vaults":"v","close":"v","customers":"v"}',
      '{"max_discount_pct":0,"see_cost":true,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":true,"own_sales_only":false}')
    when 'owner' then bp_perm_letters('{"pos":"vaed","sales":"vaed","purchases":"vaed","expenses":"vaed","products":"vaed","reports":"vaed","notes":"vaed","settings":"vaed","vaults":"vaed","close":"vaed","customers":"vaed","roster":"vaed"}',
      '{"max_discount_pct":100,"see_cost":true,"edit_price":true,"refund_limit":0,"open_drawer":true,"export":true,"own_sales_only":false,"vault_match":true,"vault_move_sale":true,"vault_transfer":true,"export_customers":true}')
    when 'none' then bp_perms_normalize('{}')
    else bp_raise_jsonb('INVALID_PERMS') end;
end $$;

-- staff on a preset get the preset's roster cell; everyone gets the new cell (false)
update staff_access sa set
  perms = bp_perms_normalize(jsonb_set(coalesce(sa.perms, '{}'::jsonb), '{areas}',
            coalesce(sa.perms->'areas', '{}'::jsonb)
            || case when sa.preset in ('cashier','supervisor','accountant')
                    then jsonb_build_object('roster', bp_perm_preset(sa.preset)->'areas'->'roster')
                    else '{}'::jsonb end)),
  updated_at = now()
where sa.perms ? 'areas' and sa.role = 'staff' and not (sa.perms->'areas' ? 'roster');

-- ============================================================================ helpers
create or replace function bp_roster_view() returns boolean language sql stable security definer set search_path = public as
$$ select bp_can('roster', 'view') $$;
create or replace function bp_roster_edit() returns boolean language sql stable security definer set search_path = public as
$$ select bp_can('roster', 'edit') $$;
create or replace function bp_roster_date(d text) returns text language plpgsql immutable as $$
begin
  if d is null or d !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  return d;
end $$;
create or replace function bp_add_days(d text, n int) returns text language sql immutable as
$$ select to_char(d::date + n, 'YYYY-MM-DD') $$;

-- the shifts of attendance_settings with the 1.8 fields filled in (as electron/roster.js cfg)
create or replace function bp_roster_shifts() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', x->>'id', 'name_ar', coalesce(x->>'name_ar', x->>'id'), 'name_en', coalesce(x->>'name_en', x->>'name_ar', x->>'id'),
           'start', coalesce(x->>'start', '09:00'), 'end', coalesce(x->>'end', '17:00'),
           'min_staff', greatest(0, coalesce(round(nullif(x->>'min_staff', '')::numeric), 1)),
           'days', case when jsonb_typeof(x->'days') = 'array' and jsonb_array_length(x->'days') > 0 then x->'days' else '[0,1,2,3,4,5,6]'::jsonb end,
           'break_min', case when coalesce(x->>'break_min', '') = '' then null else round((x->>'break_min')::numeric) end)), '[]')
    from jsonb_array_elements(case when jsonb_typeof(bp_att_cfg()->'shifts') = 'array' then bp_att_cfg()->'shifts' else '[]' end) x
   where coalesce(x->>'id', '') <> ''
$$;
-- minutes of each shift (an end before the start runs past midnight; the break is taken off from 4 h)
create or replace function bp_roster_minutes() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s jsonb; len int; br int; out jsonb := '{}'; cfg jsonb := bp_att_cfg();
begin
  for s in select * from jsonb_array_elements(bp_roster_shifts()) loop
    len := coalesce(bp_hhmm_min(s->>'end'), 0) - coalesce(bp_hhmm_min(s->>'start'), 0);
    if len <= 0 then len := len + 1440; end if;
    br := coalesce((s->>'break_min')::int, round(coalesce(nullif(cfg->>'break_min', '')::numeric, 0))::int);
    out := out || jsonb_build_object(s->>'id', case when len >= 240 then greatest(0, len - br) else len end);
  end loop;
  return out;
end $$;
create or replace function bp_roster_people() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('user_id', id, 'name', display_name, 'role', role)
                            order by case role when 'owner' then 0 else 1 end, display_name), '[]')
    from staff_access where deleted_at is null and role in ('owner','staff') and coalesce(active, 1) <> 0
$$;
create or replace function bp_roster_name(uid uuid) returns text language sql stable security definer set search_path = public as
$$ select display_name from staff_access where id = uid $$;

-- a cell: insert or update (restores a deleted row). p_pub null with keep_pub = true keeps the published state.
create or replace function bp_roster_write(d text, sid text, uid uuid, st text, p_pub text, keep_pub boolean, p_note text) returns roster
language plpgsql security definer set search_path = public as $$
declare rid uuid := bp_uuid5('roster:' || d || ':' || sid || ':' || uid::text); r roster; nm text := bp_roster_name(uid);
begin
  insert into roster(id, work_date, shift_id, user_id, user_name, status, pub, note, created_by, updated_by, published_at)
  values (rid, d, sid, uid, nm, st, p_pub, p_note, auth.uid(), auth.uid(), case when p_pub is not null then bp_now_local() end)
  on conflict (id) do update set
    status = excluded.status,
    pub = case when keep_pub then roster.pub else excluded.pub end,
    note = coalesce(excluded.note, roster.note),
    user_name = coalesce(excluded.user_name, roster.user_name),
    updated_by = auth.uid(), deleted_at = null,
    published_at = case when not keep_pub and excluded.pub is distinct from roster.pub then bp_now_local() else roster.published_at end,
    updated_at = greatest(now(), roster.updated_at + interval '1 millisecond')
  returning * into r;
  return r;
end $$;
-- take a person off a cell: never published -> gone; published -> 'removed' until the next publish (p_now: at once)
create or replace function bp_roster_clear(rid uuid, p_now boolean) returns roster
language plpgsql security definer set search_path = public as $$
declare r roster;
begin
  select * into r from roster where id = rid and deleted_at is null;
  if r.id is null then return null; end if;
  if r.pub is null or p_now then
    update roster set status = case when r.pub is not null then 'removed' else status end, pub = null, deleted_at = now(),
                      updated_by = auth.uid(), updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = rid returning * into r;
  else
    update roster set status = 'removed', updated_by = auth.uid(), updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = rid returning * into r;
  end if;
  return r;
end $$;

-- ============================================================================ attendance: the published roster gives the shift
-- the shifts the published roster gives a person on the work date of now_l (planned or approved extra), the one whose
-- window holds the time (else the nearest start) among them; without a roster cell: as in 0012
create or replace function bp_att_pick_shift(cfg jsonb, uid uuid, now_l text) returns text
language plpgsql stable security definer set search_path = public as $$
declare sh text; mins int := bp_hhmm_min(substr(now_l, 12, 5)); ids text[];
  shifts jsonb := case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end;
begin
  select array_agg(shift_id order by shift_id) into ids from roster
   where user_id = uid and work_date = bp_att_work_date(cfg, now_l) and deleted_at is null and pub in ('planned','extra');
  if ids is not null then
    shifts := coalesce((select jsonb_agg(x) from jsonb_array_elements(shifts) x where x->>'id' = any(ids)), '[]');
    if jsonb_array_length(shifts) = 0 then return ids[1]; end if;
  else
    sh := (select x->>'id' from jsonb_array_elements(shifts) x where jsonb_typeof(x->'staff') = 'array' and (x->'staff') ? uid::text limit 1);
    if sh is not null then return sh; end if;
  end if;
  return (select x->>'id' from jsonb_array_elements(shifts) x
           where bp_hhmm_min(x->>'start') is not null
           order by case when (((mins - (bp_hhmm_min(x->>'start') - 60)) % 1440) + 1440) % 1440
                              < coalesce(nullif((((coalesce(bp_hhmm_min(x->>'end'), bp_hhmm_min(x->>'start') + 480) - (bp_hhmm_min(x->>'start') - 60)) % 1440) + 1440) % 1440, 0), 1440)
                         then 0 else 1 end,
                    least(abs(bp_hhmm_min(x->>'start') - mins), 1440 - abs(bp_hhmm_min(x->>'start') - mins)) limit 1);
end $$;

-- ============================================================================ RPCs (electron/roster.js)
-- {from} -> the week of 7 days from it. Planners (roster.view) get every row and request; the others the published rows
-- and their own requests.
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
     and (v or q.user_id = auth.uid());
  return jsonb_build_object('from', f, 'to', t,
    'dates', (select jsonb_agg(bp_add_days(f, i) order by i) from generate_series(0, 6) i),
    'shifts', bp_roster_shifts(), 'staff', coalesce(bp_att_cfg()->'roster_staff', '{}'),
    'overtime_in_reports', coalesce((bp_att_cfg()->>'overtime_in_reports')::boolean, false),
    'people', bp_roster_people(), 'rows', rows_, 'requests', reqs, 'drafts', case when v then drafts else 0 end,
    'can_edit', bp_roster_edit(), 'can_view', v, 'minutes', bp_roster_minutes());
end $$;

-- {from} -> my published shifts for 14 days, my requests, the next shift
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
                   from (select * from roster_requests where user_id = auth.uid() and deleted_at is null order by created_at desc limit 20) q),
    'reminder_before_min', coalesce(nullif(cfg->>'reminder_before_min', '')::numeric, 60), 'people', bp_roster_people());
end $$;

-- {date} -> the published rows and every punch of the date (planners)
create or replace function bp_roster_today(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare d text := bp_roster_date(coalesce(nullif(a->>'date', ''), bp_today()));
begin
  if not bp_roster_view() then perform bp_raise('FORBIDDEN'); end if;
  return jsonb_build_object('date', d,
    'rows', (select coalesce(jsonb_agg(to_jsonb(r) - 'sync_xid' order by r.shift_id), '[]') from roster r
              where r.deleted_at is null and r.work_date = d and r.pub is not null),
    'punches', (select coalesce(jsonb_agg(to_jsonb(x) - 'sync_xid' order by x.local_at), '[]') from attendance x
                 where x.deleted_at is null and x.work_date = d),
    'shifts', bp_roster_shifts(), 'people', bp_roster_people(), 'can_edit', bp_roster_edit());
end $$;

-- {work_date, shift_id, user_id, on, note?}
create or replace function bp_roster_set(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d text := bp_roster_date(a->>'work_date'); sid text := a->>'shift_id'; uid uuid := bp_uuid_or_null(a->>'user_id'); old roster; r roster;
begin
  if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
  if not exists (select 1 from jsonb_array_elements(bp_roster_shifts()) x where x->>'id' = sid) then perform bp_raise('NOT_FOUND'); end if;
  if uid is null or not exists (select 1 from staff_access where id = uid and deleted_at is null) then perform bp_raise('NOT_FOUND'); end if;
  if (a->>'on') = 'false' then
    r := bp_roster_clear(bp_uuid5('roster:' || d || ':' || sid || ':' || uid::text), false);
    return case when r.id is null then null else to_jsonb(r) - 'sync_xid' end;
  end if;
  select * into old from roster where id = bp_uuid5('roster:' || d || ':' || sid || ':' || uid::text);
  r := bp_roster_write(d, sid, uid, case when old.id is not null and old.deleted_at is null and old.status = 'extra' then 'extra' else 'planned' end,
                       null, true, nullif(trim(coalesce(a->>'note', '')), ''));
  return to_jsonb(r) - 'sync_xid';
end $$;

-- {from, to?}: the planner's view becomes the staff's view for these dates
create or replace function bp_roster_publish(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f text := bp_roster_date(a->>'from'); t text := bp_roster_date(coalesce(nullif(a->>'to', ''), bp_add_days(a->>'from', 6))); r roster; n int := 0;
begin
  if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
  for r in select * from roster where deleted_at is null and work_date between f and t loop
    if r.status = 'removed' then perform bp_roster_clear(r.id, true); n := n + 1; continue; end if;
    if r.pub is not distinct from r.status then continue; end if;
    perform bp_roster_write(r.work_date, r.shift_id, r.user_id, r.status, r.status, false, null);
    n := n + 1;
  end loop;
  perform bp_log('roster.publish', 'attendance', 'roster', null, f || ' → ' || t, jsonb_build_object('from', f, 'to', t, 'changes', n));
  return jsonb_build_object('changes', n) || bp_roster_week(jsonb_build_object('from', f));
end $$;

-- {from, source?}: the planned rows of the week at source (default: the week before) copied as a draft
create or replace function bp_roster_copy_week(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f text := bp_roster_date(a->>'from'); src text; r roster; d text; ex roster; n int := 0;
begin
  if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
  src := bp_roster_date(coalesce(nullif(a->>'source', ''), bp_add_days(f, -7)));
  for r in select * from roster where deleted_at is null and work_date between src and bp_add_days(src, 6) and status in ('planned','extra') loop
    if not exists (select 1 from jsonb_array_elements(bp_roster_shifts()) x where x->>'id' = r.shift_id) then continue; end if;
    d := bp_add_days(f, (r.work_date::date - src::date));
    select * into ex from roster where id = bp_uuid5('roster:' || d || ':' || r.shift_id || ':' || r.user_id::text) and deleted_at is null;
    if ex.id is not null and ex.status <> 'removed' then continue; end if;
    perform bp_roster_write(d, r.shift_id, r.user_id, 'planned', null, true, null);
    n := n + 1;
  end loop;
  return jsonb_build_object('copied', n) || bp_roster_week(jsonb_build_object('from', f));
end $$;

-- {kind: swap | leave, work_date, shift_id?, other_user_id? (swap), reason?}: for oneself
create or replace function bp_roster_request(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text := a->>'kind'; d text := bp_roster_date(a->>'work_date'); sid text := nullif(a->>'shift_id', ''); oth uuid; q roster_requests;
begin
  if auth.uid() is null or bp_role() not in ('owner','staff') then perform bp_raise('FORBIDDEN'); end if;
  if k is null or k not in ('swap','leave') then perform bp_raise('INVALID_INPUT'); end if;
  if d < bp_today() then perform bp_raise('INVALID_INPUT'); end if;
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
  values (gen_random_uuid(), k, auth.uid(), coalesce(bp_roster_name(auth.uid()), bp_actor_name()), d, sid, oth, bp_roster_name(oth),
          left(nullif(trim(coalesce(a->>'reason', '')), ''), 300), 'pending')
  returning * into q;
  perform bp_log('roster.' || k, 'attendance', 'roster_request', q.id::text, d, jsonb_build_object('shift_id', sid, 'other_user_id', oth));
  return to_jsonb(q) - 'sync_xid';
end $$;

-- {id, approve} (planners) or {id, cancel: true} (the person, while pending)
create or replace function bp_roster_decide(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare q roster_requests; st text; x roster;
begin
  select * into q from roster_requests where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if q.id is null then perform bp_raise('NOT_FOUND'); end if;
  if q.status <> 'pending' then perform bp_raise('ALREADY_DECIDED'); end if;
  if (a->>'cancel') = 'true' then
    if not (q.user_id = auth.uid() or bp_roster_edit()) then perform bp_raise('FORBIDDEN'); end if;
    st := 'cancelled';
  else
    if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
    st := case when (a->>'approve') = 'true' then 'approved' else 'rejected' end;
  end if;
  if st = 'approved' then
    if q.kind = 'swap' then
      perform bp_roster_clear(bp_uuid5('roster:' || q.work_date || ':' || q.shift_id || ':' || q.user_id::text), true);
      perform bp_roster_write(q.work_date, q.shift_id, q.other_user_id, 'planned', 'planned', false, null);
    else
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

-- a clock-in outside the roster: {user_id, work_date, shift_id, approve}: extra (published at once) or declined
create or replace function bp_roster_off_roster(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d text := bp_roster_date(a->>'work_date'); sid text := a->>'shift_id'; uid uuid := bp_uuid_or_null(a->>'user_id'); st text; r roster;
begin
  if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
  if not exists (select 1 from jsonb_array_elements(bp_roster_shifts()) x where x->>'id' = sid) then perform bp_raise('NOT_FOUND'); end if;
  if uid is null or bp_roster_name(uid) is null then perform bp_raise('NOT_FOUND'); end if;
  st := case when (a->>'approve') = 'true' then 'extra' else 'declined' end;
  r := bp_roster_write(d, sid, uid, st, st, false, null);
  perform bp_log(case when st = 'extra' then 'roster.extra' else 'roster.decline' end, 'attendance', 'roster', r.id::text, r.user_name,
                 jsonb_build_object('work_date', d, 'shift_id', sid));
  return to_jsonb(r) - 'sync_xid';
end $$;

-- ============================================================================ me: sync_rules 15
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 15,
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

-- ============================================================================ 1.8.1: categories > brands (two levels)
alter table categories add column if not exists parent_id uuid;
alter table categories add column if not exists icon text;
create index if not exists categories_parent on categories(parent_id);

-- {id?, name_ar, name_en?, color?, parent_id?, icon?}: a parent must be a top-level category; one with brands stays on top
create or replace function bp_categories_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); pid uuid := bp_uuid_or_null(a->>'parent_id'); par categories;
  ic text := left(nullif(a->>'icon', ''), 16);
begin
  perform bp_need('products', 'edit');
  if coalesce(a->>'name_ar','') = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if pid is not null then
    select * into par from categories where id = pid and deleted_at is null;
    if par.id is null or par.parent_id is not null or par.id = cid then perform bp_raise('INVALID_INPUT'); end if;
    if cid is not null and exists (select 1 from categories where parent_id = cid and deleted_at is null) then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if cid is not null then
    update categories set name_ar = a->>'name_ar', name_en = coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      color = coalesce(nullif(a->>'color',''), '#2F55D4'), parent_id = pid, icon = ic, updated_at = now() where id = cid;
  else
    cid := gen_random_uuid();
    insert into categories(id,name_ar,name_en,color,sort,parent_id,icon) values (cid, a->>'name_ar', coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      coalesce(nullif(a->>'color',''), '#2F55D4'), (select coalesce(max(sort),0)+1 from categories), pid, ic);
  end if;
  perform bp_log('category.save', 'settings', 'category', cid::text, a->>'name_ar', jsonb_build_object('new', a->>'id' is null, 'parent_id', pid));
  return to_jsonb(cid);
end $$;

-- {ids: [...]} in the order shown on the sale screen
create or replace function bp_categories_sort(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i int := 0; x text;
begin
  perform bp_need('products', 'edit');
  for x in select jsonb_array_elements_text(coalesce(a->'ids', '[]')) loop
    update categories set sort = i, updated_at = now() where id = bp_uuid_or_null(x) and deleted_at is null and sort is distinct from i;
    i := i + 1;
  end loop;
  return bp_categories_list('{}');
end $$;

-- {id}: removes an empty category (no products, no brands)
create or replace function bp_categories_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c categories;
begin
  perform bp_need('products', 'edit');
  select * into c from categories where id = bp_uuid_or_null(a->>'id') and deleted_at is null;
  if c.id is null then perform bp_raise('NOT_FOUND'); end if;
  if exists (select 1 from products where category_id = c.id and deleted_at is null)
     or exists (select 1 from categories where parent_id = c.id and deleted_at is null) then perform bp_raise('CATEGORY_NOT_EMPTY'); end if;
  update categories set deleted_at = now(), updated_at = now() where id = c.id;
  perform bp_log('category.delete', 'settings', 'category', c.id::text, c.name_ar, '{}');
  return to_jsonb(true);
end $$;

-- ============================================================================ sync: + roster, roster_requests (appended last)
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices','vaults','vault_moves','sale_vaults','day_closes','roster','roster_requests'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator']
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
    when 'vaults'             then array['id','name','kind','ref_no','counted','staff_visible','is_default','sort','active','color','created_by','updated_by','created_at','updated_at','deleted_at']
    when 'vault_moves'        then array['id','vault_id','amount','kind','ref_id','ref_label','reason','moved_at','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'sale_vaults'        then array['id','sale_id','vault_id','method','amount','created_at','updated_at','deleted_at']
    when 'day_closes'         then array['id','close_date','status','counts','keep','deposit','report','note','saved_by','saved_by_name','approved_by','approved_by_name','approved_at','created_at','updated_at','deleted_at']
    when 'roster'             then array['id','work_date','shift_id','user_id','user_name','status','pub','note','created_by','updated_by','published_at','created_at','updated_at','deleted_at']
    when 'roster_requests'    then array['id','kind','user_id','user_name','work_date','shift_id','other_user_id','other_user_name','reason','status','decided_by','decided_by_name','decided_at','created_at','updated_at','deleted_at']
  end $$;

-- bp_sync_push: as in 0011, plus
--  * attendance: a new punch as before (this PC's own, source pc); a punch the cloud already has takes only the
--    1.5 changes (undo, review, edit: local_at, method, needs_review, reviewed_by, reviewed_at, last_activity_at,
--    edit_reason, deleted_at) when newer (updated_at), whichever device made it (the owner reviews web punches on the PC)
--  * devices: last writer wins (name, type, blocked; the PC's own row with its last user)
-- and 1.6 (0013):
--  * products.operator; vaults last writer wins (the default vault stays the default)
--  * vault_moves, sale_vaults: inserted once (append-only). A split row of a web (W) sale is the cloud's own.
--  * day_closes: last writer wins while a draft; an approved close from the PC wins over a draft; an approved close
--    in the cloud never changes (its updated_at is moved on, so the PC takes it back)
-- and 1.8 (0015):
--  * categories.parent_id, categories.icon (1.8.1: categories > brands)
--  * roster, roster_requests: last writer wins (updated_at). People ids the cloud may not know become null; a row
--    without a person (user_id) is rejected.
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
                                 when 'approvals' then array['details'] when 'activity_log' then array['details']
                                 when 'day_closes' then array['counts'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        if (r->c) is null or jsonb_typeof(r->c) = 'null' then r := r || jsonb_build_object(c, '{}'::jsonb); end if;
      end loop;
      if t = 'day_closes' then
        foreach c in array array['deposit','report'] loop
          if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        end loop;
      end if;
      -- booleans the PC keeps as 0 / 1
      foreach c in array case t when 'attendance' then array['needs_review'] when 'devices' then array['blocked']
                                when 'vaults' then array['counted','staff_visible','is_default','active'] else array[]::text[] end loop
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
      -- 1.6: ids of people the PC may not know as cloud users
      foreach c in array case t when 'vaults' then array['created_by','updated_by'] when 'vault_moves' then array['created_by']
                                when 'day_closes' then array['saved_by','approved_by']
                                when 'categories' then array['parent_id']
                                when 'roster' then array['created_by','updated_by','user_id']
                                when 'roster_requests' then array['decided_by','user_id','other_user_id'] else array[]::text[] end loop
        r := r || jsonb_build_object(c, bp_uuid_or_null(r->>c));
      end loop;
      if t in ('roster','roster_requests') and (r->>'user_id') is null then perform bp_raise('BAD_ROW'); end if;
      if t = 'vaults' then
        r := r || jsonb_build_object('kind', case when r->>'kind' in ('cash','bank','wallet') then r->>'kind' else 'cash' end,
                                     'is_default', exists (select 1 from vaults x where x.id = bp_uuid_or_null(r->>'id') and x.is_default));
      end if;
      if t = 'sale_vaults' and exists (select 1 from sales x where x.id = bp_uuid_or_null(r->>'sale_id') and x.device_code = 'W') then
        perform bp_raise('RESERVED_SERIES');
      end if;
      if t = 'products' and coalesce(r->>'operator', '') = '' then r := r || '{"operator":null}'; end if;
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', x), ',') from unnest(cols) x);

      if t in ('sale_items','stock_moves','purchase_items','adjustments','adjustment_items','sale_edits','attendance','activity_log','vault_moves','sale_vaults') then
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
      elsif t = 'day_closes' then
        if exists (select 1 from day_closes x where x.close_date = r->>'close_date' and x.id <> bp_uuid_or_null(r->>'id')) then
          perform bp_raise('DUPLICATE');
        end if;
        if exists (select 1 from day_closes x where x.id = bp_uuid_or_null(r->>'id') and x.status = 'approved') then
          update day_closes x set updated_at = greatest(now(), (r->>'updated_at')::timestamptz + interval '1 millisecond')
           where x.id = bp_uuid_or_null(r->>'id') and x.updated_at <= (r->>'updated_at')::timestamptz;
        else
          setlist := (select string_agg(format('%I = excluded.%I', x, x), ',') from unnest(cols) x where x not in ('id','created_at'));
          execute format('insert into day_closes (%s) select %s from jsonb_populate_record(null::day_closes, $1) on conflict (id) do update set %s
                            where excluded.updated_at > day_closes.updated_at or (excluded.status = ''approved'' and day_closes.status = ''draft'')',
                         collist, collist, setlist) using r;
        end if;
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
-- the grants earlier files gave them (create or replace keeps privileges); they are stated again for clarity.
do $$ declare f text; begin
  foreach f in array array['bp_perm_areas()','bp_perm_unused(text, text)','bp_perm_preset(text)',
      'bp_roster_view()','bp_roster_edit()','bp_roster_date(text)','bp_add_days(text, integer)','bp_roster_shifts()',
      'bp_roster_minutes()','bp_roster_people()','bp_roster_name(uuid)','bp_roster_write(text, text, uuid, text, text, boolean, text)',
      'bp_roster_clear(uuid, boolean)','bp_att_pick_shift(jsonb, uuid, text)','bp_sync_tables()','bp_sync_cols(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_roster_week(jsonb)','bp_roster_mine(jsonb)','bp_roster_today(jsonb)','bp_roster_set(jsonb)',
      'bp_roster_publish(jsonb)','bp_roster_copy_week(jsonb)','bp_roster_request(jsonb)','bp_roster_decide(jsonb)',
      'bp_roster_off_roster(jsonb)','bp_me(jsonb)','bp_sync_push(jsonb)',
      'bp_categories_save(jsonb)','bp_categories_sort(jsonb)','bp_categories_delete(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
