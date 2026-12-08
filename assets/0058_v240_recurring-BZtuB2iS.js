const e=`-- 2.4: recurring expenses and notifications (approved previews recurring-expenses-previews 1-5, 2026-12-04).
--   * expense_series (the plan) and expense_runs (what happened to one payment: paid / skipped / moved / snoozed),
--     synced with the PCs (last writer wins). The dates of a series are worked out by shared/recurring.mjs in the
--     app (web and PC); the cloud keeps the rows, checks them, and records the expense of a payment.
--     A run's id is md5(series id || '|' || planned date) as a uuid, the same on every device (recurring.runId).
--   * push_subscriptions: the phones / browsers of each person that receive notifications (Web Push), and
--     push_sent: what was already sent (the Edge Function notify-push runs every 5 minutes, see the end of this file).
--   * bp_prefs_notify: a person's own alert choices (user_prefs.prefs.notify, shared/notify.mjs checkMyNotify).
--   * sync: the two tables join the sync, bp_me sync_rules 25.
-- Needs 0056 (sync_rules 23) and 0057 customer orders (sync_rules 24) first.

-- ============================================================================ tables
create table if not exists expense_series (
  id uuid primary key, category_id uuid not null, amount bigint not null default 0 check (amount >= 0), variable integer not null default 0,
  payment_method text not null default 'cash' check (payment_method in ('cash','card','transfer')), description text check (length(description) <= 300),
  start_date text not null check (start_date ~ '^\\d{4}-\\d{2}-\\d{2}$'),
  freq text not null default 'monthly' check (freq in ('daily','weekly','monthly','yearly','custom')),
  every integer not null default 1 check (every between 1 and 365), unit text not null default 'month' check (unit in ('day','week','month','year')),
  weekdays text check (weekdays is null or weekdays ~ '^[0-6](,[0-6]){0,6}$'), month_last integer not null default 0,
  end_mode text not null default 'never' check (end_mode in ('never','date','count')), until text, count integer check (count is null or count between 1 and 1000),
  on_due text not null default 'remind' check (on_due in ('remind','auto')), remind_days integer not null default 1 check (remind_days in (0,1,2,3,7)),
  remind_time text, notify_to text not null default 'owners' check (notify_to in ('owners','me','all')),
  calendar integer not null default 1, paused integer not null default 0,
  created_by uuid, created_by_name text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create table if not exists expense_runs (
  id uuid primary key, series_id uuid not null, due text not null check (due ~ '^\\d{4}-\\d{2}-\\d{2}$'),
  status text not null check (status in ('paid','skipped','moved','snoozed')), expense_id uuid, amount bigint, date_to text, snooze_until text,
  auto integer not null default 0, by_id uuid, by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists expense_runs_series on expense_runs(series_id, due);
create table if not exists push_subscriptions (
  id uuid primary key default gen_random_uuid(), user_id uuid not null, endpoint text not null unique check (endpoint ~ '^https://'),
  p256dh text not null, auth text not null, label text, created_at timestamptz not null default now(), last_ok_at timestamptz, fails int not null default 0);
create index if not exists push_subscriptions_user on push_subscriptions(user_id);
create table if not exists push_sent (key text primary key, sent_at timestamptz not null default now());
do $$ declare t text; begin
  foreach t in array array['expense_series','expense_runs'] loop
    execute format('create index if not exists %I on %I(sync_xid)', t || '_sync_xid', t);
    execute format('create or replace trigger %I before update on %I for each row execute function bp_touch_xid()', t || '_xid', t);
  end loop;
  foreach t in array array['expense_series','expense_runs','push_subscriptions','push_sent'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

-- ============================================================================ settings (shared/recurring.mjs recurringSettings)
create or replace function bp_recurring_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'on', coalesce((bp_sale_rules()->'recurring'->>'on')::boolean, true),
    'who', coalesce(nullif(bp_sale_rules()->'recurring'->>'who', ''), 'expenses'),
    'on_due', coalesce(nullif(bp_sale_rules()->'recurring'->>'on_due', ''), 'remind'),
    'remind_days', coalesce((bp_sale_rules()->'recurring'->>'remind_days')::int, 1),
    'remind_time', coalesce(nullif(bp_sale_rules()->'recurring'->>'remind_time', ''), '09:00'))
$$;
-- kind 'view' | 'manage' | 'pay'
create or replace function bp_recurring_gate(kind text) returns text language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); c jsonb := bp_recurring_cfg();
begin
  if not (c->>'on')::boolean then perform bp_raise('RECURRING_OFF'); end if;
  if r = 'owner' then return r; end if;
  if kind = 'manage' and (c->>'who' = 'owner' or not bp_can('expenses', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  if kind = 'pay' and not bp_can('expenses', 'add') then perform bp_raise('FORBIDDEN'); end if;
  return r;
end $$;
create or replace function bp_recurring_sees_all() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or bp_can('expenses', 'view')
$$;
create or replace function bp_run_id(sid uuid, due text) returns uuid language sql immutable as $$
  select md5(sid::text || '|' || due)::uuid
$$;

-- ============================================================================ reads
-- the series (with their category) and all their runs; the app works out the dates (shared/recurring.mjs payments)
create or replace function bp_recurring_raw(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare al boolean; s jsonb; r jsonb;
begin
  perform bp_recurring_gate('view');
  al := bp_recurring_sees_all();
  select coalesce(jsonb_agg((to_jsonb(x) - 'sync_xid') || jsonb_build_object('cat_ar', c.name_ar, 'cat_en', c.name_en, 'cat_kind', c.kind, 'cat_color', c.color) order by x.created_at), '[]')
    into s from expense_series x left join expense_categories c on c.id = x.category_id
   where x.deleted_at is null and (al or x.created_by = auth.uid());
  select coalesce(jsonb_agg(to_jsonb(u) - 'sync_xid'), '[]') into r from expense_runs u
   where u.deleted_at is null and u.series_id in (select (e->>'id')::uuid from jsonb_array_elements(s) e);
  return jsonb_build_object('series', s, 'runs', r, 'today', bp_today(), 'now', bp_now_local());
end $$;

-- ============================================================================ writes
create or replace function bp_recurring_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_recurring_gate('manage'); c jsonb := bp_recurring_cfg(); sid uuid := bp_uuid_or_null(a->>'id'); old expense_series;
  v boolean := coalesce((a->>'variable')::boolean, false); amt bigint := coalesce(round(nullif(a->>'amount', '')::numeric), 0);
  f text := coalesce(a->>'freq', ''); em text := coalesce(nullif(a->>'end_mode', ''), 'never'); od text := coalesce(nullif(a->>'on_due', ''), c->>'on_due');
  ev int := case when f = 'custom' then coalesce((a->>'every')::int, 0) else 1 end;
  un text := case f when 'daily' then 'day' when 'weekly' then 'week' when 'monthly' then 'month' when 'yearly' then 'year' else coalesce(a->>'unit', '') end;
begin
  if sid is not null then
    select * into old from expense_series where id = sid and deleted_at is null;
    if old.id is not null and r <> 'owner' and old.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
  end if;
  if not exists (select 1 from expense_categories where id = bp_uuid_or_null(a->>'category_id') and deleted_at is null) then perform bp_raise('CATEGORY_REQUIRED'); end if;
  if coalesce(a->>'payment_method', '') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if not v and amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  if od = 'auto' and v then perform bp_raise('RECURRING_AUTO_VARIABLE'); end if;
  if coalesce(a->>'start_date', '') !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_DATE'); end if;
  if f not in ('daily','weekly','monthly','yearly','custom') or un not in ('day','week','month','year') or ev not between 1 and 365 then perform bp_raise('INVALID_INPUT'); end if;
  if em = 'date' and (coalesce(a->>'until', '') !~ '^\\d{4}-\\d{2}-\\d{2}$' or a->>'until' < a->>'start_date') then perform bp_raise('INVALID_DATE'); end if;
  if em = 'count' and coalesce((a->>'count')::int, 0) not between 1 and 1000 then perform bp_raise('INVALID_INPUT'); end if;
  if sid is null then sid := gen_random_uuid(); end if;
  insert into expense_series(id, category_id, amount, variable, payment_method, description, start_date, freq, every, unit, weekdays, month_last, end_mode, until, count,
                             on_due, remind_days, remind_time, notify_to, calendar, paused, created_by, created_by_name)
  values (sid, (a->>'category_id')::uuid, amt, case when v then 1 else 0 end, a->>'payment_method', left(nullif(trim(coalesce(a->>'description', '')), ''), 300),
          a->>'start_date', f, ev, un, case when f = 'custom' and un = 'week' then nullif(a->>'weekdays', '') end,
          case when coalesce((a->>'month_last')::boolean, false) then 1 else 0 end, em,
          case when em = 'date' then a->>'until' end, case when em = 'count' then (a->>'count')::int end,
          od, coalesce((a->>'remind_days')::int, (c->>'remind_days')::int), coalesce(nullif(a->>'remind_time', ''), c->>'remind_time'),
          coalesce(nullif(a->>'notify_to', ''), 'owners'), case when coalesce((a->>'calendar')::boolean, true) then 1 else 0 end, 0, auth.uid(), bp_me_name())
  on conflict (id) do update set category_id = excluded.category_id, amount = excluded.amount, variable = excluded.variable, payment_method = excluded.payment_method,
    description = excluded.description, start_date = excluded.start_date, freq = excluded.freq, every = excluded.every, unit = excluded.unit, weekdays = excluded.weekdays,
    month_last = excluded.month_last, end_mode = excluded.end_mode, until = excluded.until, count = excluded.count, on_due = excluded.on_due,
    remind_days = excluded.remind_days, remind_time = excluded.remind_time, notify_to = excluded.notify_to, calendar = excluded.calendar,
    deleted_at = null, updated_at = greatest(now(), expense_series.updated_at + interval '1 millisecond');
  perform bp_log(case when old.id is null then 'recurring.create' else 'recurring.update' end, 'expense', 'expense_series', sid::text,
    left(nullif(trim(coalesce(a->>'description', '')), ''), 300), jsonb_build_object('amount', amt, 'freq', f, 'start', a->>'start_date', 'end', em));
  return jsonb_build_object('id', sid);
end $$;

create or replace function bp_recurring_series_for(sid uuid, manage boolean) returns expense_series
language plpgsql stable security definer set search_path = public as $$
declare s expense_series;
begin
  select * into s from expense_series where id = sid and deleted_at is null;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if not bp_recurring_sees_all() and s.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
  if manage and bp_role() <> 'owner' and s.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
  return s;
end $$;

create or replace function bp_recurring_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s expense_series;
begin
  perform bp_recurring_gate('manage');
  s := bp_recurring_series_for(bp_uuid_or_null(coalesce(a->>'id', a #>> '{}')), true);
  update expense_series set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = s.id;
  perform bp_log('recurring.delete', 'expense', 'expense_series', s.id::text, s.description, jsonb_build_object('amount', s.amount));
  return '{"ok":true}';
end $$;

create or replace function bp_recurring_pause(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s expense_series; p boolean := coalesce((a->>'paused')::boolean, false);
begin
  perform bp_recurring_gate('manage');
  s := bp_recurring_series_for(bp_uuid_or_null(a->>'id'), true);
  update expense_series set paused = case when p then 1 else 0 end, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = s.id;
  perform bp_log(case when p then 'recurring.pause' else 'recurring.resume' end, 'expense', 'expense_series', s.id::text, s.description, '{}');
  return jsonb_build_object('ok', true, 'paused', p);
end $$;

-- a payment date of a series: one of its planned dates (the same rule as shared/recurring.mjs plannedDates)
create or replace function bp_recurring_due_ok(s expense_series, due text) returns void language plpgsql immutable set search_path = public as $$
#variable_conflict use_variable
declare d date; st date; un text; ev int; k int; dim int; wd int[]; ok boolean := false;
begin
  if coalesce(due, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' or due < s.start_date or (s.end_mode = 'date' and due > s.until) then perform bp_raise('NOT_FOUND'); end if;
  d := due::date; st := s.start_date::date;
  un := case s.freq when 'daily' then 'day' when 'weekly' then 'week' when 'monthly' then 'month' when 'yearly' then 'year' else s.unit end;
  ev := case when s.freq = 'custom' then greatest(1, s.every) else 1 end;
  if un = 'week' and coalesce(s.weekdays, '') <> '' then
    wd := string_to_array(s.weekdays, ',')::int[];
    k := ((d - extract(dow from d)::int) - (st - extract(dow from st)::int)) / 7;
    ok := extract(dow from d)::int = any(wd) and k % ev = 0;
    k := null; -- the count of a weekdays series is checked by the app
  elsif un in ('day', 'week') then
    ok := (d - st) % (ev * case when un = 'week' then 7 else 1 end) = 0;
    k := (d - st) / (ev * case when un = 'week' then 7 else 1 end);
  else
    k := (extract(year from d)::int * 12 + extract(month from d)::int) - (extract(year from st)::int * 12 + extract(month from st)::int);
    dim := extract(day from (date_trunc('month', d) + interval '1 month - 1 day'))::int;
    ok := k % (ev * case when un = 'year' then 12 else 1 end) = 0
          and extract(day from d)::int = case when s.month_last <> 0 then dim else least(extract(day from st)::int, dim) end;
    k := k / (ev * case when un = 'year' then 12 else 1 end);
  end if;
  if not ok or (s.end_mode = 'count' and k is not null and k + 1 > s.count) then perform bp_raise('NOT_FOUND'); end if;
end $$;

create or replace function bp_recurring_put_run(s expense_series, due text, st text, eid uuid, amt bigint, dto text, snz text, au boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
#variable_conflict use_variable
declare rid uuid := bp_run_id(s.id, due); old expense_runs; x expense_runs;
begin
  select * into old from expense_runs where id = rid;
  if old.id is not null and old.deleted_at is null and old.status = 'paid' and st <> 'paid' then perform bp_raise('RECURRING_PAID'); end if;
  insert into expense_runs(id, series_id, due, status, expense_id, amount, date_to, snooze_until, auto, by_id, by_name)
  values (rid, s.id, due, st, eid, amt, dto, snz, case when au then 1 else 0 end, auth.uid(), bp_me_name())
  on conflict (id) do update set status = excluded.status, expense_id = excluded.expense_id, amount = excluded.amount, date_to = excluded.date_to,
    snooze_until = excluded.snooze_until, auto = excluded.auto, by_id = excluded.by_id, by_name = excluded.by_name, deleted_at = null,
    updated_at = greatest(now(), expense_runs.updated_at + interval '1 millisecond')
  returning * into x;
  return to_jsonb(x) - 'sync_xid';
end $$;

-- «Paid»: records the expense and marks the payment paid. auto: an auto series' payment whose day came (anyone signed in
-- may record it: the owner chose it when making the series).
create or replace function bp_recurring_pay(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
#variable_conflict use_variable
declare au boolean := coalesce((a->>'auto')::boolean, false); s expense_series; due text := a->>'due'; old expense_runs;
  amt bigint; eid uuid := gen_random_uuid(); dt text; pm text; run jsonb;
begin
  if au then perform bp_require(array['owner','staff']); if not (bp_recurring_cfg()->>'on')::boolean then perform bp_raise('RECURRING_OFF'); end if;
  else perform bp_recurring_gate('pay'); end if;
  select * into s from expense_series where id = bp_uuid_or_null(a->>'series_id') and deleted_at is null;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if not au and not bp_recurring_sees_all() and s.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
  perform bp_recurring_due_ok(s, due);
  if au and (s.on_due <> 'auto' or s.variable <> 0 or s.paused <> 0 or due > bp_today()) then perform bp_raise('FORBIDDEN'); end if;
  select * into old from expense_runs where id = bp_run_id(s.id, due) and deleted_at is null;
  if old.status = 'paid' then
    if au then return jsonb_build_object('ok', true, 'already', true); end if;
    perform bp_raise('RECURRING_PAID');
  end if;
  if au and old.id is not null then return jsonb_build_object('ok', true, 'already', true); end if;
  amt := coalesce(round(nullif(a->>'amount', '')::numeric), old.amount, s.amount);
  if amt is null or amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  pm := coalesce(nullif(a->>'payment_method', ''), s.payment_method);
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  dt := case when coalesce(a->>'date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'date' else bp_today() end;
  if au then dt := coalesce(old.date_to, due); end if;
  insert into expenses(id, category_id, amount, description, payment_method, attachment, spent_at, created_by)
  values (eid, s.category_id, amt, coalesce(left(nullif(trim(coalesce(a->>'description', '')), ''), 300), s.description), pm, nullif(a->>'attachment', ''),
          dt || ' ' || substr(bp_now_local(), 12), case when au then coalesce(s.created_by, auth.uid()) else auth.uid() end);
  run := bp_recurring_put_run(s, due, 'paid', eid, case when amt <> s.amount then amt end, old.date_to, null, au);
  perform bp_log(case when au then 'recurring.auto' else 'recurring.pay' end, 'expense', 'expense_series', s.id::text, s.description,
    jsonb_build_object('due', due, 'amount', amt, 'expense_id', eid));
  return jsonb_build_object('ok', true, 'expense_id', eid, 'run', run);
end $$;

-- skip / move / snooze / undo one payment
create or replace function bp_recurring_act(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
#variable_conflict use_variable
declare s expense_series; due text := a->>'due'; k text := coalesce(a->>'kind', ''); cur expense_runs; run jsonb; m int;
begin
  perform bp_recurring_gate('pay');
  s := bp_recurring_series_for(bp_uuid_or_null(a->>'series_id'), false);
  perform bp_recurring_due_ok(s, due);
  select * into cur from expense_runs where id = bp_run_id(s.id, due) and deleted_at is null;
  if k = 'skip' then run := bp_recurring_put_run(s, due, 'skipped', null, null, null, null, false);
  elsif k = 'move' then
    if coalesce(a->>'date_to', '') !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_DATE'); end if;
    run := bp_recurring_put_run(s, due, 'moved', null, case when coalesce((a->>'amount')::bigint, 0) > 0 then (a->>'amount')::bigint end, a->>'date_to', null, false);
  elsif k = 'snooze' then
    m := case when coalesce((a->>'minutes')::int, 60) in (60, 180, 1440) then coalesce((a->>'minutes')::int, 60) else 60 end;
    run := bp_recurring_put_run(s, due, case when cur.status = 'moved' then 'moved' else 'snoozed' end, null, cur.amount, cur.date_to,
      to_char((now() at time zone 'Asia/Riyadh') + make_interval(mins => m), 'YYYY-MM-DD HH24:MI'), false);
  elsif k = 'undo' then
    if cur.status = 'paid' then perform bp_raise('RECURRING_PAID'); end if;
    update expense_runs set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = cur.id;
  else perform bp_raise('INVALID_INPUT'); end if;
  perform bp_log('recurring.' || k, 'expense', 'expense_series', s.id::text, s.description, jsonb_build_object('due', due, 'date_to', a->>'date_to'));
  return jsonb_build_object('ok', true, 'run', run);
end $$;

-- ============================================================================ notifications
-- a person's own alert choices (shape checked by the app with shared/notify.mjs checkMyNotify; kept small here)
create or replace function bp_prefs_notify(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v jsonb := case when a ? 'notify' then a->'notify' else a end; cur jsonb;
begin
  perform bp_require(array['owner','staff']);
  if v is not null and jsonb_typeof(v) not in ('object','null') then perform bp_raise('INVALID_INPUT'); end if;
  if length(coalesce(v::text, '')) > 4000 then perform bp_raise('TOO_LONG'); end if;
  select prefs into cur from user_prefs where id = auth.uid();
  cur := coalesce(cur, '{}');
  cur := case when v is null or jsonb_typeof(v) = 'null' then cur - 'notify' else cur || jsonb_build_object('notify', v) end;
  insert into user_prefs(id, prefs) values (auth.uid(), cur)
  on conflict (id) do update set prefs = excluded.prefs, deleted_at = null, updated_at = greatest(now(), user_prefs.updated_at + interval '1 millisecond');
  return cur;
end $$;

-- this browser / phone receives push notifications (a Web Push subscription); unsubscribe removes it
create or replace function bp_push_subscribe(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ep text := a->>'endpoint';
begin
  perform bp_require(array['owner','staff']);
  if coalesce(ep, '') !~ '^https://' or length(ep) > 1000 or coalesce(a->>'p256dh', '') = '' or coalesce(a->>'auth', '') = '' then perform bp_raise('INVALID_INPUT'); end if;
  insert into push_subscriptions(user_id, endpoint, p256dh, auth, label)
  values (auth.uid(), ep, left(a->>'p256dh', 200), left(a->>'auth', 100), left(nullif(a->>'label', ''), 80))
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, fails = 0;
  return jsonb_build_object('ok', true, 'count', (select count(*) from push_subscriptions where user_id = auth.uid()));
end $$;
create or replace function bp_push_unsubscribe(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff']);
  delete from push_subscriptions where user_id = auth.uid() and (endpoint = a->>'endpoint' or coalesce((a->>'all')::boolean, false));
  return jsonb_build_object('ok', true, 'count', (select count(*) from push_subscriptions where user_id = auth.uid()));
end $$;
create or replace function bp_push_mine(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('count', count(*), 'labels', coalesce(jsonb_agg(label), '[]')) from push_subscriptions where user_id = auth.uid()
$$;

-- the calendar feed: recurring payments of the shop for the owner's iCal link (dates worked out by calendar-ics)
create or replace function bp_recurring_ics(tk text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare u uuid; r text;
begin
  if coalesce(tk, '') = '' or not (bp_recurring_cfg()->>'on')::boolean then return null; end if;
  select f.user_id, s.role into u, r from calendar_feeds f join staff_access s on s.id = f.user_id and s.deleted_at is null and s.active <> 0 where f.token = tk;
  if u is null or r <> 'owner' then return null; end if;
  return jsonb_build_object(
    'series', coalesce((select jsonb_agg(to_jsonb(x) - 'sync_xid') from expense_series x where x.deleted_at is null and x.calendar <> 0), '[]'),
    'runs', coalesce((select jsonb_agg(to_jsonb(u2) - 'sync_xid') from expense_runs u2 where u2.deleted_at is null), '[]'),
    'weekend', coalesce(bp_sale_rules()->'recurring'->>'weekend', 'none'), 'today', bp_today());
end $$;

-- ============================================================================ the phone push sender (service role only)
-- bp_push_due: everything notify-push needs to work out what to send now (it uses the same shared/recurring.mjs and
-- shared/notify.mjs as the app): the shop's rules, the series and runs, the calendar reminders of the next 2 days,
-- each person (role, preset, perms, own alert choices) with their push subscriptions, and what was sent lately.
create or replace function bp_push_due() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'rules', bp_sale_rules(), 'today', bp_today(), 'now', bp_now_local(),
    'series', coalesce((select jsonb_agg(to_jsonb(x) - 'sync_xid') from expense_series x where x.deleted_at is null and x.paused = 0), '[]'),
    'runs', coalesce((select jsonb_agg(to_jsonb(r) - 'sync_xid') from expense_runs r where r.deleted_at is null
                        and r.series_id in (select id from expense_series where deleted_at is null and paused = 0)), '[]'),
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'title', e.title, 'date', e.date, 'time', e.time, 'repeat', e.repeat, 'until', e.until,
                          'remind_min', e.remind_min, 'user_id', e.user_id, 'created_by', e.created_by))
                        from calendar_events e where e.deleted_at is null and e.remind_min > 0 and e.time is not null
                          and (e.date between bp_today() and bp_add_days(bp_today(), 2) or (e.repeat <> 'none' and e.date <= bp_add_days(bp_today(), 2)
                               and (e.until is null or e.until >= bp_today())))), '[]'),
    'people', coalesce((select jsonb_agg(jsonb_build_object('id', p.user_id, 'role', p.role, 'preset', sa.preset,
                          'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
                          'notify', up.prefs->'notify',
                          'subs', (select jsonb_agg(jsonb_build_object('endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth)) from push_subscriptions s where s.user_id = p.user_id)))
                        from profiles p left join staff_access sa on sa.id = p.user_id left join user_prefs up on up.id = p.user_id
                        where p.active and p.role in ('owner','staff') and exists (select 1 from push_subscriptions s where s.user_id = p.user_id)), '[]'),
    'sales', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'label', x.device_code || '-' || lpad(x.invoice_no::text, 4, '0'), 'total', x.total, 'at', x.sold_at))
                       from sales x where x.created_at > now() - interval '30 minutes' and x.status = 'paid' and x.deleted_at is null
                         and x.total >= coalesce(nullif(bp_sale_rules()->'notify'->>'big_sale', '')::bigint, 100000)), '[]'),
    'returns', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'label', a.doc_type || '-' || a.device_code || '-' || lpad(a.doc_no::text, 4, '0'),
                         'sale_label', a.sale_label, 'total', a.total))
                       from adjustments a where a.created_at > now() - interval '30 minutes' and a.purpose = 'return' and a.deleted_at is null), '[]'),
    'sent', coalesce((select jsonb_agg(key) from push_sent where sent_at > now() - interval '3 days'), '[]'))
$$;
-- bp_push_done: remember what was sent (so it is sent once), count failures, drop subscriptions the push service says are gone
create or replace function bp_push_done(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  insert into push_sent(key) select k from jsonb_array_elements_text(coalesce(a->'sent', '[]')) k on conflict (key) do nothing;
  update push_subscriptions set last_ok_at = now(), fails = 0 where endpoint in (select jsonb_array_elements_text(coalesce(a->'ok', '[]')));
  update push_subscriptions set fails = fails + 1 where endpoint in (select jsonb_array_elements_text(coalesce(a->'failed', '[]')));
  delete from push_subscriptions where endpoint in (select jsonb_array_elements_text(coalesce(a->'gone', '[]'))) or fails >= 20;
  delete from push_sent where sent_at < now() - interval '7 days';
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ sync: the two tables, sync_rules 25 (keeps 0057's customer_orders)
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices','vaults','vault_moves','sale_vaults','day_closes','roster','roster_requests',
               'product_photos','contact_cats','contacts','repairs',
               'trial_resets','sales_archive','sales_archive_lines','purchase_orders','purchase_order_items','order_schedules','calendar_events',
               'purchase_drafts','customer_orders',
               'expense_series','expense_runs'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon','logo','logo_bg']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator',
                                         'label_type','merged_into','parent_id','attrs','is_parent','sort','loc_place','loc_shelf','loc_row','loc_box','kind','svc']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part','customer_phone','review_ask']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at','svc_grp','svc_tech']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at',
                                         'supplier_phone']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'staff_access'       then array['id','display_name','username','email','role','active','preset','perms','pin_hash','pin_set_at','phone','created_at','updated_at','deleted_at',
                                         'owner_rank','totp_on','access_until']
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
    when 'product_photos'     then array['id','photo','on_pos','updated_by','created_at','updated_at','deleted_at']
    when 'contact_cats'       then array['id','sys','name_ar','name_en','color','sort','is_default','created_at','updated_at','deleted_at']
    when 'contacts'           then array['id','name','phone','phone2','company','note','cats','created_by','created_at','updated_at','deleted_at']
    when 'repairs'            then array['id','device_code','repair_no','contact_id','customer_name','customer_phone','device','issue','serial','passcode','accessories','device_condition',
                                         'status','waiting_for','estimate','price','tech_id','tech_name','booked_at','received_at','ready_at','delivered_at','sale_id',
                                         'parts','history','note','track','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'trial_resets'       then array['id','kind','at','picks','counts','by_id','by_name','note','created_at','updated_at','deleted_at']
    when 'sales_archive'      then array['id','kind','doc_no','doc_at','customer','phone','payment','items','invoice','reason','note','vat','total','batch_id','file_name',
                                         'created_by','created_at','updated_at','deleted_at','lines_count','cost_total']
    when 'sales_archive_lines' then array['id','archive_id','kind','doc_at','barcode','name','category','product_id','category_id','qty','price','line_total','cost',
                                         'batch_id','deleted_batch','created_at','updated_at','deleted_at']
    when 'purchase_orders'    then array['id','device_code','order_no','supplier','supplier_phone','supplier_email','status','expected_at','note','sent_via','sent_at',
                                         'schedule_id','run_key','total','created_by','created_at','updated_at','deleted_at']
    when 'purchase_order_items' then array['id','order_id','product_id','name','qty','received','unit_cost','created_at','updated_at','deleted_at']
    when 'order_schedules'    then array['id','supplier','supplier_phone','supplier_email','repeat','weekday','monthday','time','start','content','items','send_via',
                                         'active','next_at','created_by','created_at','updated_at','deleted_at']
    when 'calendar_events'    then array['id','title','kind','date','time','minutes','repeat','until','remind_min','note','user_id','user_name',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'purchase_drafts'    then array['id','device_code','supplier','supplier_phone','supplier_invoice','doc_date','payment_method','note','record_expense',
                                         'items','photos','total','item_count','qty_total','stock_done','stock_at','source','order_id',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'customer_orders'    then array['id','device_code','order_no','contact_id','customer_name','customer_phone','product_id','name','qty','supplier','supplier_phone',
                                         'unit_cost','markup_mode','markup_value','unit_price','total','deposit','deposit_method','deposit_at','deposit_refund','status',
                                         'expected_at','note','po_id','sale_id','ordered_at','arrived_at','notified_at','done_at','cancelled_at','cancel_reason',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'expense_series'     then array['id','category_id','amount','variable','payment_method','description','start_date','freq','every','unit','weekdays','month_last',
                                         'end_mode','until','count','on_due','remind_days','remind_time','notify_to','calendar','paused',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'expense_runs'       then array['id','series_id','due','status','expense_id','amount','date_to','snooze_until','auto','by_id','by_name','created_at','updated_at','deleted_at']
  end $$;

create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 25,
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

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_recurring_raw(jsonb)','bp_recurring_save(jsonb)','bp_recurring_delete(jsonb)','bp_recurring_pause(jsonb)',
                           'bp_recurring_pay(jsonb)','bp_recurring_act(jsonb)','bp_prefs_notify(jsonb)',
                           'bp_push_subscribe(jsonb)','bp_push_unsubscribe(jsonb)','bp_push_mine(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_recurring_cfg()','bp_recurring_gate(text)','bp_recurring_sees_all()','bp_recurring_series_for(uuid, boolean)',
                           'bp_recurring_due_ok(expense_series, text)',
                           'bp_recurring_put_run(expense_series, text, text, uuid, bigint, text, text, boolean)','bp_recurring_ics(text)',
                           'bp_push_due()','bp_push_done(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  -- the Edge Functions calendar-ics and notify-push call these with the service role
  foreach f in array array['bp_recurring_ics(text)','bp_push_due()','bp_push_done(jsonb)'] loop
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ============================================================================ go-live (not run by this file)
-- Phone notifications are sent by the Edge Function notify-push (supabase/functions/notify-push). At go-live:
--   1. secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:...), CRON_SECRET  (node scripts/vapid-keys.mjs makes the pair)
--   2. supabase functions deploy notify-push --no-verify-jwt
--   3. every 5 minutes (pg_cron + pg_net):
--      select cron.schedule('notify-push', '*/5 * * * *', $$ select net.http_post(
--        url := '<project url>/functions/v1/notify-push', headers := jsonb_build_object('x-cron-secret', '<CRON_SECRET>'), body := '{}'::jsonb) $$);
--   4. the web build gets the public key (VITE_VAPID_PUBLIC_KEY).
`;export{e as default};
