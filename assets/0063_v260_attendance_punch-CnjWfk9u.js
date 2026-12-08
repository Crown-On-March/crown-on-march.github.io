const e=`-- 2.6 attendance for several staff (approved 2026-12-05, previews multi-staff-attendance-previews A-D).
--  * bp_attendance_board: everyone's state today (in / out / not yet, since, late) for the attendance board on a tablet
--    or the web, any signed-in owner or staff. Punches for someone else still go through bp_attendance_clock with that
--    person's PIN (the punch station).
--  * Phone clock-in by QR: the shop PC shows a QR that changes every 30 seconds. It holds
--    <body>.<mac>: body = base64url(json {d: device code, l: device label, w: 30-second window}), mac = the first 22
--    base64url characters of HMAC-SHA256(body, shop key). The shop key lives only here and on the shop PCs
--    (bp_attendance_qr_key, owner or the PC's device account). bp_attendance_qr checks the mac and that the window is
--    at most 60 seconds old, then clocks the CALLER in or out (never someone else), whatever allow_web / web_limit say:
--    the QR proves the phone is in front of the shop PC. Needs attendance_settings.punch.qr = true.
--    The punch is method 'manual' from source 'web', with the PC's device code and its label + ' · QR'.
-- Safe to run twice.

create table if not exists attendance_qr_key (
  id int primary key default 1 check (id = 1),
  secret text not null,
  created_at timestamptz not null default now()
);
alter table attendance_qr_key enable row level security;
revoke all on attendance_qr_key from anon, authenticated;

-- the shop key for the PCs: {secret} (hex). Created on first use.
create or replace function bp_attendance_qr_key(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','device']); s text;
begin
  select secret into s from attendance_qr_key where id = 1;
  if s is null then
    insert into attendance_qr_key(id, secret) values (1, encode(extensions.gen_random_bytes(32), 'hex'))
      on conflict (id) do nothing;
    select secret into s from attendance_qr_key where id = 1;
  end if;
  return jsonb_build_object('secret', s);
end $$;

create or replace function bp_b64url_decode(t text) returns bytea language sql immutable as $$
  select decode(translate(t, '-_', '+/') || repeat('=', (4 - length(t) % 4) % 4), 'base64')
$$;
create or replace function bp_b64url(b bytea) returns text language sql immutable as $$
  select translate(rtrim(replace(encode(b, 'base64'), E'\\n', ''), '='), '+/', '-_')
$$;

-- a: {token, kind: 'in' | 'out', device_id?} -> the punch row
create or replace function bp_attendance_qr(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','staff']); cfg jsonb := bp_att_cfg(); k text := a->>'kind'; tok text := a->>'token';
  parts text[]; s text; body jsonb; w bigint; now_w bigint := floor(extract(epoch from now()) / 30);
  uid uuid := auth.uid(); who staff_access; now_l text := bp_now_local(); wd text; last attendance; sh text; rw attendance;
  dev devices := bp_web_device(a); dcode text; dlabel text;
begin
  if k is null or k not in ('in','out') then perform bp_raise('INVALID_INPUT'); end if;
  if not coalesce((cfg->'punch'->>'qr')::boolean, false) then perform bp_raise('QR_OFF'); end if;
  if dev.blocked and r <> 'owner' then perform bp_raise('DEVICE_BLOCKED'); end if;
  if tok is null or length(tok) > 400 or tok !~ '^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{22}$' then perform bp_raise('QR_INVALID'); end if;
  parts := string_to_array(tok, '.');
  select secret into s from attendance_qr_key where id = 1;
  if s is null then perform bp_raise('QR_INVALID'); end if;
  if left(bp_b64url(extensions.hmac(convert_to(parts[1], 'utf8'), decode(s, 'hex'), 'sha256')), 22) <> parts[2] then
    perform bp_raise('QR_INVALID');
  end if;
  begin body := convert_from(bp_b64url_decode(parts[1]), 'utf8')::jsonb; w := (body->>'w')::bigint;
  exception when others then perform bp_raise('QR_INVALID'); end;
  if w is null or w < now_w - 2 or w > now_w + 1 then perform bp_raise('QR_EXPIRED'); end if;
  dcode := left(coalesce(nullif(body->>'d', ''), 'A'), 8);
  dlabel := left(coalesce(nullif(body->>'l', ''), 'PC'), 60) || ' · QR';
  select * into who from staff_access where id = uid and active = 1 and deleted_at is null;
  if who.id is null then perform bp_raise('NOT_ALLOWED'); end if;
  wd := bp_att_work_date(cfg, now_l);
  select * into last from attendance where user_id = uid and work_date = wd and deleted_at is null order by local_at desc, created_at desc limit 1;
  if k = 'in' and last.kind = 'in' then perform bp_raise('ALREADY_IN'); end if;
  if k = 'out' and (last.id is null or last.kind = 'out') then perform bp_raise('NOT_IN'); end if;
  if k = 'out' then sh := last.shift_id; end if;
  if sh is null then sh := bp_att_pick_shift(cfg, uid, now_l); end if;
  insert into attendance(id, user_id, user_name, kind, local_at, work_date, shift_id, device_code, device_label, source,
                         created_by, method, device_id, device_type)
  values (gen_random_uuid(), uid, coalesce(who.display_name, '?'), k, now_l, wd, sh, dcode, dlabel, 'web',
          uid, 'manual', dev.id, coalesce(dev.type_id, 'personal'))
  returning * into rw;
  perform bp_log('attendance.' || k, 'attendance', 'attendance', rw.id::text, rw.user_name,
                 jsonb_build_object('work_date', wd, 'shift_id', sh, 'method', 'manual', 'via', 'qr', 'device_code', dcode));
  return to_jsonb(rw) - 'sync_xid';
end $$;

-- the attendance board: {work_date, now, people: [{id, name, role, preset, has_pin, status in|out|none, since, first_in,
-- late_min, shift_id, expected}]} (expected: the roster or the shift lists them today)
create or replace function bp_attendance_board(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); cfg jsonb := bp_att_cfg(); now_l text := bp_now_local();
  wd text := bp_att_work_date(cfg, now_l); out jsonb := '[]'; p record; last attendance; fin attendance; sh text; listed boolean;
begin
  for p in select s.id, s.display_name, s.role, s.preset, s.pin_hash is not null as has_pin from staff_access s
            where s.active = 1 and s.deleted_at is null and s.role in ('owner','staff')
            order by case s.role when 'owner' then 0 else 1 end, s.display_name loop
    select * into last from attendance where user_id = p.id and work_date = wd and deleted_at is null order by local_at desc, created_at desc limit 1;
    select * into fin from attendance where user_id = p.id and work_date = wd and deleted_at is null and kind = 'in' order by local_at, created_at limit 1;
    listed := exists (select 1 from jsonb_array_elements(case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end) x
                      where jsonb_typeof(x->'staff') = 'array' and (x->'staff') ? p.id::text);
    begin
      if not listed then listed := exists (select 1 from roster where user_id = p.id and work_date = wd and deleted_at is null and pub in ('planned','extra')); end if;
    exception when others then null; end;
    sh := coalesce(fin.shift_id, bp_att_pick_shift(cfg, p.id, now_l));
    out := out || jsonb_build_object('id', p.id, 'name', p.display_name, 'role', p.role, 'preset', p.preset, 'has_pin', p.has_pin,
      'status', case when last.kind = 'in' then 'in' when last.id is not null then 'out' else 'none' end,
      'since', last.local_at, 'first_in', fin.local_at, 'shift_id', sh, 'expected', listed,
      'late_min', case when fin.id is not null then bp_att_late(cfg, fin.shift_id, wd, fin.local_at)
                       when listed then bp_att_late(cfg, sh, wd, now_l) else 0 end);
  end loop;
  return jsonb_build_object('work_date', wd, 'now', now_l, 'people', out);
end $$;

revoke all on function bp_attendance_qr_key(jsonb) from public, anon;
revoke all on function bp_attendance_qr(jsonb) from public, anon;
revoke all on function bp_attendance_board(jsonb) from public, anon;
revoke all on function bp_b64url_decode(text) from public, anon, authenticated;
revoke all on function bp_b64url(bytea) from public, anon, authenticated;
grant execute on function bp_attendance_qr_key(jsonb) to authenticated;
grant execute on function bp_attendance_qr(jsonb) to authenticated;
grant execute on function bp_attendance_board(jsonb) to authenticated;
`;export{e as default};
