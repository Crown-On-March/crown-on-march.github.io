const e=`-- 0019: Board Phone POS 1.9.7 — the contacts book "العملاء والخدمات" (preview f4).
--   * contact_cats: categories of contacts (client / supplier / store owner / service provider / VIP to start with,
--     same ids as the PC's electron/contacts.js), renamed, coloured, added and deleted by people with customers.edit /
--     customers.delete. One is the default for new contacts. A category still holding contacts that have no other
--     category is deleted only with move_to (they move there first). The last category cannot be deleted.
--   * contacts: name, phone(s), company, note and cats (a JSON array of category ids, as text). Phones are kept as
--     digits with an optional leading +; the same number twice is refused unless allow_duplicate.
--   * bp_contacts_list adds the last sale, number of sales and money spent by the customer name on invoices.
--   * Both tables sync both ways with the shop PC (last writer wins): bp_sync_* and sync_rules 19 are in
--     0029_v197_sync.sql (a 1.9.7 PC holds its contacts in the outbox until it sees 19).
create table if not exists contact_cats (
  id uuid primary key,
  sys text,
  name_ar text not null,
  name_en text,
  color text,
  sort int not null default 0,
  is_default boolean not null default false,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create table if not exists contacts (
  id uuid primary key,
  name text not null,
  phone text, phone2 text, company text, note text,
  cats text not null default '[]',
  created_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists contact_cats_sync_xid on contact_cats(sync_xid);
create index if not exists contacts_sync_xid on contacts(sync_xid);
create index if not exists contacts_name on contacts(name);
alter table contact_cats enable row level security;
alter table contacts enable row level security;
revoke all on contact_cats from anon, authenticated;
revoke all on contacts from anon, authenticated;
create or replace trigger contact_cats_xid before update on contact_cats for each row execute function bp_touch_xid();
create or replace trigger contacts_xid before update on contacts for each row execute function bp_touch_xid();
insert into contact_cats(id, sys, name_ar, name_en, color, sort, is_default, created_at, updated_at) values
  ('c0a70001-0000-4000-8000-000000000001', 'client', 'عميل', 'Client', '#4A68F0', 0, true, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
  ('c0a70001-0000-4000-8000-000000000002', 'supplier', 'مورد', 'Supplier', '#7B5CE6', 1, false, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
  ('c0a70001-0000-4000-8000-000000000003', 'owner', 'مالك المحل', 'Store owner', '#D9534F', 2, false, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
  ('c0a70001-0000-4000-8000-000000000004', 'service', 'مزود خدمة', 'Service provider', '#1E9E62', 3, false, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z'),
  ('c0a70001-0000-4000-8000-000000000005', 'vip', 'VIP', 'VIP', '#E8A23A', 4, false, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z')
on conflict (id) do nothing;

-- digits with an optional leading + (Arabic-Indic digits accepted); null when empty
create or replace function bp_phone_clean(v text) returns text language plpgsql immutable set search_path = public as $$
declare t text := translate(coalesce(v, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'); d text; plus boolean;
begin
  plus := t ~ '^\\s*(\\+|00)';
  d := regexp_replace(t, '\\D', '', 'g');
  d := regexp_replace(d, '^00', '');
  if d = '' then return null; end if;
  if length(d) < 3 or length(d) > 15 then perform bp_raise('INVALID_PHONE'); end if;
  return case when plus then '+' else '' end || d;
end $$;
-- 05… / +9665… / 9665… compare equal
create or replace function bp_phone_key(p text) returns text language sql immutable set search_path = public as $$
  select case when d ~ '^9665[0-9]{8}$' then '0' || substr(d, 4) when d ~ '^5[0-9]{8}$' then '0' || d else d end
  from (select regexp_replace(coalesce(p, ''), '\\D', '', 'g') d) x
$$;
create or replace function bp_contact_cats_live() returns setof contact_cats language sql stable set search_path = public as $$
  select * from contact_cats where deleted_at is null order by sort, created_at, id
$$;
-- the given ids that are live categories; none -> the default (or first) category
create or replace function bp_contact_cats_check(ids jsonb) returns jsonb language plpgsql stable set search_path = public as $$
declare out_ jsonb;
begin
  select coalesce(jsonb_agg(x order by x), '[]'::jsonb) into out_ from (
    select distinct lower(e) x from jsonb_array_elements_text(case when jsonb_typeof(ids) = 'array' then ids else '[]' end) e
     where exists (select 1 from contact_cats c where c.id::text = lower(e) and c.deleted_at is null)) s;
  if jsonb_array_length(out_) = 0 then
    select coalesce(jsonb_build_array(c.id::text), '[]'::jsonb) into out_ from contact_cats c where c.deleted_at is null
      order by c.is_default desc, c.sort, c.created_at limit 1;
  end if;
  return coalesce(out_, '[]'::jsonb);
end $$;
create or replace function bp_contact_json(c contacts) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'phone2', c.phone2, 'company', c.company, 'note', c.note,
           'cats', coalesce(c.cats::jsonb, '[]'), 'created_at', c.created_at, 'updated_at', c.updated_at,
           'last_at', s.last_at, 'visits', coalesce(s.visits, 0), 'spent', coalesce(s.spent, 0))
  from (select max(sold_at) last_at, count(*) visits, sum(total) spent from sales
         where customer_name = c.name and deleted_at is null and status <> 'void') s
$$;
create or replace function bp_contacts_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cat text := nullif(trim(coalesce(a->>'cat', '')), ''); q text := nullif(trim(coalesce(a->>'q', '')), ''); qp text;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'view');
  qp := bp_phone_key(q);
  return jsonb_build_object(
    'contacts', coalesce((select jsonb_agg(bp_contact_json(c) order by lower(c.name), c.id) from contacts c
       where c.deleted_at is null
         and (cat is null or c.cats::jsonb ? lower(cat))
         and (q is null or c.name ilike '%' || q || '%' or c.company ilike '%' || q || '%' or c.note ilike '%' || q || '%'
              or (length(qp) >= 3 and (bp_phone_key(c.phone) like '%' || qp || '%' or bp_phone_key(c.phone2) like '%' || qp || '%')))), '[]'::jsonb),
    'cats', coalesce((select jsonb_agg(to_jsonb(k) - 'sync_xid' || jsonb_build_object('count',
       (select count(*) from contacts c where c.deleted_at is null and c.cats::jsonb ? k.id::text)) order by k.sort, k.created_at, k.id)
       from bp_contact_cats_live() k), '[]'::jsonb));
end $$;
create or replace function bp_contacts_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); old contacts; nm text := nullif(trim(coalesce(a->>'name', '')), '');
  ph text; ph2 text; dup contacts; cats jsonb;
begin
  perform bp_require(array['owner','staff']);
  if (a->>'id') is not null and cid is null then perform bp_raise('INVALID_ID'); end if;
  select * into old from contacts where id = cid;
  perform bp_need('customers', case when old.id is not null and old.deleted_at is null then 'edit' else 'add' end);
  if nm is null then perform bp_raise('NAME_REQUIRED'); end if;
  if length(nm) > 80 then perform bp_raise('NAME_TOO_LONG'); end if;
  ph := bp_phone_clean(a->>'phone'); ph2 := bp_phone_clean(a->>'phone2');
  if length(coalesce(a->>'company', '')) > 500 or length(coalesce(a->>'note', '')) > 500 then perform bp_raise('TOO_LONG'); end if;
  if ph is not null and not coalesce((a->>'allow_duplicate')::boolean, false)
     and not (old.id is not null and bp_phone_key(old.phone) = bp_phone_key(ph)) then
    select * into dup from contacts c where c.deleted_at is null and c.id is distinct from cid
       and (bp_phone_key(c.phone) = bp_phone_key(ph) or bp_phone_key(c.phone2) = bp_phone_key(ph)) limit 1;
    if dup.id is not null then
      return jsonb_build_object('bp_error', 'DUPLICATE_PHONE', 'contact_id', dup.id, 'contact_name', dup.name);
    end if;
  end if;
  cats := bp_contact_cats_check(a->'cats');
  if old.id is not null then
    update contacts set name = nm, phone = ph, phone2 = ph2, company = nullif(trim(coalesce(a->>'company', '')), ''),
      note = nullif(trim(coalesce(a->>'note', '')), ''), cats = cats::text, deleted_at = null,
      updated_at = greatest(now(), contacts.updated_at + interval '1 millisecond') where id = old.id;
  else
    cid := coalesce(cid, gen_random_uuid());
    insert into contacts(id, name, phone, phone2, company, note, cats, created_by)
      values (cid, nm, ph, ph2, nullif(trim(coalesce(a->>'company', '')), ''), nullif(trim(coalesce(a->>'note', '')), ''), cats::text, auth.uid());
  end if;
  return (select bp_contact_json(c) from contacts c where c.id = cid);
end $$;
create or replace function bp_contacts_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(coalesce(a->>'id', a#>>'{}'));
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'delete');
  update contacts set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = cid and deleted_at is null;
  if not found then perform bp_raise('NOT_FOUND'); end if;
  return jsonb_build_object('id', cid, 'deleted', true);
end $$;
create or replace function bp_contact_cats_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); old contact_cats; ar text; en text; col text; def boolean; srt int;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'edit');
  if cid is not null then
    select * into old from contact_cats where id = cid and deleted_at is null;
    if old.id is null then perform bp_raise('NOT_FOUND'); end if;
  end if;
  ar := coalesce(nullif(trim(coalesce(a->>'name_ar', '')), ''), nullif(trim(coalesce(a->>'name_en', '')), ''));
  if ar is null then perform bp_raise('NAME_REQUIRED'); end if;
  en := coalesce(nullif(trim(coalesce(a->>'name_en', '')), ''), ar);
  if length(ar) > 40 or length(en) > 40 then perform bp_raise('NAME_TOO_LONG'); end if;
  if exists (select 1 from contact_cats k where k.deleted_at is null and k.id is distinct from cid and trim(k.name_ar) = ar) then perform bp_raise('DUPLICATE'); end if;
  col := case when coalesce(a->>'color', '') ~ '^#[0-9A-Fa-f]{6}$' then a->>'color' else coalesce(old.color, '#4A68F0') end;
  def := coalesce((a->>'is_default')::boolean, old.is_default, false);
  srt := coalesce(round(nullif(a->>'sort', '')::numeric)::int, old.sort, (select coalesce(max(sort), 0) + 1 from contact_cats));
  if def then
    update contact_cats set is_default = false, updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where is_default and deleted_at is null and id is distinct from cid;
  end if;
  if old.id is not null then
    update contact_cats set name_ar = ar, name_en = en, color = col, is_default = def, sort = srt,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = cid;
  else
    cid := gen_random_uuid();
    insert into contact_cats(id, name_ar, name_en, color, sort, is_default) values (cid, ar, en, col, srt, def);
  end if;
  return (select to_jsonb(k) - 'sync_xid' || jsonb_build_object('count', (select count(*) from contacts c where c.deleted_at is null and c.cats::jsonb ? k.id::text))
            from contact_cats k where k.id = cid);
end $$;
create or replace function bp_contact_cats_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); mv uuid := bp_uuid_or_null(a->>'move_to'); cat contact_cats; alone int; moved int := 0; r contacts; l jsonb;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'delete');
  select * into cat from contact_cats where id = cid and deleted_at is null;
  if cat.id is null then perform bp_raise('NOT_FOUND'); end if;
  if (select count(*) from contact_cats where deleted_at is null) <= 1 then perform bp_raise('LAST_CATEGORY'); end if;
  if (a->>'move_to') is not null and (mv is null or mv = cid or not exists (select 1 from contact_cats where id = mv and deleted_at is null)) then
    perform bp_raise('INVALID_INPUT');
  end if;
  select count(*) into alone from contacts c where c.deleted_at is null and c.cats::jsonb ? cid::text and jsonb_array_length(c.cats::jsonb) = 1;
  if alone > 0 and mv is null then return jsonb_build_object('bp_error', 'CAT_NOT_EMPTY', 'count', alone); end if;
  for r in select * from contacts c where c.deleted_at is null and c.cats::jsonb ? cid::text loop
    l := r.cats::jsonb - cid::text;
    if mv is not null and not (l ? mv::text) then l := l || jsonb_build_array(mv::text); moved := moved + 1; end if;
    update contacts set cats = l::text, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = r.id;
  end loop;
  update contact_cats set deleted_at = now(), is_default = false, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = cid;
  if cat.is_default then
    update contact_cats set is_default = true, updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = (select id from bp_contact_cats_live() limit 1);
  end if;
  return jsonb_build_object('id', cid, 'deleted', true, 'moved', moved);
end $$;
create or replace function bp_contacts_import(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare rows_ jsonb := case when jsonb_typeof(a->'rows') = 'array' then a->'rows' else '[]' end; cats jsonb; r jsonb; i int := 0;
  added int := 0; skipped int := 0; errs jsonb := '[]'; nm text; ph text; ph2 text;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'add');
  if jsonb_array_length(rows_) > 2000 then perform bp_raise('TOO_MANY_ROWS'); end if;
  cats := bp_contact_cats_check(case when nullif(a->>'cat', '') is null then '[]'::jsonb else jsonb_build_array(a->>'cat') end);
  for r in select e from jsonb_array_elements(rows_) e loop
    i := i + 1;
    begin
      nm := nullif(trim(coalesce(r->>'name', '')), '');
      if nm is null then skipped := skipped + 1; continue; end if;
      ph := bp_phone_clean(r->>'phone'); ph2 := bp_phone_clean(r->>'phone2');
      if ph is not null and exists (select 1 from contacts c where c.deleted_at is null
           and (bp_phone_key(c.phone) = bp_phone_key(ph) or bp_phone_key(c.phone2) = bp_phone_key(ph))) then
        skipped := skipped + 1; continue;
      end if;
      insert into contacts(id, name, phone, phone2, company, note, cats, created_by)
        values (gen_random_uuid(), left(nm, 80), ph, ph2, nullif(trim(coalesce(r->>'company', '')), ''), nullif(trim(coalesce(r->>'note', '')), ''), cats::text, auth.uid());
      added := added + 1;
    exception when others then
      errs := errs || jsonb_build_object('row', i, 'error', sqlerrm);
    end;
  end loop;
  return jsonb_build_object('added', added, 'skipped', skipped, 'errors', errs);
end $$;
do $$ declare f text; begin
  foreach f in array array['bp_phone_clean(text)','bp_phone_key(text)','bp_contact_cats_live()','bp_contact_cats_check(jsonb)','bp_contact_json(contacts)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_contacts_list(jsonb)','bp_contacts_save(jsonb)','bp_contacts_delete(jsonb)','bp_contact_cats_save(jsonb)','bp_contact_cats_delete(jsonb)','bp_contacts_import(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
