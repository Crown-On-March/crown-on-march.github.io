const e=`-- 2.3 (approved 2026-12-03, previews phone-scanner-previews 1-10): a phone as the barcode scanner of a PC.
--  * scan_links: one row per phone <-> PC link. The PC opens a row ('open') with a 6-digit code and a QR token, renewed
--    while it runs (code_min); a phone of the same shop claims it:
--      - by the QR token or the code -> 'active' at once;
--      - by picking the PC from the list (bp_scanlink_pcs) -> 'pending' until the PC allows it (approve_list), else active.
--    Who may: sales_rules.scanlink.roles (founders always; staff by role preset). A role without 'any' may only link to
--    a PC where the same person is signed in (pc_actor).
--  * The scans themselves never touch a table: both members join the Realtime broadcast topic 'bp-scan:<link id>' as
--    a private channel. The realtime.messages policies below let only the PC that opened the link and the phone that
--    claimed it read or write that topic, and only while the link is live.
--  * A link ends when either side ends it, the phone person signs out, it is idle for idle_min, the owner disconnects
--    it in Settings, or the PC opens a new one for a phone that already had one. Rows stay as the pairing log.
-- Safe to run twice.

create table if not exists scan_links (
  id uuid primary key default gen_random_uuid(),
  pc_user uuid not null,                 -- the PC's cloud account (device / owner) that opened it
  pc_device text, pc_name text not null default '', pc_actor uuid, pc_actor_name text, pc_page text,
  code text, token text, code_until timestamptz,
  phone_user uuid, phone_name text, phone_device text,
  status text not null default 'open' check (status in ('open','pending','active','ended','refused')),
  via text check (via is null or via in ('qr','code','list')),
  scans int not null default 0,
  created_at timestamptz not null default now(), claimed_at timestamptz, last_at timestamptz not null default now(),
  ended_at timestamptz, end_reason text
);
create index if not exists scan_links_live on scan_links (status, last_at);
create index if not exists scan_links_code on scan_links (code) where status = 'open';
alter table scan_links enable row level security;
revoke all on scan_links from anon, authenticated;

create or replace function bp_scanlink_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'on', coalesce((bp_sale_rules()->'scanlink'->>'on')::boolean, true),
    'methods', coalesce(bp_sale_rules()->'scanlink'->>'methods', 'all'),
    'approve_list', coalesce((bp_sale_rules()->'scanlink'->>'approve_list')::boolean, true),
    'code_min', least(10, greatest(1, coalesce((bp_sale_rules()->'scanlink'->>'code_min')::int, 2))),
    'idle_min', least(480, greatest(0, coalesce((bp_sale_rules()->'scanlink'->>'idle_min')::int, 30))),
    'max_phones', least(5, greatest(1, coalesce((bp_sale_rules()->'scanlink'->>'max_phones')::int, 2))),
    'roles', coalesce(bp_sale_rules()->'scanlink'->'roles', '{}'::jsonb))
$$;

-- may the caller use a phone as a scanner: {use, any}. Defaults match shared/scanlink.mjs.
create or replace function bp_scanlink_rule() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); p text; c jsonb := bp_scanlink_cfg(); d jsonb;
begin
  if r is null or not (c->>'on')::boolean then return jsonb_build_object('use', false, 'any', false); end if;
  if r = 'owner' then return jsonb_build_object('use', true, 'any', true); end if;
  if r <> 'staff' then return jsonb_build_object('use', false, 'any', false); end if;
  select coalesce(preset, 'custom') into p from staff_access where id = auth.uid() and active = 1 and deleted_at is null;
  if p is null then return jsonb_build_object('use', false, 'any', false); end if;
  if p not in ('supervisor','cashier','accountant','custom') then p := 'custom'; end if;
  d := case p when 'supervisor' then '{"use":true,"any":true}'::jsonb else '{"use":true,"any":false}'::jsonb end;
  return jsonb_build_object('use', coalesce((c->'roles'->p->>'use')::boolean, (d->>'use')::boolean),
                            'any', coalesce((c->'roles'->p->>'any')::boolean, (d->>'any')::boolean));
end $$;

-- end links that went quiet (idle_min) and PC adverts nobody renewed for 3 minutes
create or replace function bp_scanlink_tidy() returns void language plpgsql security definer set search_path = public as $$
declare idle int := (bp_scanlink_cfg()->>'idle_min')::int;
begin
  update scan_links set status = 'ended', ended_at = now(), end_reason = 'stale', code = null, token = null
   where status = 'open' and last_at < now() - interval '3 minutes';
  update scan_links set status = 'ended', ended_at = now(), end_reason = 'idle'
   where status in ('pending','active') and idle > 0 and last_at < now() - make_interval(mins => idle);
  update scan_links set status = 'refused', ended_at = now(), end_reason = 'no_answer'
   where status = 'pending' and claimed_at < now() - interval '2 minutes';
end $$;

create or replace function bp_scanlink_json(l scan_links, mine boolean default false) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', l.id, 'pc_name', l.pc_name, 'pc_actor_name', l.pc_actor_name, 'pc_page', l.pc_page, 'phone_name', l.phone_name,
    'status', l.status, 'via', l.via, 'scans', l.scans, 'created_at', l.created_at, 'claimed_at', l.claimed_at, 'last_at', l.last_at,
    'ended_at', l.ended_at, 'end_reason', l.end_reason)
  || case when mine then jsonb_build_object('code', l.code, 'token', l.token, 'code_until', l.code_until) else '{}'::jsonb end
$$;

-- PC: open (or renew) its advert: a new 6-digit code + QR token. a: {device, name, actor, actor_name, page, renew_id}
-- Returns the open row with its code, plus the PC's live links (so a restarted PC finds its phones again).
create or replace function bp_scanlink_open(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_role(); c jsonb := bp_scanlink_cfg(); l scan_links; dev text := left(nullif(trim(a->>'device'), ''), 64);
        k text; n int := 0; live jsonb;
begin
  if r is null or r not in ('owner','staff','device') then perform bp_raise('FORBIDDEN'); end if;
  if not (c->>'on')::boolean then perform bp_raise('SCANLINK_OFF'); end if;
  perform bp_scanlink_tidy();
  -- the old advert of this PC goes (its code stops working)
  update scan_links set status = 'ended', ended_at = now(), end_reason = 'renewed', code = null, token = null
   where status = 'open' and pc_user = auth.uid() and coalesce(pc_device, '') = coalesce(dev, '');
  select count(*) into n from scan_links where status in ('pending','active') and pc_user = auth.uid() and coalesce(pc_device, '') = coalesce(dev, '');
  select coalesce(jsonb_agg(bp_scanlink_json(x) order by x.claimed_at), '[]'::jsonb) into live from scan_links x
   where x.status in ('pending','active') and x.pc_user = auth.uid() and coalesce(x.pc_device, '') = coalesce(dev, '');
  if n >= (c->>'max_phones')::int then return jsonb_build_object('full', true, 'live', live, 'cfg', c - 'roles'); end if;
  loop
    k := lpad((floor(random() * 1000000))::int::text, 6, '0');
    exit when not exists (select 1 from scan_links where status = 'open' and code = k);
  end loop;
  insert into scan_links (pc_user, pc_device, pc_name, pc_actor, pc_actor_name, pc_page, code, token, code_until)
  values (auth.uid(), dev, left(coalesce(nullif(trim(a->>'name'), ''), 'PC'), 60), bp_uuid_or_null(a->>'actor'), left(nullif(trim(a->>'actor_name'), ''), 60),
          left(nullif(a->>'page', ''), 20), k, translate(encode(gen_random_bytes(18), 'base64'), '+/=', '-_'), now() + make_interval(mins => (c->>'code_min')::int))
  returning * into l;
  return bp_scanlink_json(l, true) || jsonb_build_object('live', live, 'cfg', c - 'roles');
end $$;

-- phone: the PCs of the shop that are waiting for a phone now (the list option)
create or replace function bp_scanlink_pcs(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare ru jsonb := bp_scanlink_rule(); c jsonb := bp_scanlink_cfg();
begin
  if not (ru->>'use')::boolean then perform bp_raise('FORBIDDEN'); end if;
  perform bp_scanlink_tidy();
  return jsonb_build_object('list', c->>'methods' = 'all', 'pcs', coalesce((
    select jsonb_agg(jsonb_build_object('id', l.id, 'pc_name', l.pc_name, 'pc_actor_name', l.pc_actor_name, 'pc_page', l.pc_page,
                                        'mine', l.pc_actor = auth.uid()) order by l.pc_name)
      from scan_links l where l.status = 'open' and l.last_at > now() - interval '3 minutes'
       and ((ru->>'any')::boolean or l.pc_actor = auth.uid())), '[]'::jsonb));
end $$;

-- phone: claim a PC. a: {code} | {id, token} (QR) | {id} (from the list), name, device
create or replace function bp_scanlink_claim(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare ru jsonb := bp_scanlink_rule(); c jsonb := bp_scanlink_cfg(); l scan_links; how text; st text;
        k text := nullif(regexp_replace(coalesce(a->>'code', ''), '\\D', '', 'g'), ''); dev text := left(nullif(trim(a->>'device'), ''), 64);
begin
  if not (c->>'on')::boolean then perform bp_raise('SCANLINK_OFF'); end if;
  if not (ru->>'use')::boolean then perform bp_raise('FORBIDDEN'); end if;
  perform bp_scanlink_tidy();
  if k is not null then
    if c->>'methods' = 'qr' then perform bp_raise('SCANLINK_QR_ONLY'); end if;
    select * into l from scan_links where status = 'open' and code = k and code_until > now() for update;
    how := 'code';
  elsif nullif(a->>'token', '') is not null then
    select * into l from scan_links where id = bp_uuid_or_null(a->>'id') and status = 'open' and token = a->>'token' and code_until > now() for update;
    how := 'qr';
  else
    if c->>'methods' <> 'all' then perform bp_raise('SCANLINK_QR_ONLY'); end if;
    select * into l from scan_links where id = bp_uuid_or_null(a->>'id') and status = 'open' and last_at > now() - interval '3 minutes' for update;
    how := 'list';
  end if;
  if l.id is null then perform bp_raise('SCANLINK_CODE'); end if;
  if not (ru->>'any')::boolean and l.pc_actor is distinct from auth.uid() then perform bp_raise('SCANLINK_OWN_PC'); end if;
  -- this phone's earlier link to the same PC ends (one link per phone and PC)
  update scan_links set status = 'ended', ended_at = now(), end_reason = 'replaced'
   where status in ('pending','active') and phone_user = auth.uid() and coalesce(phone_device, '') = coalesce(dev, '') and pc_user = l.pc_user
     and coalesce(pc_device, '') = coalesce(l.pc_device, '');
  st := case when how = 'list' and (c->>'approve_list')::boolean then 'pending' else 'active' end;
  update scan_links set phone_user = auth.uid(), phone_name = left(coalesce(nullif(trim(a->>'name'), ''), bp_actor_name()), 60), phone_device = dev,
         status = st, via = how, claimed_at = now(), last_at = now(), code = null, token = null
   where id = l.id returning * into l;
  return bp_scanlink_json(l);
end $$;

-- PC: allow or refuse a phone that picked it from the list. a: {id, allow}
create or replace function bp_scanlink_decide(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare l scan_links;
begin
  update scan_links set status = case when coalesce((a->>'allow')::boolean, false) then 'active' else 'refused' end,
         ended_at = case when coalesce((a->>'allow')::boolean, false) then null else now() end,
         end_reason = case when coalesce((a->>'allow')::boolean, false) then null else 'refused' end, last_at = now()
   where id = bp_uuid_or_null(a->>'id') and status = 'pending' and pc_user = auth.uid() returning * into l;
  if l.id is null then perform bp_raise('NOT_FOUND'); end if;
  return bp_scanlink_json(l);
end $$;

-- either side: still here. a: {id, page, scans}. Returns the link (status tells the other side it ended).
create or replace function bp_scanlink_touch(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare l scan_links; pc boolean;
begin
  perform bp_scanlink_tidy();
  select * into l from scan_links where id = bp_uuid_or_null(a->>'id') and auth.uid() in (pc_user, phone_user);
  if l.id is null then perform bp_raise('NOT_FOUND'); end if;
  pc := l.pc_user = auth.uid();
  if l.status in ('open','pending','active') then
    update scan_links set last_at = case when l.status = 'active' then last_at else now() end,
           pc_page = case when pc and a ? 'page' then left(nullif(a->>'page', ''), 20) else pc_page end,
           scans = case when a ? 'scans' then greatest(scans, coalesce((a->>'scans')::int, 0)) else scans end
     where id = l.id returning * into l;
  end if;
  return bp_scanlink_json(l, pc and l.status = 'open');
end $$;

-- a scan arrived (the PC, every few scans): keeps the link from going idle. a: {id, scans}
create or replace function bp_scanlink_seen(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
begin
  update scan_links set last_at = now(), scans = greatest(scans, coalesce((a->>'scans')::int, scans))
   where id = bp_uuid_or_null(a->>'id') and status = 'active' and auth.uid() in (pc_user, phone_user);
  return jsonb_build_object('ok', true);
end $$;

-- end a link: either side, or the owner / settings editor from Settings. a: {id, reason}
create or replace function bp_scanlink_end(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare l scan_links;
begin
  update scan_links set status = 'ended', ended_at = now(), end_reason = left(coalesce(nullif(a->>'reason', ''), 'ended'), 20), code = null, token = null
   where id = bp_uuid_or_null(a->>'id') and status in ('open','pending','active')
     and (auth.uid() in (pc_user, phone_user) or bp_can('settings', 'edit')) returning * into l;
  return jsonb_build_object('ok', l.id is not null);
end $$;

-- phone person signs out: their links end
create or replace function bp_scanlink_end_mine(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update scan_links set status = 'ended', ended_at = now(), end_reason = coalesce(nullif(a->>'reason', ''), 'signout')
   where status in ('pending','active') and phone_user = auth.uid()
     and (nullif(a->>'device', '') is null or phone_device = a->>'device');
  get diagnostics n = row_count;
  return jsonb_build_object('ended', n);
end $$;

-- Settings › Phone scanner: the phones linked now and the pairing log
create or replace function bp_scanlink_list(a jsonb default '{}') returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not bp_can('settings', 'view') then perform bp_raise('FORBIDDEN'); end if;
  perform bp_scanlink_tidy();
  return jsonb_build_object(
    'live', coalesce((select jsonb_agg(bp_scanlink_json(l) order by l.claimed_at desc) from scan_links l where l.status in ('pending','active')), '[]'::jsonb),
    'log', coalesce((select jsonb_agg(bp_scanlink_json(l) order by coalesce(l.claimed_at, l.created_at) desc) from (
      select * from scan_links where phone_user is not null order by coalesce(claimed_at, created_at) desc limit 50) l), '[]'::jsonb));
end $$;

-- Realtime: is the caller a member of this topic ('bp-scan:<link id>')?
create or replace function bp_scanlink_member(t text) returns boolean language plpgsql stable security definer set search_path = public as $$
declare v uuid;
begin
  if t is null or left(t, 8) <> 'bp-scan:' then return false; end if;
  v := bp_uuid_or_null(substr(t, 9));
  if v is null then return false; end if;
  return exists (select 1 from scan_links l where l.id = v and (
    (l.pc_user = auth.uid() and l.status in ('open','pending','active')) or (l.phone_user = auth.uid() and l.status in ('pending','active'))));
end $$;

do $$ begin
  if exists (select 1 from pg_namespace where nspname = 'realtime') and exists (select 1 from pg_tables where schemaname = 'realtime' and tablename = 'messages') then
    execute 'drop policy if exists "bp scan links read" on realtime.messages';
    execute 'drop policy if exists "bp scan links write" on realtime.messages';
    execute 'create policy "bp scan links read" on realtime.messages for select to authenticated using (public.bp_scanlink_member((select realtime.topic())))';
    execute 'create policy "bp scan links write" on realtime.messages for insert to authenticated with check (public.bp_scanlink_member((select realtime.topic())))';
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_scanlink_open(jsonb)','bp_scanlink_pcs(jsonb)','bp_scanlink_claim(jsonb)','bp_scanlink_decide(jsonb)','bp_scanlink_touch(jsonb)',
                           'bp_scanlink_seen(jsonb)','bp_scanlink_end(jsonb)','bp_scanlink_end_mine(jsonb)','bp_scanlink_list(jsonb)','bp_scanlink_member(text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_scanlink_cfg()','bp_scanlink_rule()','bp_scanlink_tidy()','bp_scanlink_json(scan_links,boolean)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
