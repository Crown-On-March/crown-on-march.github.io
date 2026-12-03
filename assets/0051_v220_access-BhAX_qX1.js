const e=`-- 2.2 (approved 2026-12-03, previews access-levels-previews 1-15): three access levels and the ownership handover.
--  * Levels: IT Support (Crown On March, the software vendor: never a cloud account here; it works on a shop PC only
--    through a temporary support session a founder opens there, see electron/access.js), Founders (profiles.role
--    'owner': one main founder + partners, staff_access.owner_rank 'main' | 'partner') and Staff (role 'staff', as before).
--  * Founders protect their account with an authenticator app (TOTP, RFC 6238: 6 digits, 30 s, SHA-1, as Google
--    Authenticator). The secret and the recovery codes live in owner_security, which no client can read; the PCs only
--    learn staff_access.totp_on (synced). bp_totp_check is how a PC asks "is this code right" (new device, transfers).
--  * Ownership transfer (bp_transfer_*): the main founder starts it (kind sale | share | add) with the new owner's Gmail,
--    confirmed by his authenticator code (the PC checks his PIN first). Partners approve with their own code when the
--    rules ask for it. Then a waiting period (sales_rules.access.wait_h, default 48 h) during which any founder can
--    cancel. After it a founder makes the invite code (valid invite_days) and sends it. The new owner signs in with
--    Google (the JWT must carry that exact e-mail and the google provider), links an authenticator (code checked here),
--    sets a 6-digit PIN, and bp_transfer_accept hands the shop over in one transaction: the new founder's profile and
--    access row, the old founders' access (remove | read-only for N days | staff), staff PINs cleared when asked,
--    recovery codes, and the activity log (category 'ownership', never changed or deleted).
--  * Read-only former owners expire by staff_access.access_until (bp_access_tick; the PCs also refuse them locally).
-- Safe to run twice.

-- ============================================================================ columns and tables
alter table staff_access add column if not exists owner_rank text, add column if not exists totp_on int not null default 0,
  add column if not exists access_until timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'staff_access_owner_rank_check') then
    alter table staff_access add constraint staff_access_owner_rank_check check (owner_rank is null or owner_rank in ('main','partner','former'));
  end if;
end $$;
-- the founders today: the first owner is the main founder, any other owner a partner
update staff_access s set owner_rank = case when s.id = (select o.id from staff_access o where o.role = 'owner' and o.deleted_at is null
                                                          order by o.created_at, o.id limit 1) then 'main' else 'partner' end, updated_at = now()
 where s.role = 'owner' and s.owner_rank is null;

create table if not exists owner_security (
  user_id uuid primary key,
  secret bytea, pending bytea, pending_at timestamptz, last_counter bigint not null default 0,
  recovery text[] not null default '{}', fails int not null default 0, locked_until timestamptz,
  updated_at timestamptz not null default now());
alter table owner_security enable row level security;
revoke all on owner_security from anon, authenticated;

create table if not exists ownership_transfers (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('sale','share','add')),
  status text not null check (status in ('approvals','waiting','invited','completed','cancelled','expired')),
  new_name text not null, new_email text not null, new_phone text, replace_id uuid,
  old_access text not null default 'remove' check (old_access in ('remove','readonly','staff')),
  readonly_days int not null default 7, clear_staff_pins boolean not null default true, report boolean not null default true,
  note text, requested_by uuid not null, requested_by_name text, approvals jsonb not null default '{}', needs uuid[] not null default '{}',
  wait_until timestamptz, invite_hash text, invite_expires_at timestamptz, invite_fails int not null default 0,
  new_user_id uuid, completed_at timestamptz, cancelled_by uuid, cancelled_by_name text, summary jsonb not null default '{}',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
alter table ownership_transfers enable row level security;
revoke all on ownership_transfers from anon, authenticated;
create unique index if not exists ownership_transfers_one_open on ownership_transfers((true)) where status in ('approvals','waiting','invited');

-- ============================================================================ rules (sales_rules.access, shared/access.mjs)
create or replace function bp_access_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'wait_h', coalesce((bp_sale_rules()->'access'->>'wait_h')::int, 48),
    'all_partners', coalesce((bp_sale_rules()->'access'->>'all_partners')::boolean, true),
    'invite_days', coalesce((bp_sale_rules()->'access'->>'invite_days')::int, 7),
    'readonly_days', coalesce((bp_sale_rules()->'access'->>'readonly_days')::int, 7),
    'max_partners', coalesce((bp_sale_rules()->'access'->>'max_partners')::int, 4),
    'clear_staff_pins', coalesce((bp_sale_rules()->'access'->>'clear_staff_pins')::boolean, true),
    'founder_pin_len', coalesce((bp_sale_rules()->'access'->>'founder_pin_len')::int, 6))
$$;

-- ============================================================================ TOTP (RFC 6238 / 4226)
create or replace function bp_totp_at(k bytea, c bigint) returns text language plpgsql immutable set search_path = public as $$
declare h bytea; o int; v bigint;
begin
  h := extensions.hmac(int8send(c), k, 'sha1');
  o := get_byte(h, 19) & 15;
  v := ((get_byte(h, o) & 127)::bigint << 24) | (get_byte(h, o + 1)::bigint << 16) | (get_byte(h, o + 2)::bigint << 8) | get_byte(h, o + 3)::bigint;
  return lpad((v % 1000000)::text, 6, '0');
end $$;

-- RFC 4648 base32 (no padding): what authenticator apps read in the otpauth:// address
create or replace function bp_b32(b bytea) returns text language plpgsql immutable as $$
declare al text := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; o text := ''; buf int := 0; bits int := 0; i int;
begin
  for i in 0 .. length(b) - 1 loop
    buf := ((buf << 8) | get_byte(b, i)) & 65535; bits := bits + 8;
    while bits >= 5 loop o := o || substr(al, ((buf >> (bits - 5)) & 31) + 1, 1); bits := bits - 5; end loop;
  end loop;
  if bits > 0 then o := o || substr(al, ((buf << (5 - bits)) & 31) + 1, 1); end if;
  return o;
end $$;

create or replace function bp_totp_counter() returns bigint language sql stable as $$ select floor(extract(epoch from clock_timestamp()) / 30)::bigint $$;

-- the counter that matches the code within ±1 step (30 s each way), or null
create or replace function bp_totp_match(k bytea, code text) returns bigint language plpgsql stable set search_path = public as $$
declare c bigint := bp_totp_counter(); d int;
begin
  if k is null or coalesce(code, '') !~ '^\\d{6}$' then return null; end if;
  foreach d in array array[0, -1, 1] loop
    if bp_totp_at(k, c + d) = code then return c + d; end if;
  end loop;
  return null;
end $$;

-- the caller's authenticator code (or one of their recovery codes, used up): true / false; 5 wrong codes lock for 5 min
create or replace function bp_totp_verify(uid uuid, code text) returns boolean language plpgsql security definer set search_path = public, extensions as $$
declare s owner_security; ctr bigint; x text := upper(regexp_replace(coalesce(code, ''), '[\\s-]', '', 'g')); i int;
begin
  select * into s from owner_security where user_id = uid for update;
  if s.user_id is null or s.secret is null then perform bp_raise('TOTP_NOT_SET'); end if;
  if s.locked_until is not null and s.locked_until > now() then perform bp_raise('TOTP_LOCKED'); end if;
  ctr := bp_totp_match(s.secret, x);
  if ctr is not null and ctr > s.last_counter then
    update owner_security set last_counter = ctr, fails = 0, locked_until = null, updated_at = now() where user_id = uid;
    return true;
  end if;
  if x ~ '^[A-Z0-9]{8}$' then
    for i in 1 .. coalesce(array_length(s.recovery, 1), 0) loop
      if s.recovery[i] = encode(digest(x, 'sha256'), 'hex') then
        update owner_security set recovery = array_remove(recovery, s.recovery[i]), fails = 0, locked_until = null, updated_at = now() where user_id = uid;
        perform bp_log('founder.recovery_used', 'ownership', 'staff', uid::text, (select display_name from staff_access where id = uid),
                       jsonb_build_object('left', coalesce(array_length(s.recovery, 1), 1) - 1), 'alert');
        return true;
      end if;
    end loop;
  end if;
  update owner_security set fails = fails + 1, locked_until = case when fails + 1 >= 5 then now() + interval '5 minutes' end,
         updated_at = now() where user_id = uid;
  return false;
end $$;

-- 8 new recovery codes (only their sha256 is kept); the plain codes go back to the caller once
create or replace function bp_recovery_make(uid uuid) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare al text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; codes text[] := '{}'; hs text[] := '{}'; c text; i int; j int; r bytea;
begin
  for i in 1 .. 8 loop
    r := gen_random_bytes(8); c := '';
    for j in 0 .. 7 loop c := c || substr(al, (get_byte(r, j) % 32) + 1, 1); end loop;
    codes := codes || c; hs := hs || encode(digest(c, 'sha256'), 'hex');
  end loop;
  update owner_security set recovery = hs, updated_at = now() where user_id = uid;
  return to_jsonb(codes);
end $$;

create or replace function bp_otpauth(k bytea, label text) returns text language sql immutable as $$
  select 'otpauth://totp/' || replace(replace('Crown On March POS:' || label, ' ', '%20'), '@', '%40')
         || '?secret=' || bp_b32(k) || '&issuer=Crown%20On%20March%20POS&algorithm=SHA1&digits=6&period=30'
$$;

-- ============================================================================ founders
create or replace function bp_founder() returns staff_access language plpgsql stable security definer set search_path = public as $$
declare me staff_access;
begin
  perform bp_require(array['owner']);
  select * into me from staff_access where id = auth.uid() and deleted_at is null;
  if me.id is null then perform bp_raise('FORBIDDEN'); end if;
  return me;
end $$;
create or replace function bp_is_main(s staff_access) returns boolean language sql immutable as $$ select coalesce(s.owner_rank, 'main') = 'main' $$;

-- a founder's authenticator code, required: raises TOTP_REQUIRED (not set up yet) / BAD_CODE / TOTP_LOCKED
create or replace function bp_founder_code(me staff_access, code text) returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce(me.totp_on, 0) = 0 then perform bp_raise('TOTP_REQUIRED'); end if;
  if not bp_totp_verify(me.id, code) then perform bp_raise('BAD_CODE'); end if;
end $$;

-- old read-only access runs out; invites and waits move on (called by every bp_access_* / bp_transfer_* call)
create or replace function bp_access_tick() returns void language plpgsql security definer set search_path = public as $$
declare x staff_access;
begin
  for x in select * from staff_access where access_until is not null and access_until < now() and active = 1 and deleted_at is null loop
    update profiles set active = false where user_id = x.id;
    update staff_access set active = 0, access_until = null, updated_at = now() where id = x.id;
  end loop;
  update ownership_transfers set status = 'expired', invite_hash = null, updated_at = now()
   where status = 'invited' and invite_expires_at < now();
end $$;

create or replace function bp_transfer_json(t ownership_transfers) returns jsonb language sql stable set search_path = public as $$
  select (to_jsonb(t) - 'invite_hash' - 'invite_fails') || jsonb_build_object(
    'wait_left_s', case when t.status = 'waiting' then greatest(0, extract(epoch from t.wait_until - now())::int) end,
    'can_invite', t.status = 'waiting' and t.wait_until <= now(),
    'pending', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.display_name)), '[]') from staff_access s
                 where s.id = any(t.needs) and not (t.approvals ? s.id::text)))
$$;

-- Founders & ownership page: the founders, my own state, the rules, the open transfer and the recent ones
create or replace function bp_access_state(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access; sec owner_security;
begin
  perform bp_access_tick();
  me := bp_founder();
  select * into sec from owner_security where user_id = me.id;
  return jsonb_build_object(
    'me', jsonb_build_object('id', me.id, 'rank', coalesce(me.owner_rank, 'main'), 'totp_on', coalesce(me.totp_on, 0) = 1,
                             'recovery_left', coalesce(array_length(sec.recovery, 1), 0), 'has_pin', me.pin_hash is not null),
    'founders', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.display_name, 'email', s.email, 'rank', coalesce(s.owner_rank, 'main'),
                   'totp_on', coalesce(s.totp_on, 0) = 1, 'has_pin', s.pin_hash is not null, 'phone', s.phone,
                   'last_sign_in_at', (select max(l.at) from activity_log l where l.actor_id = s.id and l.action = 'auth.sign_in'))
                   order by case s.owner_rank when 'main' then 0 else 1 end, s.created_at), '[]')
                 from staff_access s where s.role = 'owner' and s.active = 1 and s.deleted_at is null),
    'former', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.display_name, 'active', s.active = 1, 'access_until', s.access_until)), '[]')
                 from staff_access s where s.owner_rank = 'former' and s.deleted_at is null),
    'cfg', bp_access_cfg(),
    'open', (select bp_transfer_json(t) from ownership_transfers t where t.status in ('approvals','waiting','invited') limit 1),
    'history', (select coalesce(jsonb_agg(x order by x->>'at' desc), '[]') from (
                  select jsonb_build_object('at', l.at, 'action', l.action, 'by', l.actor_name, 'label', l.entity_label, 'details', l.details) x
                  from activity_log l where l.category = 'ownership' order by l.at desc limit 40) q));
end $$;

-- ---------- the caller's authenticator ----------
create or replace function bp_totp_begin(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare me staff_access; k bytea := gen_random_bytes(20);
begin
  me := bp_founder();
  if coalesce(me.totp_on, 0) = 1 then
    -- replacing a working authenticator needs its current code
    perform bp_founder_code(me, a->>'code');
  end if;
  insert into owner_security(user_id, pending, pending_at) values (me.id, k, now())
  on conflict (user_id) do update set pending = excluded.pending, pending_at = now(), updated_at = now();
  return jsonb_build_object('secret', bp_b32(k), 'otpauth', bp_otpauth(k, coalesce(me.email, me.display_name)));
end $$;

create or replace function bp_totp_confirm(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access; s owner_security; ctr bigint; codes jsonb;
begin
  me := bp_founder();
  select * into s from owner_security where user_id = me.id for update;
  if s.pending is null or s.pending_at < now() - interval '30 minutes' then perform bp_raise('TOTP_EXPIRED'); end if;
  ctr := bp_totp_match(s.pending, a->>'code');
  if ctr is null then return bp_fail('BAD_CODE'); end if;
  update owner_security set secret = pending, pending = null, pending_at = null, last_counter = ctr, fails = 0, locked_until = null, updated_at = now()
   where user_id = me.id;
  update staff_access set totp_on = 1, updated_at = now() where id = me.id;
  codes := bp_recovery_make(me.id);
  perform bp_log('founder.totp_on', 'ownership', 'staff', me.id::text, me.display_name, '{}');
  return jsonb_build_object('totp_on', true, 'recovery', codes);
end $$;

create or replace function bp_totp_check(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder();
begin
  if coalesce(me.totp_on, 0) = 0 then return jsonb_build_object('ok', true, 'totp_on', false); end if;
  if not bp_totp_verify(me.id, a->>'code') then
    perform bp_log('founder.totp_failed', 'ownership', 'staff', me.id::text, me.display_name, jsonb_build_object('why', coalesce(a->>'why', 'check')), 'alert');
    return bp_fail('BAD_CODE');
  end if;
  return jsonb_build_object('ok', true, 'totp_on', true);
end $$;

create or replace function bp_recovery_new(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder();
begin
  perform bp_founder_code(me, a->>'code');
  perform bp_log('founder.recovery_new', 'ownership', 'staff', me.id::text, me.display_name, '{}');
  return jsonb_build_object('recovery', bp_recovery_make(me.id));
end $$;

-- ---------- founders leaving ----------
-- what an old founder keeps at a handover / removal: 'remove' (signed off), 'readonly' (reports for N days), 'staff'
create or replace function bp_founder_demote(uid uuid, how text, days int) returns void language plpgsql security definer set search_path = public as $$
declare ro jsonb := jsonb_build_object('v', 1, 'areas', jsonb_build_object('sales', jsonb_build_object('view', true), 'reports', jsonb_build_object('view', true)), 'limits', '{}'::jsonb);
begin
  update profiles set role = 'staff', active = (how <> 'remove') where user_id = uid;
  update staff_access set owner_rank = 'former', totp_on = 0, active = case when how = 'remove' then 0 else 1 end,
         preset = case when how = 'staff' then 'cashier' else 'custom' end,
         perms = case when how = 'staff' then bp_perm_preset('cashier') when how = 'readonly' then bp_perms_normalize(ro) else bp_perm_preset('none') end,
         access_until = case when how = 'readonly' then now() + make_interval(days => greatest(1, least(days, 90))) end,
         pin_hash = case when how = 'remove' then null else pin_hash end, updated_at = now()
   where id = uid;
  delete from owner_security where user_id = uid;
end $$;

create or replace function bp_founder_remove(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder(); t staff_access; uid uuid := bp_uuid_or_null(a->>'user_id');
begin
  select * into t from staff_access where id = uid and role = 'owner' and deleted_at is null;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.id = me.id then
    if bp_is_main(me) then perform bp_raise('MAIN_CANNOT_LEAVE'); end if; -- the main founder hands over instead
  elsif not bp_is_main(me) or bp_is_main(t) then perform bp_raise('FORBIDDEN');
  end if;
  perform bp_founder_code(me, a->>'code');
  perform bp_founder_demote(t.id, coalesce(nullif(a->>'how', ''), 'remove'), coalesce((a->>'days')::int, (bp_access_cfg()->>'readonly_days')::int));
  perform bp_log(case when t.id = me.id then 'founder.leave' else 'founder.remove' end, 'ownership', 'staff', t.id::text, t.display_name,
                 jsonb_build_object('how', coalesce(nullif(a->>'how', ''), 'remove')), 'alert');
  return jsonb_build_object('ok', true);
end $$;

-- the main founder resets a partner's authenticator (the partner lost the phone): the partner sets it up again
create or replace function bp_founder_reset_totp(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder(); t staff_access; uid uuid := bp_uuid_or_null(a->>'user_id');
begin
  if not bp_is_main(me) then perform bp_raise('FORBIDDEN'); end if;
  select * into t from staff_access where id = uid and role = 'owner' and active = 1 and deleted_at is null;
  if t.id is null or t.id = me.id then perform bp_raise('NOT_FOUND'); end if;
  perform bp_founder_code(me, a->>'code');
  update owner_security set secret = null, pending = null, recovery = '{}', fails = 0, locked_until = null, updated_at = now() where user_id = t.id;
  update staff_access set totp_on = 0, updated_at = now() where id = t.id;
  perform bp_log('founder.totp_reset', 'ownership', 'staff', t.id::text, t.display_name, '{}', 'alert');
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ ownership transfer
create or replace function bp_clean_email(e text) returns text language sql immutable as $$
  select case when lower(trim(coalesce(e, ''))) ~ '^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$' then lower(trim(e)) end
$$;

create or replace function bp_transfer_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder(); cfg jsonb := bp_access_cfg(); k text := coalesce(a->>'kind', '');
  em text := bp_clean_email(a->>'new_email'); nm text := left(nullif(regexp_replace(trim(coalesce(a->>'new_name', '')), '\\s+', ' ', 'g'), ''), 60);
  rep uuid := bp_uuid_or_null(a->>'replace_id'); oa text := coalesce(nullif(a->>'old_access', ''), 'remove'); nd uuid[]; t ownership_transfers;
begin
  perform bp_access_tick();
  if not bp_is_main(me) then perform bp_raise('FORBIDDEN'); end if;
  if k not in ('sale','share','add') or oa not in ('remove','readonly','staff') then perform bp_raise('INVALID_INPUT'); end if;
  if em is null then perform bp_raise('BAD_EMAIL'); end if;
  if nm is null then perform bp_raise('INVALID_NAME'); end if;
  if lower(coalesce(a->>'new_email_confirm', em)) <> em then perform bp_raise('EMAIL_MISMATCH'); end if;
  if exists (select 1 from staff_access where lower(email) = em and role = 'owner' and active = 1 and deleted_at is null) then perform bp_raise('ALREADY_FOUNDER'); end if;
  if exists (select 1 from ownership_transfers where status in ('approvals','waiting','invited')) then perform bp_raise('TRANSFER_OPEN'); end if;
  if k = 'share' then
    if rep is null or not exists (select 1 from staff_access where id = rep and role = 'owner' and owner_rank = 'partner' and active = 1 and deleted_at is null) then
      perform bp_raise('NOT_FOUND');
    end if;
  else rep := null;
  end if;
  if k = 'add' and (select count(*) from staff_access where role = 'owner' and owner_rank = 'partner' and active = 1 and deleted_at is null) >= (cfg->>'max_partners')::int then
    perform bp_raise('MAX_PARTNERS');
  end if;
  perform bp_founder_code(me, a->>'code');
  -- partners approve (all of them, the one who sells his share included) unless the rules say the main founder is enough
  nd := case when (cfg->>'all_partners')::boolean then
          (select coalesce(array_agg(id), '{}') from staff_access where role = 'owner' and active = 1 and deleted_at is null and id <> me.id)
        else '{}' end;
  insert into ownership_transfers(kind, status, new_name, new_email, new_phone, replace_id, old_access, readonly_days, clear_staff_pins, report, note,
                                  requested_by, requested_by_name, needs, approvals, wait_until)
  values (k, case when cardinality(nd) > 0 then 'approvals' else 'waiting' end, nm, em, left(nullif(trim(coalesce(a->>'new_phone', '')), ''), 20), rep, oa,
          greatest(1, least(coalesce((a->>'readonly_days')::int, (cfg->>'readonly_days')::int), 90)),
          coalesce((a->>'clear_staff_pins')::boolean, (cfg->>'clear_staff_pins')::boolean), coalesce((a->>'report')::boolean, true),
          left(nullif(trim(coalesce(a->>'note', '')), ''), 280), me.id, me.display_name, nd, '{}',
          case when cardinality(nd) = 0 then now() + make_interval(hours => (cfg->>'wait_h')::int) end)
  returning * into t;
  perform bp_log('transfer.create', 'ownership', 'transfer', t.id::text, nm,
                 jsonb_build_object('kind', k, 'email', em, 'old_access', oa, 'wait_h', (cfg->>'wait_h')::int, 'approvals', cardinality(nd)), 'alert');
  return bp_transfer_json(t);
end $$;

create or replace function bp_transfer_approve(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder(); t ownership_transfers;
begin
  select * into t from ownership_transfers where id = bp_uuid_or_null(a->>'id') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.status <> 'approvals' or not (me.id = any(t.needs)) then perform bp_raise('FORBIDDEN'); end if;
  perform bp_founder_code(me, a->>'code');
  t.approvals := t.approvals || jsonb_build_object(me.id::text, now());
  if (select bool_and(t.approvals ? x::text) from unnest(t.needs) x) then
    t.status := 'waiting'; t.wait_until := now() + make_interval(hours => (bp_access_cfg()->>'wait_h')::int);
  end if;
  update ownership_transfers set approvals = t.approvals, status = t.status, wait_until = t.wait_until, updated_at = now() where id = t.id;
  perform bp_log('transfer.approve', 'ownership', 'transfer', t.id::text, t.new_name, jsonb_build_object('status', t.status), 'alert');
  return bp_transfer_json(t);
end $$;

create or replace function bp_transfer_cancel(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me staff_access := bp_founder(); t ownership_transfers;
begin
  select * into t from ownership_transfers where id = bp_uuid_or_null(a->>'id') and status in ('approvals','waiting','invited') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  perform bp_founder_code(me, a->>'code');
  update ownership_transfers set status = 'cancelled', invite_hash = null, cancelled_by = me.id, cancelled_by_name = me.display_name, updated_at = now()
   where id = t.id returning * into t;
  perform bp_log('transfer.cancel', 'ownership', 'transfer', t.id::text, t.new_name, '{}', 'alert');
  return bp_transfer_json(t);
end $$;

-- after the waiting period: a fresh invite code (XXX-XXX-XXX), valid invite_days; only its hash is kept
create or replace function bp_transfer_invite(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare me staff_access := bp_founder(); t ownership_transfers; al text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; c text := ''; r bytea := gen_random_bytes(9); j int;
begin
  perform bp_access_tick();
  select * into t from ownership_transfers where id = bp_uuid_or_null(a->>'id') and status in ('waiting','invited') for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.wait_until > now() then perform bp_raise('STILL_WAITING'); end if;
  for j in 0 .. 8 loop c := c || substr(al, (get_byte(r, j) % 32) + 1, 1); if j in (2, 5) then c := c || '-'; end if; end loop;
  update ownership_transfers set status = 'invited', invite_hash = encode(digest(replace(c, '-', ''), 'sha256'), 'hex'), invite_fails = 0,
         invite_expires_at = now() + make_interval(days => (bp_access_cfg()->>'invite_days')::int), updated_at = now()
   where id = t.id returning * into t;
  perform bp_log('transfer.invite', 'ownership', 'transfer', t.id::text, t.new_name, jsonb_build_object('email', t.new_email, 'expires', t.invite_expires_at), 'alert');
  return bp_transfer_json(t) || jsonb_build_object('code', c, 'shop', (select value from settings where key = 'shop_name_ar'));
end $$;

-- ---------- the new owner (signed in with Google, no profile in this shop yet) ----------
-- the invite of this code, for this Google account; five wrong codes on one invite end it
create or replace function bp_invite_for(code text) returns ownership_transfers language plpgsql security definer set search_path = public, extensions as $$
declare t ownership_transfers; em text := lower(coalesce(auth.jwt()->>'email', '')); h text := encode(digest(upper(regexp_replace(coalesce(code, ''), '[\\s-]', '', 'g')), 'sha256'), 'hex');
begin
  if auth.uid() is null then perform bp_raise('AUTH_EXPIRED'); end if;
  perform bp_access_tick();
  select * into t from ownership_transfers where status = 'invited' for update;
  if t.id is null then perform bp_raise('INVITE_INVALID'); end if;
  if t.invite_hash is distinct from h then
    update ownership_transfers set invite_fails = invite_fails + 1,
           status = case when invite_fails + 1 >= 5 then 'expired' else status end, updated_at = now() where id = t.id;
    return null;
  end if;
  if not coalesce((auth.jwt()->'app_metadata'->'providers') ? 'google' or auth.jwt()->'app_metadata'->>'provider' = 'google', false) then
    perform bp_raise('GOOGLE_REQUIRED');
  end if;
  if em <> t.new_email then perform bp_raise('WRONG_ACCOUNT'); end if;
  if exists (select 1 from profiles where user_id = auth.uid() and active and role <> 'owner') then
    perform bp_raise('WRONG_ACCOUNT'); -- a staff account of this shop cannot be the new owner's Google account
  end if;
  return t;
end $$;

create or replace function bp_transfer_lookup(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t ownership_transfers := bp_invite_for(a->>'code');
begin
  if t.id is null then return bp_fail('INVITE_INVALID'); end if;
  return jsonb_build_object('id', t.id, 'kind', t.kind, 'new_name', t.new_name, 'email', t.new_email, 'from', t.requested_by_name,
    'shop', (select value from settings where key = 'shop_name_ar'), 'expires', t.invite_expires_at, 'pin_len', (bp_access_cfg()->>'founder_pin_len')::int);
end $$;

create or replace function bp_transfer_totp(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare t ownership_transfers := bp_invite_for(a->>'code'); k bytea := gen_random_bytes(20);
begin
  if t.id is null then return bp_fail('INVITE_INVALID'); end if;
  insert into owner_security(user_id, pending, pending_at) values (auth.uid(), k, now())
  on conflict (user_id) do update set pending = excluded.pending, pending_at = now(), updated_at = now();
  return jsonb_build_object('secret', bp_b32(k), 'otpauth', bp_otpauth(k, t.new_email));
end $$;

create or replace function bp_transfer_accept(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t ownership_transfers := bp_invite_for(a->>'code'); uid uuid := auth.uid(); s owner_security; ctr bigint; pin text := coalesce(a->>'pin', '');
  plen int := (bp_access_cfg()->>'founder_pin_len')::int; x staff_access; olds jsonb := '[]'; codes jsonb; cleared int := 0; rank text;
begin
  if t.id is null then return bp_fail('INVITE_INVALID'); end if;
  if pin !~ ('^\\d{' || plen || '}$') or pin ~ '^(\\d)\\1+$' or pin in ('123456', '654321', '1234', '4321', '012345') then perform bp_raise('PIN_WEAK'); end if;
  select * into s from owner_security where user_id = uid for update;
  if s.pending is null or s.pending_at < now() - interval '30 minutes' then perform bp_raise('TOTP_EXPIRED'); end if;
  ctr := bp_totp_match(s.pending, a->>'totp');
  if ctr is null then return bp_fail('BAD_CODE'); end if;
  update owner_security set secret = pending, pending = null, pending_at = null, last_counter = ctr, fails = 0, locked_until = null, updated_at = now() where user_id = uid;

  rank := case when t.kind = 'sale' then 'main' else 'partner' end;
  -- the old founders first (a sale: all of them; a partner's share: that partner)
  for x in select * from staff_access where role = 'owner' and active = 1 and deleted_at is null and id <> uid
             and (t.kind = 'sale' or (t.kind = 'share' and id = t.replace_id)) loop
    perform bp_founder_demote(x.id, t.old_access, t.readonly_days);
    olds := olds || jsonb_build_object('id', x.id, 'name', x.display_name, 'how', t.old_access);
  end loop;
  -- the new founder
  insert into profiles(user_id, display_name, role, active) values (uid, t.new_name, 'owner', true)
  on conflict (user_id) do update set display_name = excluded.display_name, role = 'owner', active = true;
  update staff_access set email = t.new_email, phone = coalesce(t.new_phone, phone), owner_rank = rank, totp_on = 1, access_until = null,
         active = 1, deleted_at = null, updated_at = now() where id = uid;
  perform bp_pin_write(uid, pin);
  codes := bp_recovery_make(uid);
  if t.clear_staff_pins and t.kind = 'sale' then
    update staff_access set pin_hash = null, pin_set_at = null, updated_at = now() where role = 'staff' and pin_hash is not null and deleted_at is null;
    get diagnostics cleared = row_count;
  end if;
  update ownership_transfers set status = 'completed', invite_hash = null, new_user_id = uid, completed_at = now(), updated_at = now(),
         summary = jsonb_build_object('old', olds, 'staff_pins_cleared', cleared, 'rank', rank) where id = t.id;
  perform bp_log('transfer.complete', 'ownership', 'transfer', t.id::text, t.new_name,
                 jsonb_build_object('kind', t.kind, 'old', olds, 'staff_pins_cleared', cleared, 'email', t.new_email), 'alert');
  return jsonb_build_object('ok', true, 'rank', rank, 'old', olds, 'staff_pins_cleared', cleared, 'recovery', codes, 'kind', t.kind, 'report', t.report);
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_access_state(jsonb)','bp_totp_begin(jsonb)','bp_totp_confirm(jsonb)','bp_totp_check(jsonb)','bp_recovery_new(jsonb)',
                           'bp_founder_remove(jsonb)','bp_founder_reset_totp(jsonb)','bp_transfer_create(jsonb)','bp_transfer_approve(jsonb)',
                           'bp_transfer_cancel(jsonb)','bp_transfer_invite(jsonb)','bp_transfer_lookup(jsonb)','bp_transfer_totp(jsonb)','bp_transfer_accept(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_access_cfg()','bp_totp_at(bytea,bigint)','bp_totp_match(bytea,text)','bp_totp_verify(uuid,text)','bp_recovery_make(uuid)',
                           'bp_founder()','bp_founder_code(staff_access,text)','bp_access_tick()','bp_founder_demote(uuid,text,integer)',
                           'bp_invite_for(text)','bp_transfer_json(ownership_transfers)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;

-- ============================================================================ sync: staff_access carries owner_rank, totp_on, access_until
create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon','logo','logo_bg']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator',
                                         'label_type','merged_into','parent_id','attrs','is_parent','sort','loc_place','loc_shelf','loc_row','loc_box']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part','customer_phone','review_ask']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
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
  end $$;
`;export{e as default};
