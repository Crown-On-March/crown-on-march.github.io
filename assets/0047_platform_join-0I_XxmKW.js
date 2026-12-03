const e=`-- 0047: "Join now": a new business asks to join from the account page, without signing in. Steps:
--   A business name (+ optional business type), B location, C the person's name, D phone, E Gmail.
-- The request waits in platform_join_requests; an owner admin approves it (which creates the client and its free
-- trial for that Gmail, through the usual client_save / trial_grant) or declines it.
-- Anyone can send one, so: strict checks, one open request per Gmail (sending again updates it), and limits per
-- sender address and per day, so the table cannot be flooded.

create table if not exists platform_join_requests (
  id uuid primary key default gen_random_uuid(),
  business_name text not null check (length(btrim(business_name)) between 2 and 120),
  business_type text check (business_type is null or business_type = any(bp_platform_types())),
  city text not null check (length(btrim(city)) between 2 and 80),
  address text check (address is null or length(address) <= 200),
  lat double precision check (lat is null or lat between -90 and 90),
  lng double precision check (lng is null or lng between -180 and 180),
  contact_name text not null check (length(btrim(contact_name)) between 2 and 80),
  phone text not null check (phone ~ '^\\+?[0-9]{8,15}$'),
  email text not null check (length(email) between 6 and 254),
  email_key text not null,
  lang text not null default 'ar' check (lang in ('ar', 'en')),
  sender text,                                -- sha256 of the sender's address (limits only; the address is not kept)
  status text not null default 'new' check (status in ('new', 'approved', 'declined')),
  client_id uuid references platform_clients(id) on delete set null,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists platform_join_open_email on platform_join_requests(email_key) where status = 'new';
create index if not exists platform_join_status on platform_join_requests(status, created_at desc);
create index if not exists platform_join_sender on platform_join_requests(sender, created_at desc);
alter table platform_join_requests enable row level security;
revoke all on platform_join_requests from public, anon, authenticated;

-- the sender's address as PostgREST passes it on (Supabase puts the client's address first in x-forwarded-for)
create or replace function bp_platform_sender() returns text language sql stable set search_path = public as $$
  select case when s is null or s = '' then null else encode(sha256(convert_to('bp-join:' || s, 'UTF8')), 'hex') end
  from (select btrim(split_part(coalesce(
    nullif(current_setting('request.headers', true), '')::jsonb->>'cf-connecting-ip',
    nullif(current_setting('request.headers', true), '')::jsonb->>'x-forwarded-for', ''), ',', 1)) s) x
$$;

-- a phone as digits (and a leading +): spaces, dashes and brackets dropped; Arabic-Indic digits read as 0-9
create or replace function bp_platform_phone(p text) returns text language sql immutable set search_path = public as $$
  select regexp_replace(translate(btrim(coalesce(p, '')), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'), '[\\s\\-\\(\\)\\.]', '', 'g')
$$;

-- public: send (or, for the same Gmail, update) a join request
--   { business_name, business_type?, city, address?, lat?, lng?, contact_name, phone, email, lang? } -> { ok: true }
create or replace function bp_platform_join(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  bn text := btrim(coalesce(a->>'business_name', ''));
  ty text := nullif(btrim(coalesce(a->>'business_type', '')), '');
  ci text := btrim(coalesce(a->>'city', ''));
  ad text := nullif(btrim(coalesce(a->>'address', '')), '');
  cn text := btrim(coalesce(a->>'contact_name', ''));
  ph text := bp_platform_phone(a->>'phone');
  em text := lower(btrim(coalesce(a->>'email', '')));
  lg text := case when a->>'lang' = 'en' then 'en' else 'ar' end;
  la double precision; ln double precision;
  snd text := bp_platform_sender();
  k text;
begin
  if jsonb_typeof(a) <> 'object' or length(a::text) > 4000 then perform bp_raise('INVALID_INPUT'); end if;
  if length(bn) not between 2 and 120 then perform bp_raise('JOIN_NAME'); end if;
  if ty is not null and not (ty = any(bp_platform_types())) then perform bp_raise('INVALID_TYPE'); end if;
  if length(ci) not between 2 and 80 or coalesce(length(ad), 0) > 200 then perform bp_raise('JOIN_CITY'); end if;
  if length(cn) not between 2 and 80 then perform bp_raise('JOIN_PERSON'); end if;
  if ph !~ '^\\+?[0-9]{8,15}$' then perform bp_raise('JOIN_PHONE'); end if;
  if em !~ '^[^\\s@]+@(gmail|googlemail)\\.com$' or length(em) > 254 then perform bp_raise('JOIN_GMAIL'); end if;
  if jsonb_typeof(a->'lat') = 'number' and jsonb_typeof(a->'lng') = 'number' then
    la := (a->>'lat')::double precision; ln := (a->>'lng')::double precision;
    if la not between -90 and 90 or ln not between -180 and 180 then la := null; ln := null; end if;
  end if;
  k := bp_email_key(em);
  -- limits: 5 a day from one address, 300 a day in all (an open request updated again does not count)
  if not exists (select 1 from platform_join_requests where email_key = k and status = 'new') then
    if snd is not null and (select count(*) from platform_join_requests where sender = snd and created_at > now() - interval '1 day') >= 5 then
      perform bp_raise('JOIN_LIMIT');
    end if;
    if (select count(*) from platform_join_requests where created_at > now() - interval '1 day') >= 300 then perform bp_raise('JOIN_LIMIT'); end if;
  end if;
  -- a Gmail that already has a live trial does not need to join
  if exists (select 1 from platform_trials where email_key = k and revoked_at is null and expires_at > now()) then perform bp_raise('JOIN_HAS_TRIAL'); end if;
  insert into platform_join_requests(business_name, business_type, city, address, lat, lng, contact_name, phone, email, email_key, lang, sender)
  values (bn, ty, ci, ad, la, ln, cn, ph, em, k, lg, snd)
  on conflict (email_key) where status = 'new' do update set business_name = excluded.business_name, business_type = excluded.business_type,
    city = excluded.city, address = excluded.address, lat = excluded.lat, lng = excluded.lng, contact_name = excluded.contact_name,
    phone = excluded.phone, email = excluded.email, lang = excluded.lang, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

-- admin: the requests, newest first (all, or { status })
create or replace function bp_platform_join_list(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare st text := nullif(a->>'status', '');
begin
  perform bp_platform_require_admin();
  return coalesce((select jsonb_agg(to_jsonb(r) - 'email_key' - 'sender' order by r.status <> 'new', r.created_at desc)
    from (select * from platform_join_requests where st is null or status = st order by created_at desc limit 500) r), '[]');
end $$;

-- admin: { id, action: 'approve', client_id } after the client was saved from the request, or { id, action: 'decline' }
create or replace function bp_platform_join_decide(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); r platform_join_requests; act text := a->>'action'; cid uuid := bp_uuid_or_null(a->>'client_id');
begin
  select * into r from platform_join_requests where id = bp_uuid_or_null(a->>'id') for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r.status <> 'new' then perform bp_raise('JOIN_DECIDED'); end if;
  if act = 'approve' then
    if cid is null or not exists (select 1 from platform_clients where id = cid) then perform bp_raise('NOT_FOUND'); end if;
    update platform_join_requests set status = 'approved', client_id = cid, decided_by = uid, decided_at = now(), updated_at = now() where id = r.id returning * into r;
    perform bp_platform_log('join.approved', cid, null, jsonb_build_object('email', r.email, 'request', r.id));
  elsif act = 'decline' then
    update platform_join_requests set status = 'declined', decided_by = uid, decided_at = now(), updated_at = now() where id = r.id returning * into r;
    perform bp_platform_log('join.declined', null, null, jsonb_build_object('email', r.email, 'request', r.id));
  else
    perform bp_raise('INVALID_INPUT');
  end if;
  return to_jsonb(r) - 'email_key' - 'sender';
end $$;

-- ---------- grants ----------
revoke all on function bp_platform_join(jsonb) from public;
grant execute on function bp_platform_join(jsonb) to anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['bp_platform_join_list(jsonb)','bp_platform_join_decide(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_platform_sender()','bp_platform_phone(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
