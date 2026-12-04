const e=`-- 0055: the platform's IT support team and support tickets.
--   platform_support_staff  the owner's support team. Each member signs in like everyone else (Google only, Google
--                           Authenticator, PIN), with the Gmail the owner added. Roles:
--                             lead        every ticket; assigns to anyone; changes priority; closes
--                             agent       every ticket; takes a ticket (assigns it to self); replies; changes status
--                             technician  only the tickets assigned to them; replies; changes status
--                           The owner (a platform admin) can do everything a lead can, and manages the team.
--                           A member sees only the support desk: no clients' trials, packages or settings.
--   platform_tickets        a support request. A trial client opens one from their account page; the owner or the
--                           team can open one for a client (a phone call, WhatsApp). Status: open, in_progress,
--                           waiting (on the client), resolved, closed. Priority: low, normal, high, urgent.
--   platform_ticket_notes   the conversation of a ticket. internal = a team-only note (the client never sees it).
--   Attachments: a private Storage bucket 'support' (10 MB a file, at most 5 a message), paths <ticket id>/<file>.
--                           Only the ticket's client and the desk members who may see the ticket upload or read them.
--                           The files of a message are listed on it (files: [{ path, name, size, type }]).
--   remote_id               the client's RustDesk ID, so a technician can connect to their device.
--   bp_platform_me gives { support: { id, name, role } } and access 'support' for a team member.
--   bp_auth_access_token_hook lets an active team member sign in (0044 refused anyone without a shop, admin or trial).

-- ---------- tables ----------
create table if not exists platform_support_staff (
  id uuid primary key default gen_random_uuid(),
  email text not null check (length(email) between 3 and 254),
  email_key text not null unique,
  name text not null check (length(btrim(name)) between 1 and 80),
  role text not null default 'agent' check (role in ('lead', 'agent', 'technician')),
  active boolean not null default true,
  user_id uuid references auth.users(id) on delete set null, -- the Google account, on its first sign-in
  claimed_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists platform_tickets (
  id uuid primary key default gen_random_uuid(),
  no bigint generated always as identity unique,
  client_id uuid references platform_clients(id) on delete set null,
  opened_by uuid,
  requester_name text check (requester_name is null or length(requester_name) <= 120),
  requester_email text check (requester_email is null or length(requester_email) <= 254),
  phone text check (phone is null or length(phone) <= 40),
  subject text not null check (length(btrim(subject)) between 1 and 140),
  body text not null check (length(btrim(body)) between 1 and 4000),
  category text not null default 'other' check (category in ('pos', 'hardware', 'printer', 'payments', 'account', 'billing', 'other')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'waiting', 'resolved', 'closed')),
  assignee uuid references platform_support_staff(id) on delete set null,
  files jsonb not null default '[]',
  remote_id text check (remote_id is null or remote_id ~ '^[A-Za-z0-9_-]{4,40}$'),
  first_reply_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists platform_tickets_status on platform_tickets(status, updated_at desc);
create index if not exists platform_tickets_client on platform_tickets(client_id, created_at desc);
create index if not exists platform_tickets_assignee on platform_tickets(assignee, status);

create table if not exists platform_ticket_notes (
  id bigint generated always as identity primary key,
  ticket_id uuid not null references platform_tickets(id) on delete cascade,
  author_id uuid,
  author_kind text not null check (author_kind in ('client', 'staff', 'owner')),
  author_name text,
  body text not null default '' check (length(body) <= 4000),
  files jsonb not null default '[]',
  internal boolean not null default false,
  at timestamptz not null default now(),
  check (btrim(body) <> '' or jsonb_array_length(files) > 0)
);
create index if not exists platform_ticket_notes_ticket on platform_ticket_notes(ticket_id, id);

do $$ declare t text; begin
  foreach t in array array['platform_support_staff','platform_tickets','platform_ticket_notes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

-- ---------- helpers ----------
-- the active team member of this auth user (by the Google account's e-mail), or an empty row
create or replace function bp_support_staff_of(uid uuid) returns platform_support_staff
language sql stable security definer set search_path = public as $$
  select s.* from platform_support_staff s join auth.users u on u.id = uid
  where s.active and s.email_key = bp_email_key(u.email) and bp_platform_google(uid)
  limit 1
$$;

-- who is working the desk: { uid, owner, staff_id, role, name }. FORBIDDEN for anyone else. Needs the secure sign-in.
create or replace function bp_support_require() returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := auth.uid(); s platform_support_staff; em text;
begin
  if uid is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if bp_platform_is_admin(uid) then
    perform bp_platform_require_secure();
    select email into em from auth.users where id = uid;
    return jsonb_build_object('uid', uid, 'owner', true, 'staff_id', null, 'role', 'owner', 'name', coalesce(split_part(em, '@', 1), ''));
  end if;
  s := bp_support_staff_of(uid);
  if s.id is null then perform bp_raise('FORBIDDEN'); end if;
  perform bp_platform_require_secure();
  if s.user_id is null then update platform_support_staff set user_id = uid, claimed_at = now() where id = s.id; end if;
  return jsonb_build_object('uid', uid, 'owner', false, 'staff_id', s.id, 'role', s.role, 'name', s.name);
end $$;

create or replace function bp_support_staff_json(s platform_support_staff) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', s.id, 'email', s.email, 'name', s.name, 'role', s.role, 'active', s.active,
    'signed_in', s.user_id is not null, 'created_at', s.created_at,
    'open', (select count(*) from platform_tickets t where t.assignee = s.id and t.status in ('open', 'in_progress', 'waiting')))
$$;

create or replace function bp_support_ticket_json(t platform_tickets, staff boolean) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', t.id, 'no', t.no, 'subject', t.subject, 'body', t.body, 'category', t.category, 'priority', t.priority,
    'status', t.status, 'created_at', t.created_at, 'updated_at', t.updated_at, 'resolved_at', t.resolved_at,
    'requester_name', t.requester_name, 'requester_email', t.requester_email, 'phone', t.phone, 'files', t.files, 'remote_id', t.remote_id)
  || case when not staff then '{}'::jsonb else jsonb_build_object(
    'client', (select jsonb_build_object('id', c.id, 'name', c.name, 'business_type', c.business_type, 'package', c.package) from platform_clients c where c.id = t.client_id),
    'assignee', (select jsonb_build_object('id', s.id, 'name', s.name, 'role', s.role) from platform_support_staff s where s.id = t.assignee),
    'first_reply_at', t.first_reply_at,
    'notes_count', (select count(*) from platform_ticket_notes n where n.ticket_id = t.id)) end
$$;

create or replace function bp_support_notes_json(tid uuid, staff boolean) returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'kind', n.author_kind, 'name', n.author_name, 'body', n.body, 'files', n.files, 'internal', n.internal, 'at', n.at) order by n.id), '[]')
  from platform_ticket_notes n where n.ticket_id = tid and (staff or not n.internal)
$$;

create or replace function bp_support_pick(v text, allowed text[], dflt text, err text) returns text language plpgsql immutable set search_path = public as $$
begin
  if v is null or btrim(v) = '' then return dflt; end if;
  if not (lower(btrim(v)) = any(allowed)) then perform bp_raise(err); end if;
  return lower(btrim(v));
end $$;

-- may this desk member see / work this ticket? (a technician: only their own)
create or replace function bp_support_can(me jsonb, t platform_tickets) returns boolean language sql immutable set search_path = public as $$
  select t.id is not null and (me->>'role' in ('owner', 'lead', 'agent') or (t.assignee is not null and t.assignee::text = me->>'staff_id'))
$$;

-- a RustDesk ID as stored (null when empty), or INVALID_REMOTE_ID
create or replace function bp_support_remote(v text) returns text language plpgsql immutable set search_path = public as $$
declare x text := nullif(regexp_replace(coalesce(v, ''), '\\s', '', 'g'), '');
begin
  if x is not null and x !~ '^[A-Za-z0-9_-]{4,40}$' then perform bp_raise('INVALID_REMOTE_ID'); end if;
  return x;
end $$;

-- may the signed-in person upload (w) / read this Storage object of the 'support' bucket? (<ticket id>/<file>)
create or replace function bp_support_file_ok(obj text, w boolean) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare uid uuid := auth.uid(); t platform_tickets; tr platform_trials; me jsonb; s platform_support_staff;
begin
  if uid is null or split_part(obj, '/', 2) = '' or split_part(obj, '/', 3) <> '' or bp_platform_lock_state() <> 'open' then return false; end if;
  select * into t from platform_tickets where id = bp_uuid_or_null(split_part(obj, '/', 1));
  if t.id is null or (w and t.status = 'closed') then return false; end if;
  if bp_platform_is_admin(uid) then return true; end if;
  s := bp_support_staff_of(uid);
  if s.id is not null then
    me := jsonb_build_object('role', s.role, 'staff_id', s.id);
    return bp_support_can(me, t);
  end if;
  tr := bp_platform_trial_of(uid);
  return tr.id is not null and tr.client_id = t.client_id and bp_platform_trial_live(uid);
end $$;

-- the files of one message, checked: uploaded to this ticket's folder, at most 5 -> [{ path, name, size, type }]
create or replace function bp_support_files_check(tid uuid, v jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f jsonb; out jsonb := '[]'; pth text; sz bigint;
begin
  if v is null or jsonb_typeof(v) = 'null' then return '[]'; end if;
  if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) > 5 then perform bp_raise('INVALID_FILES'); end if;
  for f in select e from jsonb_array_elements(v) e loop
    pth := coalesce(f->>'path', '');
    if jsonb_typeof(f) <> 'object' or split_part(pth, '/', 1) <> tid::text or split_part(pth, '/', 2) = '' or split_part(pth, '/', 3) <> ''
       or not exists (select 1 from storage.objects o where o.bucket_id = 'support' and o.name = pth) then perform bp_raise('INVALID_FILES'); end if;
    select coalesce((o.metadata->>'size')::bigint, 0) into sz from storage.objects o where o.bucket_id = 'support' and o.name = pth;
    out := out || jsonb_build_array(jsonb_build_object('path', pth, 'name', left(coalesce(nullif(btrim(f->>'name'), ''), split_part(pth, '/', 2)), 120),
      'size', greatest(sz, coalesce((f->>'size')::bigint, 0)), 'type', left(coalesce(f->>'type', ''), 80)));
  end loop;
  return out;
end $$;

-- ---------- the team (owner manages; a lead can see it) ----------
create or replace function bp_support_staff_list(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare me jsonb := bp_support_require();
begin
  return coalesce((select jsonb_agg(bp_support_staff_json(s) order by s.active desc, s.role, s.name) from platform_support_staff s
    where me->>'role' in ('owner', 'lead', 'agent') or s.active), '[]');
end $$;

-- { id?, email, name, role, active? } -> the member. Owner only.
create or replace function bp_support_staff_save(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); sid uuid := bp_uuid_or_null(a->>'id'); s platform_support_staff;
  em text := lower(btrim(coalesce(a->>'email', ''))); nm text := btrim(coalesce(a->>'name', ''));
  rl text := bp_support_pick(a->>'role', array['lead', 'agent', 'technician'], 'agent', 'INVALID_ROLE');
  act boolean := coalesce((a->>'active')::boolean, true);
begin
  if em !~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' or length(em) > 254 then perform bp_raise('INVALID_EMAIL'); end if;
  if length(nm) not between 1 and 80 then perform bp_raise('INVALID_NAME'); end if;
  if exists (select 1 from platform_support_staff x where x.email_key = bp_email_key(em) and x.id is distinct from sid) then perform bp_raise('STAFF_EXISTS'); end if;
  if sid is null then
    insert into platform_support_staff(email, email_key, name, role, active, created_by) values (em, bp_email_key(em), nm, rl, act, uid) returning * into s;
    perform bp_platform_log('support.staff_added', null, null, jsonb_build_object('email', em, 'role', rl));
  else
    update platform_support_staff set email = em, email_key = bp_email_key(em), name = nm, role = rl, active = act, updated_at = now(),
      user_id = case when email_key = bp_email_key(em) then user_id else null end
      where id = sid returning * into s;
    if s.id is null then perform bp_raise('NOT_FOUND'); end if;
    if not act then update platform_tickets set assignee = null, updated_at = now() where assignee = s.id and status in ('open', 'in_progress', 'waiting'); end if;
    perform bp_platform_log('support.staff_changed', null, null, jsonb_build_object('email', em, 'role', rl, 'active', act));
  end if;
  return bp_support_staff_json(s);
end $$;

-- ---------- tickets: the desk ----------
-- { status?: 'active' (default: open+in_progress+waiting) | 'done' | 'all' | one status, mine?: bool }
create or replace function bp_support_tickets_list(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare me jsonb := bp_support_require(); st text := coalesce(nullif(a->>'status', ''), 'active'); mine boolean := coalesce((a->>'mine')::boolean, false);
begin
  return jsonb_build_object(
    'me', me - 'uid',
    'tickets', coalesce((select jsonb_agg(bp_support_ticket_json(t, true) order by
        case t.priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end, t.updated_at desc)
      from platform_tickets t
      where bp_support_can(me, t)
        and (not mine or t.assignee::text = me->>'staff_id')
        and case st when 'active' then t.status in ('open', 'in_progress', 'waiting') when 'done' then t.status in ('resolved', 'closed')
                    when 'all' then true else t.status = st end), '[]'),
    'counts', (select jsonb_build_object(
        'open', count(*) filter (where t.status = 'open'),
        'in_progress', count(*) filter (where t.status = 'in_progress'),
        'waiting', count(*) filter (where t.status = 'waiting'),
        'unassigned', count(*) filter (where t.assignee is null and t.status in ('open', 'in_progress', 'waiting')),
        'urgent', count(*) filter (where t.priority = 'urgent' and t.status in ('open', 'in_progress', 'waiting')),
        'resolved_7d', count(*) filter (where t.resolved_at > now() - interval '7 days'),
        'first_reply_h', round((extract(epoch from avg(t.first_reply_at - t.created_at) filter (where t.first_reply_at > now() - interval '30 days')) / 3600)::numeric, 1))
      from platform_tickets t where bp_support_can(me, t)));
end $$;

create or replace function bp_support_ticket_get(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare me jsonb := bp_support_require(); t platform_tickets;
begin
  select * into t from platform_tickets where id = bp_uuid_or_null(a->>'id');
  if not bp_support_can(me, t) then perform bp_raise('NOT_FOUND'); end if;
  return bp_support_ticket_json(t, true) || jsonb_build_object('notes', bp_support_notes_json(t.id, true));
end $$;

-- { id, status?, priority?, assignee? (a member id, '' = nobody, 'me') }
create or replace function bp_support_ticket_update(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare me jsonb := bp_support_require(); t platform_tickets; r text := me->>'role'; st text; pr text; asg uuid; changes jsonb := '{}';
begin
  select * into t from platform_tickets where id = bp_uuid_or_null(a->>'id') for update;
  if not bp_support_can(me, t) then perform bp_raise('NOT_FOUND'); end if;
  if a ? 'status' then
    st := bp_support_pick(a->>'status', array['open', 'in_progress', 'waiting', 'resolved', 'closed'], t.status, 'INVALID_STATUS');
    if st = 'closed' and r not in ('owner', 'lead') then perform bp_raise('FORBIDDEN'); end if;
    if st <> t.status then changes := changes || jsonb_build_object('status', st); end if;
  end if;
  if a ? 'priority' then
    pr := bp_support_pick(a->>'priority', array['low', 'normal', 'high', 'urgent'], t.priority, 'INVALID_PRIORITY');
    if pr <> t.priority and r not in ('owner', 'lead') then perform bp_raise('FORBIDDEN'); end if;
    if pr <> t.priority then changes := changes || jsonb_build_object('priority', pr); end if;
  end if;
  if a ? 'assignee' then
    if coalesce(a->>'assignee', '') = '' then asg := null;
    elsif a->>'assignee' = 'me' then asg := bp_uuid_or_null(me->>'staff_id'); if asg is null then perform bp_raise('NOT_STAFF'); end if;
    else asg := bp_uuid_or_null(a->>'assignee');
      if asg is null or not exists (select 1 from platform_support_staff s where s.id = asg and s.active) then perform bp_raise('NOT_FOUND'); end if;
    end if;
    if asg is distinct from t.assignee then
      -- agents take a ticket for themselves (or let it go); technicians cannot reassign; lead / owner: anyone
      if r = 'technician' or (r = 'agent' and asg is not null and asg::text <> me->>'staff_id')
         or (r = 'agent' and asg is null and coalesce(t.assignee::text, '') <> me->>'staff_id') then perform bp_raise('FORBIDDEN'); end if;
      changes := changes || jsonb_build_object('assignee', coalesce(asg::text, ''));
    end if;
  end if;
  if changes = '{}'::jsonb then return bp_support_ticket_json(t, true) || jsonb_build_object('notes', bp_support_notes_json(t.id, true)); end if;
  update platform_tickets set
    status = coalesce(changes->>'status', status),
    priority = coalesce(changes->>'priority', priority),
    assignee = case when changes ? 'assignee' then bp_uuid_or_null(changes->>'assignee') else assignee end,
    resolved_at = case when coalesce(changes->>'status', status) in ('resolved', 'closed') then coalesce(resolved_at, now()) else null end,
    updated_at = now()
  where id = t.id returning * into t;
  perform bp_platform_log('support.ticket_changed', t.client_id, null, changes || jsonb_build_object('ticket', t.no));
  return bp_support_ticket_json(t, true) || jsonb_build_object('notes', bp_support_notes_json(t.id, true));
end $$;

-- the desk opens a ticket for a client (a call, a WhatsApp): { client_id?, requester_name?, phone?, subject, body, category?, priority? }
create or replace function bp_support_ticket_new(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare me jsonb := bp_support_require(); t platform_tickets; c platform_clients;
begin
  if me->>'role' = 'technician' then perform bp_raise('FORBIDDEN'); end if;
  if coalesce(a->>'client_id', '') <> '' then
    select * into c from platform_clients where id = bp_uuid_or_null(a->>'client_id');
    if c.id is null then perform bp_raise('NOT_FOUND'); end if;
  end if;
  insert into platform_tickets(client_id, opened_by, requester_name, requester_email, phone, subject, body, category, priority, assignee)
  values (c.id, auth.uid(), coalesce(nullif(btrim(a->>'requester_name'), ''), c.name), c.contact_email, coalesce(nullif(btrim(a->>'phone'), ''), c.phone),
    btrim(coalesce(a->>'subject', '')), btrim(coalesce(a->>'body', '')),
    bp_support_pick(a->>'category', array['pos', 'hardware', 'printer', 'payments', 'account', 'billing', 'other'], 'other', 'INVALID_CATEGORY'),
    bp_support_pick(a->>'priority', array['low', 'normal', 'high', 'urgent'], 'normal', 'INVALID_PRIORITY'),
    case when me->>'role' = 'agent' then bp_uuid_or_null(me->>'staff_id') end)
  returning * into t;
  perform bp_platform_log('support.ticket_opened', t.client_id, null, jsonb_build_object('ticket', t.no, 'by', 'desk'));
  return bp_support_ticket_json(t, true) || jsonb_build_object('notes', '[]'::jsonb);
end $$;

-- ---------- tickets: the client (a person with a trial, signed in) ----------
-- the client of this signed-in person (their open trial), after the secure sign-in
create or replace function bp_support_client() returns platform_trials
language plpgsql volatile security definer set search_path = public as $$
declare t platform_trials := bp_platform_trial_of(auth.uid());
begin
  if auth.uid() is null then perform bp_raise('AUTH_EXPIRED'); end if;
  if t.id is null then perform bp_raise('FORBIDDEN'); end if;
  perform bp_platform_require_secure();
  return t;
end $$;

-- { subject, body, category?, priority? (low | normal | high | urgent), phone? }; 10 open requests at most
create or replace function bp_support_open(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare tr platform_trials := bp_support_client(); c platform_clients; t platform_tickets; em text;
begin
  select * into c from platform_clients where id = tr.client_id;
  if (select count(*) from platform_tickets x where x.client_id = c.id and x.status in ('open', 'in_progress', 'waiting')) >= 10 then perform bp_raise('TOO_MANY_TICKETS'); end if;
  select email into em from auth.users where id = auth.uid();
  insert into platform_tickets(client_id, opened_by, requester_name, requester_email, phone, subject, body, category, priority, remote_id)
  values (c.id, auth.uid(), c.name, em, coalesce(nullif(btrim(a->>'phone'), ''), c.phone),
    btrim(coalesce(a->>'subject', '')), btrim(coalesce(a->>'body', '')),
    bp_support_pick(a->>'category', array['pos', 'hardware', 'printer', 'payments', 'account', 'billing', 'other'], 'other', 'INVALID_CATEGORY'),
    bp_support_pick(a->>'priority', array['low', 'normal', 'high', 'urgent'], 'normal', 'INVALID_PRIORITY'),
    bp_support_remote(a->>'remote_id'))
  returning * into t;
  perform bp_platform_log('support.ticket_opened', c.id, tr.id, jsonb_build_object('ticket', t.no, 'by', 'client'));
  return bp_support_ticket_json(t, false) || jsonb_build_object('notes', '[]'::jsonb);
end $$;

-- the client's tickets, newest first, with the replies the team sent (never internal notes)
create or replace function bp_support_mine(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare tr platform_trials := bp_support_client();
begin
  return coalesce((select jsonb_agg(bp_support_ticket_json(t, false) || jsonb_build_object('notes', bp_support_notes_json(t.id, false)) order by t.created_at desc)
    from (select * from platform_tickets x where x.client_id = tr.client_id order by x.created_at desc limit 50) t), '[]');
end $$;

-- ---------- replies (client or desk) ----------
-- { id, body, internal? (desk only) }. A client's reply reopens a waiting / resolved ticket; a desk reply to the
-- client on an open ticket marks the first reply.
create or replace function bp_support_reply(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := auth.uid(); t platform_tickets; me jsonb; tr platform_trials; desk boolean; internal boolean := false; b text := btrim(coalesce(a->>'body', '')); fs jsonb;
begin
  if uid is null then perform bp_raise('AUTH_EXPIRED'); end if;
  select * into t from platform_tickets where id = bp_uuid_or_null(a->>'id') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  desk := bp_platform_is_admin(uid) or (bp_support_staff_of(uid)).id is not null;
  fs := bp_support_files_check(t.id, a->'files');
  if length(b) > 4000 or (b = '' and jsonb_array_length(fs) = 0) then perform bp_raise('INVALID_BODY'); end if;
  if desk then
    me := bp_support_require();
    if not bp_support_can(me, t) then perform bp_raise('NOT_FOUND'); end if;
    internal := coalesce((a->>'internal')::boolean, false);
    insert into platform_ticket_notes(ticket_id, author_id, author_kind, author_name, body, files, internal)
    values (t.id, uid, case when (me->>'owner')::boolean then 'owner' else 'staff' end, me->>'name', b, fs, internal);
    update platform_tickets set updated_at = now(),
      first_reply_at = case when internal then first_reply_at else coalesce(first_reply_at, now()) end,
      status = case when not internal and status = 'open' then 'in_progress' else status end
    where id = t.id returning * into t;
    return bp_support_ticket_json(t, true) || jsonb_build_object('notes', bp_support_notes_json(t.id, true));
  end if;
  tr := bp_support_client();
  if t.client_id is distinct from tr.client_id then perform bp_raise('NOT_FOUND'); end if;
  if t.status = 'closed' then perform bp_raise('TICKET_CLOSED'); end if;
  insert into platform_ticket_notes(ticket_id, author_id, author_kind, author_name, body, files) values (t.id, uid, 'client', t.requester_name, b, fs);
  update platform_tickets set updated_at = now(), resolved_at = null,
    status = case when status in ('waiting', 'resolved') then 'open' else status end
  where id = t.id returning * into t;
  return bp_support_ticket_json(t, false) || jsonb_build_object('notes', bp_support_notes_json(t.id, false));
end $$;

-- the first message of a new ticket gets its files after they are uploaded (the folder needs the ticket's id);
-- the client can also set or change their RustDesk ID: { id, files?, remote_id? }
create or replace function bp_support_attach(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := auth.uid(); t platform_tickets; tr platform_trials; desk boolean; fs jsonb;
begin
  if uid is null then perform bp_raise('AUTH_EXPIRED'); end if;
  select * into t from platform_tickets where id = bp_uuid_or_null(a->>'id') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  desk := bp_platform_is_admin(uid) or (bp_support_staff_of(uid)).id is not null;
  if desk then
    if not bp_support_can(bp_support_require(), t) then perform bp_raise('NOT_FOUND'); end if;
  else
    tr := bp_support_client();
    if t.client_id is distinct from tr.client_id then perform bp_raise('NOT_FOUND'); end if;
  end if;
  if a ? 'files' then
    if t.opened_by is distinct from uid then perform bp_raise('FORBIDDEN'); end if;
    fs := bp_support_files_check(t.id, a->'files');
    if jsonb_array_length(t.files) + jsonb_array_length(fs) > 5 then perform bp_raise('INVALID_FILES'); end if;
    update platform_tickets set files = files || fs, updated_at = now() where id = t.id returning * into t;
  end if;
  if a ? 'remote_id' then
    update platform_tickets set remote_id = bp_support_remote(a->>'remote_id'), updated_at = now() where id = t.id returning * into t;
  end if;
  return bp_support_ticket_json(t, desk) || jsonb_build_object('notes', bp_support_notes_json(t.id, desk));
end $$;

-- ---------- Storage: the 'support' bucket ----------
insert into storage.buckets (id, name, public, file_size_limit) values ('support', 'support', false, 10485760)
  on conflict (id) do update set public = false, file_size_limit = 10485760;
drop policy if exists "support files read" on storage.objects;
create policy "support files read" on storage.objects for select to authenticated
  using (bucket_id = 'support' and bp_support_file_ok(name, false));
drop policy if exists "support files upload" on storage.objects;
create policy "support files upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'support' and bp_support_file_ok(name, true));

-- ---------- who am I: + support ----------
alter function bp_platform_me(jsonb) rename to bp_platform_me_0045;
create or replace function bp_platform_me(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb := bp_platform_me_0045(a); s platform_support_staff := bp_support_staff_of(auth.uid());
begin
  if s.id is not null then
    r := r || jsonb_build_object('support', jsonb_build_object('id', s.id, 'name', s.name, 'role', s.role));
    if r->>'access' = 'none' then r := r || jsonb_build_object('access', 'support'); end if;
  end if;
  return r;
end $$;

-- ---------- sign-in: an active team member may get a token ----------
alter function bp_auth_access_token_hook(jsonb) rename to bp_auth_access_token_hook_0044;
create or replace function bp_auth_access_token_hook(event jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(event->>'user_id');
begin
  if uid is not null and (bp_support_staff_of(uid)).id is not null then return jsonb_build_object('claims', event->'claims'); end if;
  return bp_auth_access_token_hook_0044(event);
end $$;

-- ---------- grants ----------
do $$ declare f text; begin
  foreach f in array array['bp_platform_me(jsonb)','bp_support_staff_list(jsonb)','bp_support_staff_save(jsonb)','bp_support_tickets_list(jsonb)',
      'bp_support_ticket_get(jsonb)','bp_support_ticket_update(jsonb)','bp_support_ticket_new(jsonb)','bp_support_open(jsonb)','bp_support_mine(jsonb)','bp_support_reply(jsonb)','bp_support_attach(jsonb)',
      'bp_support_file_ok(text,boolean)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_platform_me_0045(jsonb)','bp_support_staff_of(uuid)','bp_support_require()','bp_support_staff_json(platform_support_staff)',
      'bp_support_ticket_json(platform_tickets,boolean)','bp_support_notes_json(uuid,boolean)','bp_support_pick(text,text[],text,text)',
      'bp_support_can(jsonb,platform_tickets)','bp_support_client()','bp_support_files_check(uuid,jsonb)','bp_support_remote(text)','bp_auth_access_token_hook_0044(jsonb)','bp_auth_access_token_hook(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant execute on function bp_auth_access_token_hook(jsonb) to supabase_auth_admin;
    grant execute on function bp_auth_access_token_hook_0044(jsonb) to supabase_auth_admin;
  end if;
end $$;
`;export{e as default};
