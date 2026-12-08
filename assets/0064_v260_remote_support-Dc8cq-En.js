const e=`-- 2.6 remote support inside the POS (approved 2026-12-05, previews remote-support-previews 1-8; shared/remote.mjs).
--  * remote_requests  a shop asks for help from the POS (the PC, or the web app on a laptop): the problem, how urgent,
--                     and what the PC attached (device, version, printers, the error log, a screenshot).
--  * remote_sessions  the support desk (the IT support team of 0055, account.html) asks one PC of that request for a
--                     quick check, the screen (view) or the screen with mouse and keyboard (control). The PC shows a
--                     pop-up with a matching 6-digit code; a person who may allow it (sales_rules.remote.approve_roles,
--                     their PIN checked on the PC) allows view or control, or asks the owner (owner_phone), or refuses;
--                     no answer within deny_s refuses it. Unattended access (no pop-up) only when the founders turned on
--                     both sales_rules.remote.unattended and IT access mode 'always'. A session ends at max_min, after
--                     idle_min without the desk using it, when either side stops it, or when either side goes quiet.
--  * remote_msgs      the chat of a request (shop <-> desk), kept with it.
--  * platform_remote_ice  the STUN / TURN servers both sides use (set by a platform admin on the desk).
--  The picture and the mouse / keyboard never touch a table: both members join the private Realtime broadcast topic
--  'bp-remote:<session id>' for the WebRTC set-up, and the media goes peer to peer (or through TURN), encrypted end to
--  end. realtime.messages policies below let only the PC of the session and its technician in, only while it is active.
--  Nothing here can be deleted by the shop or the desk; old rows go only by sales_rules.remote.keep.
-- Safe to run twice.

create table if not exists remote_requests (
  id uuid primary key default gen_random_uuid(),
  no bigint generated always as identity unique,
  device_user uuid not null,                         -- the cloud account of the PC (device / owner / staff on the web)
  device_code text not null default '', device_name text not null default '',
  shop_name text not null default '',
  requester_name text, requester_preset text,
  category text not null default 'other' check (category in ('printer','scanner','sync','invoices','card','other')),
  urgency text not null default 'normal' check (urgency in ('normal','high','stopped')),
  body text not null check (length(btrim(body)) between 1 and 2000),
  phone text check (phone is null or length(phone) <= 30),
  info jsonb not null default '{}',                  -- {app, os, printers, last_error, log, sync, web}
  shot text check (shot is null or (length(shot) <= 900000 and shot like 'data:image/%')),
  status text not null default 'open' check (status in ('open','taken','resolved','closed','cancelled')),
  tech_uid uuid, tech_name text,
  solved boolean, rating smallint check (rating is null or rating between 1 and 5),
  seen_at timestamptz,                               -- the PC asked for news (online dot on the desk)
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), resolved_at timestamptz
);
create index if not exists remote_requests_status on remote_requests(status, updated_at desc);
create index if not exists remote_requests_device on remote_requests(device_user, device_code, status);

create table if not exists remote_sessions (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references remote_requests(id) on delete cascade,
  device_user uuid not null, device_code text not null default '',
  kind text not null check (kind in ('check','view','control')),       -- what the desk asked
  granted text check (granted is null or granted in ('check','view','control')), -- what the shop allowed
  status text not null default 'asked' check (status in ('asked','owner_wait','active','refused','ended')),
  code text not null,
  tech_uid uuid not null, tech_name text not null default '',
  asked_at timestamptz not null default now(), deny_at timestamptz not null,
  decided_at timestamptz, decided_by text, decided_via text check (decided_via is null or decided_via in ('pin','click','phone','unattended')),
  opts jsonb not null default '{}',                  -- {blur_money, blur_phones, clipboard, max_min, scope, restart, voice}
  started_at timestamptz, ends_at timestamptz, last_pc timestamptz, last_desk timestamptz, last_act timestamptz,
  paused boolean not null default false,             -- the shop switched control to view only
  ended_at timestamptz, ended_by text, end_reason text,
  notes text check (notes is null or length(notes) <= 4000),
  result jsonb                                       -- a quick check's answer
);
create index if not exists remote_sessions_live on remote_sessions(status, device_user);
create index if not exists remote_sessions_request on remote_sessions(request_id, asked_at desc);

create table if not exists remote_msgs (
  id bigint generated always as identity primary key,
  request_id uuid not null references remote_requests(id) on delete cascade,
  from_kind text not null check (from_kind in ('shop','tech','system')),
  name text, body text not null check (length(btrim(body)) between 1 and 1000),
  at timestamptz not null default now()
);
create index if not exists remote_msgs_request on remote_msgs(request_id, id);

create table if not exists platform_remote_ice (
  id int primary key default 1 check (id = 1),
  servers jsonb not null default '[]',
  updated_at timestamptz not null default now()
);

do $$ declare t text; begin
  foreach t in array array['remote_requests','remote_sessions','remote_msgs','platform_remote_ice'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

-- ============================================================================ helpers
-- the options the cloud enforces (same defaults as shared/remote.mjs) + the IT access mode of 2.2 (0051)
create or replace function bp_remote_cfg() returns jsonb language sql stable set search_path = public as $$
  with r as (select coalesce(bp_sale_rules()->'remote', '{}'::jsonb) r, coalesce(bp_sale_rules()->'access'->>'support_mode', 'ask') m)
  select jsonb_build_object(
    'on', coalesce((r->>'on')::boolean, true),
    'max_kind', case when r->>'max_kind' in ('check','view','control') then r->>'max_kind' else 'control' end,
    'deny_s', case when (r->>'deny_s') in ('15','30','60') then (r->>'deny_s')::int else 30 end,
    'unattended', coalesce((r->>'unattended')::boolean, false) and m = 'always',
    'max_min', case when (r->>'max_min') in ('15','30','60','120') then (r->>'max_min')::int else 30 end,
    'idle_min', case when (r->>'idle_min') in ('3','5','10') then (r->>'idle_min')::int else 5 end,
    'owner_phone', coalesce((r->>'owner_phone')::boolean, true),
    'notify_founders', coalesce((r->>'notify_founders')::boolean, true),
    'clipboard', coalesce((r->>'clipboard')::boolean, false),
    'voice', coalesce((r->>'voice')::boolean, true),
    'restart', coalesce((r->>'restart')::boolean, true),
    'scope', case when r->>'scope' = 'screen' then 'screen' else 'app' end,
    'keep', case when r->>'keep' in ('1y','3y') then r->>'keep' else 'forever' end,
    'request_roles', coalesce(r->'request_roles', '{}'::jsonb),
    'approve_roles', coalesce(r->'approve_roles', '{}'::jsonb),
    'support_mode', case when m in ('off','ask','always') then m else 'ask' end)
  from r
$$;

-- the person (or PC) of the shop: owner | staff | device, else FORBIDDEN
create or replace function bp_remote_shop() returns text language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role();
begin
  if auth.uid() is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if r is null or r not in ('owner','staff','device') then perform bp_raise('FORBIDDEN'); end if;
  return r;
end $$;

-- may a role preset send a request (founders always)
create or replace function bp_remote_may_request(preset text) returns boolean language sql stable set search_path = public as $$
  select coalesce(preset, '') = 'owner' or coalesce((bp_remote_cfg()->'request_roles'->>(case when preset in ('supervisor','cashier','accountant','custom') then preset else 'custom' end))::boolean, true)
$$;

create or replace function bp_remote_code() returns text language sql volatile as $$ select lpad((floor(random() * 1000000))::int::text, 6, '0') $$;

-- end what is over: no answer, time, idle, a side gone quiet; and the old rows the shop chose not to keep
create or replace function bp_remote_tidy() returns void language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_remote_cfg(); idle int := (c->>'idle_min')::int;
begin
  update remote_sessions set status = 'refused', ended_at = now(), ended_by = 'system', end_reason = 'no_answer'
   where status in ('asked','owner_wait') and deny_at < now();
  update remote_sessions set status = 'ended', ended_at = now(), ended_by = 'system', end_reason = 'timeout'
   where status = 'active' and ends_at < now();
  update remote_sessions set status = 'ended', ended_at = now(), ended_by = 'system', end_reason = 'idle'
   where status = 'active' and kind <> 'check' and coalesce(last_act, started_at) < now() - make_interval(mins => idle);
  update remote_sessions set status = 'ended', ended_at = now(), ended_by = 'system', end_reason = 'lost'
   where status = 'active' and least(coalesce(last_pc, started_at), coalesce(last_desk, started_at)) < now() - interval '90 seconds';
  if not (c->>'on')::boolean then
    update remote_sessions set status = case when status = 'active' then 'ended' else 'refused' end, ended_at = now(), ended_by = 'system', end_reason = 'off'
     where status in ('asked','owner_wait','active') and kind <> 'check';
  end if;
  if c->>'keep' <> 'forever' then
    delete from remote_requests where status in ('resolved','closed','cancelled')
      and updated_at < now() - case c->>'keep' when '1y' then interval '1 year' else interval '3 years' end;
  end if;
end $$;

create or replace function bp_remote_session_json(s remote_sessions, desk boolean default false) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', s.id, 'request_id', s.request_id, 'kind', s.kind, 'granted', s.granted, 'status', s.status, 'code', s.code,
    'tech_name', s.tech_name, 'asked_at', s.asked_at, 'deny_left_s', case when s.status in ('asked','owner_wait') then greatest(0, extract(epoch from s.deny_at - now())::int) end,
    'decided_at', s.decided_at, 'decided_by', s.decided_by, 'decided_via', s.decided_via, 'opts', s.opts, 'started_at', s.started_at, 'ends_at', s.ends_at,
    'left_s', case when s.status = 'active' then greatest(0, extract(epoch from s.ends_at - now())::int) end, 'paused', s.paused,
    'ended_at', s.ended_at, 'ended_by', s.ended_by, 'end_reason', s.end_reason, 'notes', s.notes, 'result', s.result,
    'device_code', s.device_code)
$$;

create or replace function bp_remote_msgs_json(rid uuid) returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'from', m.from_kind, 'name', m.name, 'body', m.body, 'at', m.at) order by m.id), '[]')
  from (select * from remote_msgs where request_id = rid order by id desc limit 60) m
$$;

create or replace function bp_remote_request_json(r remote_requests, full_ boolean default false) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', r.id, 'no', r.no, 'device_code', r.device_code, 'device_name', r.device_name, 'shop_name', r.shop_name,
    'requester_name', r.requester_name, 'category', r.category, 'urgency', r.urgency, 'body', r.body, 'phone', r.phone, 'status', r.status,
    'tech_name', r.tech_name, 'solved', r.solved, 'rating', r.rating, 'created_at', r.created_at, 'updated_at', r.updated_at, 'resolved_at', r.resolved_at,
    'online', r.seen_at > now() - interval '45 seconds', 'seen_at', r.seen_at, 'has_shot', r.shot is not null,
    'session', (select bp_remote_session_json(s) from remote_sessions s where s.request_id = r.id order by s.asked_at desc limit 1))
  || case when full_ then jsonb_build_object('info', r.info, 'shot', r.shot, 'msgs', bp_remote_msgs_json(r.id),
       'sessions', (select coalesce(jsonb_agg(bp_remote_session_json(s) order by s.asked_at desc), '[]') from remote_sessions s where s.request_id = r.id))
     else jsonb_build_object('info', jsonb_build_object('app', r.info->'app', 'os', r.info->'os')) end
$$;

create or replace function bp_remote_note_log(act text, r remote_requests, details jsonb, sev text default 'info') returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bp_log(act, 'support', 'remote', r.id::text, '#' || r.no || ' · ' || left(r.body, 60), details, sev);
end $$;

-- ============================================================================ the shop (PC / web)
-- send a request. a: {device, device_name, shop_name, name, preset, category, urgency, body, phone, info, shot}
create or replace function bp_remote_request(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare role_ text := bp_remote_shop(); r remote_requests; pre text; n int;
begin
  pre := case when role_ = 'owner' then 'owner'
              when role_ = 'staff' then (select preset from staff_access where id = auth.uid())
              else nullif(a->>'preset', '') end;
  if not bp_remote_may_request(pre) then perform bp_raise('FORBIDDEN'); end if;
  if coalesce(btrim(a->>'body'), '') = '' then perform bp_raise('BODY_REQUIRED'); end if;
  select count(*) into n from remote_requests where device_user = auth.uid() and created_at > now() - interval '1 hour';
  if n >= 10 then perform bp_raise('TOO_MANY'); end if;
  insert into remote_requests (device_user, device_code, device_name, shop_name, requester_name, requester_preset, category, urgency, body, phone, info, shot, seen_at)
  values (auth.uid(), left(coalesce(a->>'device', ''), 64), left(coalesce(nullif(btrim(a->>'device_name'), ''), 'PC'), 60),
          left(coalesce(nullif(btrim(a->>'shop_name'), ''), (select value from settings where key = 'shop_name_ar'), ''), 120),
          left(coalesce(nullif(btrim(a->>'name'), ''), bp_actor_name()), 80), left(pre, 20),
          case when a->>'category' in ('printer','scanner','sync','invoices','card','other') then a->>'category' else 'other' end,
          case when a->>'urgency' in ('normal','high','stopped') then a->>'urgency' else 'normal' end,
          left(btrim(a->>'body'), 2000), left(nullif(btrim(a->>'phone'), ''), 30),
          case when jsonb_typeof(a->'info') = 'object' and length((a->'info')::text) <= 60000 then a->'info' else '{}'::jsonb end,
          case when (a->>'shot') like 'data:image/%' and length(a->>'shot') <= 900000 then a->>'shot' end, now())
  returning * into r;
  perform bp_remote_note_log('remote.request', r, jsonb_build_object('urgency', r.urgency, 'category', r.category, 'device', r.device_name),
                             case when r.urgency = 'stopped' then 'alert' else 'info' end);
  return bp_remote_request_json(r, true);
end $$;

-- this PC's news: its open requests (with their chat and the live session). a: {device}. Also marks it online.
create or replace function bp_remote_mine(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare role_ text := bp_remote_shop(); dev text := left(coalesce(a->>'device', ''), 64); out jsonb;
begin
  perform bp_remote_tidy();
  update remote_requests set seen_at = now() where device_user = auth.uid() and device_code = dev and status in ('open','taken');
  update remote_sessions set last_pc = now() where device_user = auth.uid() and device_code = dev and status = 'active';
  select coalesce(jsonb_agg(bp_remote_request_json(r) || jsonb_build_object('msgs', bp_remote_msgs_json(r.id)) order by r.created_at desc), '[]') into out
    from remote_requests r where r.device_user = auth.uid() and r.device_code = dev
     and (r.status in ('open','taken') or (r.status = 'resolved' and r.resolved_at > now() - interval '1 day' and r.rating is null and r.solved is null));
  return jsonb_build_object('requests', out,
    'asks', (select coalesce(jsonb_agg(bp_remote_session_json(s) || jsonb_build_object('request_no', r.no, 'category', r.category)), '[]')
               from remote_sessions s join remote_requests r on r.id = s.request_id
              where s.device_user = auth.uid() and s.device_code = dev and s.status in ('asked','owner_wait','active')),
    'cfg', bp_remote_cfg() - 'request_roles');
end $$;

-- the PC answers the desk. a: {id, allow, granted, opts, by, via (pin|click|owner)}
create or replace function bp_remote_decide(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare role_ text := bp_remote_shop(); s remote_sessions; c jsonb := bp_remote_cfg(); r remote_requests;
begin
  perform bp_remote_tidy();
  select * into s from remote_sessions where id = bp_uuid_or_null(a->>'id') and device_user = auth.uid() for update;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if s.status not in ('asked','owner_wait') then perform bp_raise('SESSION_OVER'); end if;
  select * into r from remote_requests where id = s.request_id;
  if not coalesce((a->>'allow')::boolean, false) then
    update remote_sessions set status = 'refused', decided_at = now(), decided_by = left(nullif(a->>'by', ''), 80), ended_at = now(), ended_by = 'shop',
           end_reason = case when a->>'via' = 'timeout' then 'no_answer' else 'refused' end where id = s.id returning * into s;
    perform bp_remote_note_log('remote.refuse', r, jsonb_build_object('kind', s.kind, 'by', s.decided_by, 'tech', s.tech_name));
    return bp_remote_session_json(s);
  end if;
  if a->>'via' = 'owner' then
    if not (c->>'owner_phone')::boolean then perform bp_raise('FORBIDDEN'); end if;
    update remote_sessions set status = 'owner_wait', deny_at = greatest(deny_at, now() + interval '3 minutes'), decided_by = left(nullif(a->>'by', ''), 80)
     where id = s.id returning * into s;
    perform bp_remote_note_log('remote.owner_wait', r, jsonb_build_object('kind', s.kind, 'tech', s.tech_name), 'alert');
    return bp_remote_session_json(s);
  end if;
  if s.status = 'owner_wait' then perform bp_raise('OWNER_DECIDES'); end if;
  -- a staff member signed in on the web allows as themselves (the PC checks a PIN locally instead)
  if role_ = 'staff' and not coalesce((c->'approve_roles'->>coalesce((select case when preset in ('supervisor','cashier','accountant','custom') then preset else 'custom' end
        from staff_access where id = auth.uid()), 'custom'))::boolean, false) then perform bp_raise('FORBIDDEN'); end if;
  return bp_remote_start(s, coalesce(a->>'granted', s.kind), a->'opts', left(nullif(a->>'by', ''), 80), case when a->>'via' = 'pin' then 'pin' else 'click' end);
end $$;

-- start a session that was allowed (from the PC, the owner's phone, or unattended)
create or replace function bp_remote_start(s remote_sessions, want text, o jsonb, by_ text, via text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_remote_cfg(); kinds text[] := array['check','view','control']; g text; mm int; r remote_requests; op jsonb;
begin
  -- never more than the desk asked, the shop's max_kind, or the IT access mode
  if c->>'support_mode' = 'off' and s.kind <> 'check' then perform bp_raise('SUPPORT_OFF'); end if;
  if not (c->>'on')::boolean and s.kind <> 'check' then perform bp_raise('REMOTE_OFF'); end if;
  g := kinds[least(coalesce(array_position(kinds, want), 1), array_position(kinds, s.kind), array_position(kinds, c->>'max_kind'))];
  if s.kind = 'check' then g := 'check'; elsif g = 'check' then g := 'view'; end if;
  o := case when jsonb_typeof(o) = 'object' then o else '{}'::jsonb end;
  mm := least((c->>'max_min')::int, case when (o->>'max_min') in ('15','30','60','120') then (o->>'max_min')::int else (c->>'max_min')::int end);
  op := jsonb_build_object('blur_money', coalesce((o->>'blur_money')::boolean, true), 'blur_phones', coalesce((o->>'blur_phones')::boolean, true),
    'clipboard', coalesce((o->>'clipboard')::boolean, false) and (c->>'clipboard')::boolean, 'max_min', mm,
    'scope', case when o->>'scope' in ('app','screen') then o->>'scope' else c->>'scope' end, 'restart', (c->>'restart')::boolean,
    'voice', coalesce((o->>'voice')::boolean, true) and (c->>'voice')::boolean);
  update remote_sessions set status = 'active', granted = g, decided_at = now(), decided_by = coalesce(by_, decided_by), decided_via = via, opts = op,
         started_at = now(), ends_at = now() + make_interval(mins => case when g = 'check' then 5 else mm end), last_pc = now(), last_desk = now(), last_act = now()
   where id = s.id returning * into s;
  update remote_requests set status = 'taken', updated_at = now() where id = s.request_id and status = 'open';
  select * into r from remote_requests where id = s.request_id;
  perform bp_remote_note_log('remote.start', r, jsonb_build_object('kind', g, 'by', s.decided_by, 'via', via, 'tech', s.tech_name, 'minutes', mm),
                             case when (c->>'notify_founders')::boolean and g <> 'check' then 'alert' else 'info' end);
  insert into remote_msgs(request_id, from_kind, name, body) values (r.id, 'system', null,
    case g when 'control' then 'بدأت جلسة مشاهدة وتحكم · ' when 'view' then 'بدأت جلسة مشاهدة · ' else 'فحص سريع · ' end || coalesce(s.decided_by, s.tech_name));
  return bp_remote_session_json(s);
end $$;

-- either side: still here. a: {id, act (the desk used it), paused (PC: control switched to view only)}
create or replace function bp_remote_touch(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare s remote_sessions; pc boolean;
begin
  perform bp_remote_tidy();
  select * into s from remote_sessions where id = bp_uuid_or_null(a->>'id') and auth.uid() in (device_user, tech_uid);
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  pc := s.device_user = auth.uid();
  if s.status = 'active' then
    update remote_sessions set last_pc = case when pc then now() else last_pc end, last_desk = case when pc then last_desk else now() end,
           last_act = case when coalesce((a->>'act')::boolean, false) then now() else last_act end,
           paused = case when pc and a ? 'paused' then coalesce((a->>'paused')::boolean, false) else paused end
     where id = s.id returning * into s;
  end if;
  return bp_remote_session_json(s);
end $$;

-- either side ends a session. a: {id, reason (shop|esc|tech|lost), notes (desk)}
create or replace function bp_remote_end(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare s remote_sessions; pc boolean; r remote_requests;
begin
  select * into s from remote_sessions where id = bp_uuid_or_null(a->>'id') and auth.uid() in (device_user, tech_uid) for update;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  pc := s.device_user = auth.uid();
  if s.status in ('asked','owner_wait','active') then
    update remote_sessions set status = case when s.status = 'active' then 'ended' else 'refused' end, ended_at = now(), ended_by = case when pc then 'shop' else 'tech' end,
           end_reason = case when a->>'reason' in ('esc','lost','done') then a->>'reason' when pc then 'shop' else 'tech' end,
           notes = case when not pc and a ? 'notes' then left(a->>'notes', 4000) else notes end
     where id = s.id returning * into s;
    select * into r from remote_requests where id = s.request_id;
    perform bp_remote_note_log('remote.end', r, jsonb_build_object('kind', s.granted, 'by', s.ended_by, 'reason', s.end_reason, 'tech', s.tech_name,
      'minutes', round(extract(epoch from (s.ended_at - coalesce(s.started_at, s.ended_at))) / 60.0, 1)));
  end if;
  return bp_remote_session_json(s);
end $$;

-- the PC sends a quick check's answer. a: {id, result}
create or replace function bp_remote_result(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare s remote_sessions;
begin
  update remote_sessions set result = case when jsonb_typeof(a->'result') = 'object' and length((a->'result')::text) <= 60000 then a->'result' else '{}'::jsonb end,
         status = case when kind = 'check' then 'ended' else status end, ended_at = case when kind = 'check' then now() else ended_at end,
         ended_by = case when kind = 'check' then 'shop' else ended_by end, end_reason = case when kind = 'check' then 'done' else end_reason end
   where id = bp_uuid_or_null(a->>'id') and device_user = auth.uid() and status = 'active' returning * into s;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  return bp_remote_session_json(s);
end $$;

-- chat from the shop. a: {request_id, body, name}
create or replace function bp_remote_msg(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare role_ text := bp_remote_shop(); r remote_requests;
begin
  select * into r from remote_requests where id = bp_uuid_or_null(a->>'request_id') and device_user = auth.uid();
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if coalesce(btrim(a->>'body'), '') = '' then perform bp_raise('BODY_REQUIRED'); end if;
  insert into remote_msgs(request_id, from_kind, name, body) values (r.id, 'shop', left(coalesce(nullif(btrim(a->>'name'), ''), r.requester_name), 80), left(btrim(a->>'body'), 1000));
  update remote_requests set updated_at = now() where id = r.id;
  return bp_remote_msgs_json(r.id);
end $$;

-- the shop cancels its request, or answers "solved?" + rating. a: {id, cancel} | {id, solved, rating}
create or replace function bp_remote_rate(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare role_ text := bp_remote_shop(); r remote_requests;
begin
  select * into r from remote_requests where id = bp_uuid_or_null(a->>'id') and device_user = auth.uid() for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if coalesce((a->>'cancel')::boolean, false) then
    if r.status not in ('open','taken') then perform bp_raise('REQUEST_OVER'); end if;
    update remote_sessions set status = case when status = 'active' then 'ended' else 'refused' end, ended_at = now(), ended_by = 'shop', end_reason = 'closed'
     where request_id = r.id and status in ('asked','owner_wait','active');
    update remote_requests set status = 'cancelled', updated_at = now() where id = r.id returning * into r;
    perform bp_remote_note_log('remote.cancel', r, '{}');
  else
    update remote_requests set solved = coalesce((a->>'solved')::boolean, solved),
           rating = case when (a->>'rating') ~ '^[1-5]$' then (a->>'rating')::smallint else rating end,
           status = case when coalesce((a->>'solved')::boolean, true) = false and status = 'resolved' then 'open' else status end,
           resolved_at = case when coalesce((a->>'solved')::boolean, true) = false then null else resolved_at end, updated_at = now()
     where id = r.id returning * into r;
    if coalesce((a->>'solved')::boolean, true) = false then
      insert into remote_msgs(request_id, from_kind, name, body) values (r.id, 'system', null, 'أعاد المحل فتح الطلب: لم تُحل المشكلة');
    end if;
  end if;
  return bp_remote_request_json(r);
end $$;

-- the owner's phone: sessions waiting for the owner, and the answer. a: {} | {id, allow, granted}
create or replace function bp_remote_owner_pending(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if bp_role() is distinct from 'owner' then return '[]'::jsonb; end if;
  perform bp_remote_tidy();
  return (select coalesce(jsonb_agg(bp_remote_session_json(s) || jsonb_build_object('request_no', r.no, 'device_name', r.device_name, 'body', left(r.body, 200), 'asked_by', s.decided_by)), '[]')
            from remote_sessions s join remote_requests r on r.id = s.request_id where s.status = 'owner_wait');
end $$;
create or replace function bp_remote_owner_decide(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare s remote_sessions; r remote_requests;
begin
  if bp_role() is distinct from 'owner' then perform bp_raise('FORBIDDEN'); end if;
  perform bp_remote_tidy();
  select * into s from remote_sessions where id = bp_uuid_or_null(a->>'id') and status = 'owner_wait' for update;
  if s.id is null then perform bp_raise('SESSION_OVER'); end if;
  if not coalesce((a->>'allow')::boolean, false) then
    update remote_sessions set status = 'refused', decided_at = now(), decided_by = bp_actor_name(), decided_via = 'phone', ended_at = now(), ended_by = 'shop', end_reason = 'refused'
     where id = s.id returning * into s;
    select * into r from remote_requests where id = s.request_id;
    perform bp_remote_note_log('remote.refuse', r, jsonb_build_object('kind', s.kind, 'by', s.decided_by, 'via', 'phone', 'tech', s.tech_name));
    return bp_remote_session_json(s);
  end if;
  return bp_remote_start(s, coalesce(a->>'granted', s.kind), s.opts || coalesce(a->'opts', '{}'::jsonb), bp_actor_name() || ' (الجوال)', 'phone');
end $$;

-- Settings › Remote support: the log (requests + sessions). a: {limit, month}
create or replace function bp_remote_log(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare lim int := least(500, greatest(1, coalesce((a->>'limit')::int, 200)));
begin
  if bp_role() is distinct from 'owner' and not bp_can('settings', 'view') then perform bp_raise('FORBIDDEN'); end if;
  perform bp_remote_tidy();
  return jsonb_build_object('rows', (select coalesce(jsonb_agg(x order by x->>'asked_at' desc), '[]') from (
      select bp_remote_session_json(s) || jsonb_build_object('request_no', r.no, 'category', r.category, 'body', left(r.body, 160), 'device_name', r.device_name,
             'requester_name', r.requester_name, 'request_status', r.status, 'solved', r.solved, 'rating', r.rating) x
        from remote_sessions s join remote_requests r on r.id = s.request_id
       where coalesce((a->>'month')::boolean, false) = false or s.asked_at > date_trunc('month', now())
       order by s.asked_at desc limit lim) q),
    'requests', (select coalesce(jsonb_agg(bp_remote_request_json(r) order by r.created_at desc), '[]') from
       (select * from remote_requests order by created_at desc limit lim) r));
end $$;

-- the STUN / TURN servers (both sides). Default: public STUN only.
create or replace function bp_remote_ice(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare v jsonb;
begin
  if auth.uid() is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if bp_role() is null and not bp_platform_is_admin(auth.uid()) and (bp_support_staff_of(auth.uid())).id is null then perform bp_raise('FORBIDDEN'); end if;
  select servers into v from platform_remote_ice where id = 1;
  return case when v is null or jsonb_array_length(v) = 0
    then '[{"urls":["stun:stun.l.google.com:19302","stun:stun.cloudflare.com:3478"]}]'::jsonb else v end;
end $$;

-- ============================================================================ the support desk (account.html)
-- the requests. a: {status: open|live|all}
create or replace function bp_remote_desk_list(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); st text := coalesce(nullif(a->>'status', ''), 'open');
begin
  perform bp_remote_tidy();
  return jsonb_build_object('me', me, 'requests', (select coalesce(jsonb_agg(bp_remote_request_json(r) order by
      case r.urgency when 'stopped' then 0 when 'high' then 1 else 2 end, r.created_at desc), '[]') from (
      select * from remote_requests where
        case st when 'open' then status in ('open','taken')
                when 'closed' then status in ('resolved','closed','cancelled') else true end
      order by created_at desc limit 200) r),
    'counts', jsonb_build_object('open', (select count(*) from remote_requests where status = 'open'),
      'taken', (select count(*) from remote_requests where status = 'taken'),
      'live', (select count(*) from remote_sessions where status in ('asked','owner_wait','active'))));
end $$;

create or replace function bp_remote_desk_get(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); r remote_requests;
begin
  perform bp_remote_tidy();
  select * into r from remote_requests where id = bp_uuid_or_null(a->>'id');
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  update remote_sessions set last_desk = now() where request_id = r.id and status = 'active' and tech_uid = auth.uid();
  return bp_remote_request_json(r, true) || jsonb_build_object('me_uid', auth.uid());
end $$;

-- take a request (assign it to me)
create or replace function bp_remote_desk_take(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); r remote_requests;
begin
  update remote_requests set status = case when status = 'open' then 'taken' else status end, tech_uid = auth.uid(), tech_name = me->>'name', updated_at = now()
   where id = bp_uuid_or_null(a->>'id') and status in ('open','taken') returning * into r;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  insert into remote_msgs(request_id, from_kind, name, body) values (r.id, 'system', null, 'استلم الطلب: ' || (me->>'name'));
  return bp_remote_request_json(r, true);
end $$;

-- ask the PC for a check / view / control. a: {id (request), kind}
create or replace function bp_remote_desk_ask(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); r remote_requests; s remote_sessions; c jsonb; k text := a->>'kind';
begin
  perform bp_remote_tidy();
  if k is null or k not in ('check','view','control') then perform bp_raise('INVALID_INPUT'); end if;
  select * into r from remote_requests where id = bp_uuid_or_null(a->>'id') and status in ('open','taken') for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  c := bp_remote_cfg();
  if c->>'support_mode' = 'off' and k <> 'check' then perform bp_raise('SUPPORT_OFF'); end if;
  if not (c->>'on')::boolean and k <> 'check' then perform bp_raise('REMOTE_OFF'); end if;
  if array_position(array['check','view','control'], k) > array_position(array['check','view','control'], c->>'max_kind') then perform bp_raise('KIND_NOT_ALLOWED'); end if;
  -- one live ask per request: a new one replaces it
  update remote_sessions set status = case when status = 'active' then 'ended' else 'refused' end, ended_at = now(), ended_by = 'tech', end_reason = 'replaced'
   where request_id = r.id and status in ('asked','owner_wait','active');
  insert into remote_sessions (request_id, device_user, device_code, kind, code, tech_uid, tech_name, deny_at)
  values (r.id, r.device_user, r.device_code, k, bp_remote_code(), auth.uid(), me->>'name', now() + make_interval(secs => (c->>'deny_s')::int + 10))
  returning * into s;
  update remote_requests set status = 'taken', tech_uid = coalesce(tech_uid, auth.uid()), tech_name = coalesce(tech_name, me->>'name'), updated_at = now() where id = r.id;
  perform bp_remote_note_log('remote.ask', r, jsonb_build_object('kind', k, 'tech', me->>'name'));
  if (c->>'unattended')::boolean then
    return bp_remote_start(s, k, '{}'::jsonb, 'وصول بدون موافقة', 'unattended');
  end if;
  return bp_remote_session_json(s);
end $$;

-- a live session's state for the desk (+ keeps it alive). a: {id, act}
create or replace function bp_remote_desk_session(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require();
begin
  return bp_remote_touch(a);
end $$;

-- chat / notes / close from the desk. a: {id, body} | {session_id, notes} | {id, close: resolved|closed}
create or replace function bp_remote_desk_msg(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); r remote_requests;
begin
  select * into r from remote_requests where id = bp_uuid_or_null(a->>'id');
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if coalesce(btrim(a->>'body'), '') = '' then perform bp_raise('BODY_REQUIRED'); end if;
  insert into remote_msgs(request_id, from_kind, name, body) values (r.id, 'tech', me->>'name', left(btrim(a->>'body'), 1000));
  update remote_requests set updated_at = now(), tech_uid = coalesce(tech_uid, auth.uid()), tech_name = coalesce(tech_name, me->>'name'),
         status = case when status = 'open' then 'taken' else status end where id = r.id;
  return bp_remote_msgs_json(r.id);
end $$;

create or replace function bp_remote_desk_notes(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); s remote_sessions;
begin
  update remote_sessions set notes = left(coalesce(a->>'notes', ''), 4000) where id = bp_uuid_or_null(a->>'session_id') returning * into s;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  return bp_remote_session_json(s);
end $$;

create or replace function bp_remote_desk_close(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare me jsonb := bp_support_require(); r remote_requests; st text := case when a->>'status' = 'closed' then 'closed' else 'resolved' end;
begin
  update remote_sessions set status = case when status = 'active' then 'ended' else 'refused' end, ended_at = now(), ended_by = 'tech', end_reason = 'closed'
   where request_id = bp_uuid_or_null(a->>'id') and status in ('asked','owner_wait','active');
  update remote_requests set status = st, resolved_at = now(), updated_at = now() where id = bp_uuid_or_null(a->>'id') returning * into r;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  insert into remote_msgs(request_id, from_kind, name, body) values (r.id, 'system', null,
    case st when 'resolved' then 'تم حل الطلب · ' else 'أُغلق الطلب · ' end || (me->>'name'));
  return bp_remote_request_json(r, true);
end $$;

-- the STUN / TURN list (platform admin). a: {servers: [{urls, username?, credential?}]}
create or replace function bp_remote_ice_set(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare v jsonb := coalesce(a->'servers', '[]'::jsonb);
begin
  if not bp_platform_is_admin(auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  perform bp_platform_require_secure();
  if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) > 6 or length(v::text) > 4000 then perform bp_raise('INVALID_INPUT'); end if;
  if exists (select 1 from jsonb_array_elements(v) e where jsonb_typeof(e) <> 'object' or not (e ? 'urls')) then perform bp_raise('INVALID_INPUT'); end if;
  insert into platform_remote_ice(id, servers, updated_at) values (1, v, now()) on conflict (id) do update set servers = excluded.servers, updated_at = now();
  return jsonb_build_object('ok', true, 'count', jsonb_array_length(v));
end $$;

-- ============================================================================ Realtime: only the PC and the technician of an active session
create or replace function bp_remote_member(t text) returns boolean language plpgsql stable security definer set search_path = public as $$
declare v uuid;
begin
  if t is null or t !~ '^bp-remote:[0-9a-f-]{36}$' then return false; end if;
  v := bp_uuid_or_null(substr(t, 11));
  if v is null then return false; end if;
  return exists (select 1 from remote_sessions s where s.id = v and s.status = 'active' and s.kind <> 'check' and auth.uid() in (s.device_user, s.tech_uid));
end $$;

do $$ begin
  if exists (select 1 from pg_namespace where nspname = 'realtime') and exists (select 1 from pg_tables where schemaname = 'realtime' and tablename = 'messages') then
    execute 'drop policy if exists "bp remote read" on realtime.messages';
    execute 'drop policy if exists "bp remote write" on realtime.messages';
    execute 'create policy "bp remote read" on realtime.messages for select to authenticated using (public.bp_remote_member((select realtime.topic())))';
    execute 'create policy "bp remote write" on realtime.messages for insert to authenticated with check (public.bp_remote_member((select realtime.topic())))';
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_remote_request(jsonb)','bp_remote_mine(jsonb)','bp_remote_decide(jsonb)','bp_remote_touch(jsonb)','bp_remote_end(jsonb)',
                           'bp_remote_result(jsonb)','bp_remote_msg(jsonb)','bp_remote_rate(jsonb)','bp_remote_owner_pending(jsonb)','bp_remote_owner_decide(jsonb)',
                           'bp_remote_log(jsonb)','bp_remote_ice(jsonb)','bp_remote_desk_list(jsonb)','bp_remote_desk_get(jsonb)','bp_remote_desk_take(jsonb)',
                           'bp_remote_desk_ask(jsonb)','bp_remote_desk_session(jsonb)','bp_remote_desk_msg(jsonb)','bp_remote_desk_notes(jsonb)',
                           'bp_remote_desk_close(jsonb)','bp_remote_ice_set(jsonb)','bp_remote_member(text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_remote_cfg()','bp_remote_shop()','bp_remote_may_request(text)','bp_remote_code()','bp_remote_tidy()',
                           'bp_remote_session_json(remote_sessions,boolean)','bp_remote_msgs_json(uuid)','bp_remote_request_json(remote_requests,boolean)',
                           'bp_remote_note_log(text,remote_requests,jsonb,text)','bp_remote_start(remote_sessions,text,jsonb,text,text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
