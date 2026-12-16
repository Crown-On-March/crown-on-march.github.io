const e=`-- 3.10 staff saved in Contacts (approved previews staff-contacts-previews 01-04, 2026-12-15):
--   * three fixed contact categories: «موظف» (staff), «موظف سابق» (former staff) and «طوارئ الموظفين» (staff emergency
--     contacts), the same ids as the PC's electron/contacts.js. They can be renamed and recoloured, never deleted.
--   * staff_access.contact_id / contact_made: the contact a staff member is linked to (made for them, or an existing
--     contact with the same mobile), emergency_contact_id: their emergency contact saved as its own contact.
--   * bp_staff_contact_sync(uid, mode): links / creates / refreshes the contact. mode auto = link the contact that
--     already has this mobile, else a new one; new = always a new contact; off = unlink (a contact made for them is
--     deleted, an existing one only loses the staff categories). The add-staff wizard sends the mode through
--     bp_staff_profile (contact_mode); afterwards a trigger keeps the contact in step with every staff edit.
--   * a linked contact keeps the staff member's name, mobile and staff category whatever saves it (screen, import, a
--     PC push): trigger contacts_staff_lock. A deleted staff member's contact becomes «former staff» (Settings:
--     former / remove the category / delete the contact); restoring them makes it «staff» again.
--   * who sees staff contacts (Settings, default owners + staff managers): bp_contacts_list leaves them out for others.
--   * bp_staff_contacts_backfill({dry}): the current staff not yet in Contacts, with what would happen, then saves them.
--   * Settings in sales_rules.contacts_ui.staff (shared/contacts-ui.mjs): {auto, emergency, show_role, on_delete, visible}.
--   * sync: the new staff_access columns go to the PCs (pull only, like 0098). No sync_rules change: the contacts and
--     categories already sync.
-- Paste in the Supabase SQL Editor after 0105; it is safe to run twice.

alter table staff_access add column if not exists contact_id uuid;
alter table staff_access add column if not exists contact_made boolean not null default false;
alter table staff_access add column if not exists emergency_contact_id uuid;
create index if not exists staff_access_contact on staff_access(contact_id) where contact_id is not null;

insert into contact_cats(id, sys, name_ar, name_en, color, sort, is_default, created_at, updated_at) values
  ('c0a70001-0000-4000-8000-000000000007', 'staff', 'موظف', 'Staff', '#1E9E62', 6, false, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z'),
  ('c0a70001-0000-4000-8000-000000000008', 'former_staff', 'موظف سابق', 'Former staff', '#9AA0B8', 7, false, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z'),
  ('c0a70001-0000-4000-8000-000000000009', 'staff_emergency', 'طوارئ الموظفين', 'Staff emergency contacts', '#E5484D', 8, false, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
on conflict (id) do nothing;

-- the shop's choices (shared/contacts-ui.mjs staffContacts mirrors these defaults)
create or replace function bp_staff_contact_rules() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'auto', coalesce((s->>'auto')::boolean, true),
    'emergency', coalesce((s->>'emergency')::boolean, false),
    'on_delete', case when s->>'on_delete' in ('former','remove','delete') then s->>'on_delete' else 'former' end,
    'visible', case when s->>'visible' in ('managers','all') then s->>'visible' else 'managers' end)
  from (select case when jsonb_typeof(r->'contacts_ui'->'staff') = 'object' then r->'contacts_ui'->'staff' else '{}'::jsonb end s
          from (select coalesce((select case when value ~ '^\\s*\\{' then value::jsonb end from settings where key = 'sales_rules'), '{}'::jsonb) r) x) y
$$;

-- the system category ids (by sys, so a renamed category still counts)
create or replace function bp_contact_cat_sys(k text) returns text language sql stable security definer set search_path = public as $$
  select id::text from contact_cats where sys = k and deleted_at is null order by created_at limit 1
$$;

-- cats (a JSON array as text) + add - remove; never empty (the default category then)
create or replace function bp_cats_edit(cats text, add_ text[], remove_ text[]) returns text language plpgsql stable set search_path = public as $$
declare l jsonb; x text;
begin
  begin l := coalesce(cats, '[]')::jsonb; exception when others then l := '[]'::jsonb; end;
  if jsonb_typeof(l) <> 'array' then l := '[]'::jsonb; end if;
  select coalesce(jsonb_agg(e), '[]'::jsonb) into l from jsonb_array_elements_text(l) e where not (e = any (coalesce(remove_, '{}')));
  foreach x in array coalesce(add_, '{}') loop
    if x is not null and not l ? x then l := l || to_jsonb(x); end if;
  end loop;
  if jsonb_array_length(l) = 0 then l := bp_contact_cats_check('[]'::jsonb); end if;
  return l::text;
end $$;

-- the caller may see staff numbers (Settings «who sees staff numbers»)
create or replace function bp_staff_contacts_visible() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or (bp_staff_contact_rules()->>'visible') = 'all'
      or bp_lim_bool('staff_add') or bp_lim_bool('staff_role') or bp_lim_bool('staff_pin')
$$;
-- a contact that belongs to the staff (linked to a staff member, or a staff emergency contact)
create or replace function bp_contact_is_staff(cid uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from staff_access s where s.role = 'staff' and (s.contact_id = cid or s.emergency_contact_id = cid))
$$;

-- the staff member's mobile as a contact number (null when it can't be one)
create or replace function bp_staff_phone(p text) returns text language plpgsql immutable set search_path = public as $$
begin
  return bp_phone_clean(p);
exception when others then return null;
end $$;

-- extra with the staff e-mail first (label work); other e-mails kept
create or replace function bp_extra_with_email(ex text, mail text) returns text language plpgsql stable set search_path = public as $$
declare o jsonb; l jsonb;
begin
  begin o := coalesce(ex, '{}')::jsonb; exception when others then o := '{}'::jsonb; end;
  if jsonb_typeof(o) <> 'object' then o := '{}'::jsonb; end if;
  if mail is null then return o::text; end if;
  l := case when jsonb_typeof(o->'emails') = 'array' then o->'emails' else '[]'::jsonb end;
  if exists (select 1 from jsonb_array_elements(l) e where lower(e->>'v') = lower(mail)) then return o::text; end if;
  return (o || jsonb_build_object('emails', jsonb_build_array(jsonb_build_object('l', 'work', 'v', lower(mail))) || l))::text;
end $$;

-- link / create / refresh the contact of one staff member. mode: null = refresh what is linked (the trigger),
-- auto | new | off (the wizard, the backfill)
create or replace function bp_staff_contact_sync(uid uuid, mode text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare s staff_access; r jsonb := bp_staff_contact_rules(); c contacts; ph text; k_staff text := bp_contact_cat_sys('staff');
  k_former text := bp_contact_cat_sys('former_staff'); k_em text := bp_contact_cat_sys('staff_emergency'); cid uuid; made boolean;
  em contacts; eph text;
begin
  select * into s from staff_access where id = uid;
  if s.id is null or s.role <> 'staff' then return null; end if;
  if mode is not null and mode not in ('auto','new','off') then perform bp_raise('INVALID_INPUT'); end if;
  if s.contact_id is not null then select * into c from contacts where id = s.contact_id; end if;
  ph := bp_staff_phone(s.phone);

  -- off: unlink (a contact made for them goes, an existing one only loses the staff categories)
  if mode = 'off' then
    update staff_access set contact_id = null, contact_made = false where id = uid; -- first: the lock trigger lets go
    if c.id is not null then
      if s.contact_made then
        update contacts set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id and deleted_at is null;
      else
        update contacts set cats = bp_cats_edit(cats, null, array[k_staff, k_former]), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id;
      end if;
    end if;
    return null;
  end if;

  -- a refresh with nothing linked does nothing
  if mode is null and c.id is null then return null; end if;

  -- deleted staff: the contact follows Settings › on_delete
  if s.deleted_at is not null then
    if c.id is null then
      if mode is null then return null; end if; -- only the backfill saves someone already deleted
    elsif (r->>'on_delete') = 'delete' then
      update contacts set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id and deleted_at is null;
      return c.id;
    elsif (r->>'on_delete') = 'remove' then
      update contacts set cats = bp_cats_edit(cats, null, array[k_staff, k_former]), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id;
      return c.id;
    else
      update contacts set cats = bp_cats_edit(cats, array[k_former], array[k_staff]), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id;
      return c.id;
    end if;
  end if;

  -- new link: the contact that has this mobile already (auto), else a new contact
  if c.id is null or (mode = 'new' and not s.contact_made) then
    if c.id is not null then -- «new» after an automatic link: the existing contact goes back to how it was
      update staff_access set contact_id = null, contact_made = false where id = uid;
      update contacts set cats = bp_cats_edit(cats, null, array[k_staff, k_former]), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id;
      c := null;
    end if;
    if coalesce(mode, 'auto') = 'auto' and ph is not null then
      select * into c from contacts x where x.deleted_at is null
         and (bp_phone_key(x.phone) = bp_phone_key(ph) or bp_phone_key(x.phone2) = bp_phone_key(ph))
         and not exists (select 1 from staff_access o where o.contact_id = x.id and o.id <> uid and o.deleted_at is null)
       order by x.created_at limit 1;
    end if;
    made := c.id is null;
    if made then
      cid := gen_random_uuid();
      -- the lock trigger reads the link, so the row is linked first
      update staff_access set contact_id = cid, contact_made = true where id = uid;
      insert into contacts(id, name, phone, cats, extra, created_by)
        values (cid, s.display_name, ph, bp_cats_edit('[]', array[case when s.deleted_at is null then k_staff else k_former end], null),
                bp_extra_with_email('{}', s.contact_email), auth.uid());
      select * into c from contacts where id = cid;
    else
      update staff_access set contact_id = c.id, contact_made = false where id = uid;
    end if;
  end if;

  -- refresh: name, mobile, e-mail and the staff category (the lock trigger sets name / mobile / category too)
  if s.deleted_at is null then
    update contacts set name = s.display_name, phone = coalesce(ph, phone),
           phone2 = case when ph is not null and bp_phone_key(phone2) = bp_phone_key(ph) then null else phone2 end,
           cats = bp_cats_edit(cats, array[k_staff], array[k_former]), extra = bp_extra_with_email(extra, s.contact_email), deleted_at = null,
           updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = c.id;
  else
    update contacts set cats = bp_cats_edit(cats, array[k_former], array[k_staff]), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id;
  end if;

  -- the emergency contact as its own contact (Settings, off by default)
  if (r->>'emergency')::boolean and s.deleted_at is null and s.emergency_name is not null and bp_staff_phone(s.emergency_phone) is not null then
    eph := bp_staff_phone(s.emergency_phone);
    if s.emergency_contact_id is not null then select * into em from contacts where id = s.emergency_contact_id and deleted_at is null; end if;
    if em.id is null then
      select * into em from contacts x where x.deleted_at is null
         and (bp_phone_key(x.phone) = bp_phone_key(eph) or bp_phone_key(x.phone2) = bp_phone_key(eph)) order by x.created_at limit 1;
    end if;
    if em.id is null then
      insert into contacts(id, name, phone, cats, note, created_by)
        values (gen_random_uuid(), s.emergency_name, eph, bp_cats_edit('[]', array[k_em], null),
                left('جهة طوارئ: ' || s.display_name || coalesce(' (' || case s.emergency_relation when 'father' then 'الأب' when 'mother' then 'الأم'
                  when 'spouse' then 'الزوج/الزوجة' when 'sibling' then 'أخ/أخت' when 'child' then 'ابن/ابنة' when 'relative' then 'قريب'
                  when 'friend' then 'صديق' when 'other' then 'أخرى' end || ')', ''), 500), auth.uid())
      returning * into em;
    else
      update contacts set cats = bp_cats_edit(cats, array[k_em], null), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = em.id;
    end if;
    update staff_access set emergency_contact_id = em.id where id = uid;
  end if;
  return c.id;
end $$;

-- every staff edit (name, mobile, e-mail, emergency, delete / restore) refreshes their contact
create or replace function bp_staff_contact_trg() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.role = 'staff' and (new.contact_id is not null or new.emergency_contact_id is not null) then
    perform bp_staff_contact_sync(new.id, null);
  end if;
  return null;
end $$;
drop trigger if exists staff_access_contact on staff_access;
create trigger staff_access_contact after update of display_name, phone, contact_email, emergency_name, emergency_relation, emergency_phone, deleted_at
  on staff_access for each row execute function bp_staff_contact_trg();

-- a linked contact keeps the staff member's name, mobile and category, and is not deleted while they work here
create or replace function bp_contacts_staff_lock() returns trigger language plpgsql security definer set search_path = public as $$
declare s staff_access; ph text;
begin
  select * into s from staff_access where contact_id = new.id and role = 'staff' and deleted_at is null limit 1;
  if s.id is null then return new; end if;
  new.name := s.display_name;
  ph := bp_staff_phone(s.phone);
  if ph is not null then new.phone := ph; end if;
  new.cats := bp_cats_edit(new.cats, array[bp_contact_cat_sys('staff')], array[bp_contact_cat_sys('former_staff')]);
  new.deleted_at := null;
  -- the name parts would show an old name in the form: the staff name is the whole name
  begin
    if new.extra is not null and new.extra::jsonb ?| array['first','last'] then new.extra := (new.extra::jsonb - 'first' - 'last')::text; end if;
  exception when others then null; end;
  return new;
end $$;
drop trigger if exists contacts_staff_lock on contacts;
create trigger contacts_staff_lock before insert or update on contacts for each row execute function bp_contacts_staff_lock();

-- the contact JSON carries the staff link: {user_id, username, preset, perms_name?, deleted, made, emergency_of?}
create or replace function bp_contact_staff_json(cid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('user_id', s.id, 'name', s.display_name, 'username', s.username, 'preset', s.preset,
              'deleted', s.deleted_at is not null, 'made', s.contact_made, 'start_date', s.start_date,
              'emergency_name', s.emergency_name, 'emergency_relation', s.emergency_relation, 'emergency_phone', s.emergency_phone)
       from staff_access s where s.contact_id = cid and s.role = 'staff' order by s.deleted_at nulls first limit 1),
    (select jsonb_build_object('emergency_of', s.id, 'name', s.display_name, 'relation', s.emergency_relation)
       from staff_access s where s.emergency_contact_id = cid and s.role = 'staff' limit 1))
$$;
create or replace function bp_contact_json(c contacts) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'phone2', c.phone2, 'company', c.company, 'note', c.note,
           'cats', coalesce(c.cats::jsonb, '[]'), 'extra', bp_contact_extra_json(c.extra), 'created_at', c.created_at, 'updated_at', c.updated_at,
           'last_at', s.last_at, 'visits', coalesce(s.visits, 0), 'spent', coalesce(s.spent, 0), 'staff', bp_contact_staff_json(c.id))
  from (select max(sold_at) last_at, count(*) visits, sum(total) spent from sales
         where customer_name = c.name and deleted_at is null and status <> 'void') s
$$;

-- the list leaves staff contacts out for people who may not see them (counts too)
create or replace function bp_contacts_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cat text := nullif(trim(coalesce(a->>'cat', '')), ''); q text := nullif(trim(coalesce(a->>'q', '')), ''); qp text;
  see boolean;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'view');
  qp := bp_phone_key(q);
  see := bp_staff_contacts_visible();
  return jsonb_build_object(
    'contacts', coalesce((select jsonb_agg(bp_contact_json(c) order by lower(c.name), c.id) from contacts c
       where c.deleted_at is null
         and (see or not bp_contact_is_staff(c.id))
         and (cat is null or c.cats::jsonb ? lower(cat))
         and (q is null or c.name ilike '%' || q || '%' or c.company ilike '%' || q || '%' or c.note ilike '%' || q || '%'
              or (bp_contact_extra_json(c.extra) - 'photo')::text ilike '%' || q || '%'
              or (length(qp) >= 3 and (bp_phone_key(c.phone) like '%' || qp || '%' or bp_phone_key(c.phone2) like '%' || qp || '%'
                   or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(bp_contact_extra_json(c.extra)->'phones') = 'array'
                                then bp_contact_extra_json(c.extra)->'phones' else '[]' end) p where bp_phone_key(p->>'v') like '%' || qp || '%'))))), '[]'::jsonb),
    'cats', coalesce((select jsonb_agg(to_jsonb(k) - 'sync_xid' || jsonb_build_object('count',
       (select count(*) from contacts c where c.deleted_at is null and c.cats::jsonb ? k.id::text and (see or not bp_contact_is_staff(c.id))))
       order by k.sort, k.created_at, k.id)
       from bp_contact_cats_live() k), '[]'::jsonb),
    'staff_visible', see);
end $$;

-- a staff member's contact is not deleted from Contacts while they work here (delete the staff member instead)
create or replace function bp_contacts_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(coalesce(a->>'id', a#>>'{}'));
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'delete');
  if exists (select 1 from staff_access where contact_id = cid and role = 'staff' and deleted_at is null) then perform bp_raise('STAFF_CONTACT'); end if;
  update contacts set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = cid and deleted_at is null;
  if not found then perform bp_raise('NOT_FOUND'); end if;
  update staff_access set contact_id = null, contact_made = false where contact_id = cid;
  update staff_access set emergency_contact_id = null where emergency_contact_id = cid;
  return jsonb_build_object('id', cid, 'deleted', true);
end $$;

-- the three staff categories can't be deleted (they can be renamed / recoloured)
do $$ declare d text; begin
  d := pg_get_functiondef('bp_contact_cats_delete(jsonb)'::regprocedure);
  if position('SYSTEM_CATEGORY' in d) = 0 then
    d := regexp_replace(d, '(if cat\\.id is null then perform bp_raise\\(''NOT_FOUND''\\); end if;)',
                        E'\\\\1\\n  if cat.sys in (''staff'',''former_staff'',''staff_emergency'') then perform bp_raise(''SYSTEM_CATEGORY''); end if;');
    if position('SYSTEM_CATEGORY' in d) = 0 then raise exception 'bp_contact_cats_delete: the NOT_FOUND line was not found'; end if;
    -- «the last category» counts the shop's own ones: the staff categories never hold the default
    d := replace(d, 'from contact_cats where deleted_at is null) <= 1',
                    'from contact_cats where deleted_at is null and coalesce(sys, '''') not in (''staff'',''former_staff'',''staff_emergency'')) <= 1');
    execute d;
  end if;
end $$;

-- bp_staff_profile learns contact_mode (auto | new | off): the add-staff wizard's «save in Contacts» box
do $$ declare d text; begin
  d := pg_get_functiondef('bp_staff_profile(jsonb)'::regprocedure);
  if position('contact_mode' in d) = 0 then
    d := regexp_replace(d, '(\\n\\s*return bp_staff_row\\(uid\\);)',
                        E'\\n  if a ? ''contact_mode'' and b.role = ''staff'' then perform bp_staff_contact_sync(uid, a->>''contact_mode''); end if;\\\\1');
    if position('contact_mode' in d) = 0 then raise exception 'bp_staff_profile: the return line was not found'; end if;
    execute d;
  end if;
end $$;

-- the staff row tells the screens which contact is theirs
create or replace function bp_staff_row(uid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('user_id', sa.id, 'display_name', sa.display_name, 'username', sa.username, 'email', sa.email, 'role', sa.role,
    'active', sa.active = 1, 'preset', sa.preset, 'perms', sa.perms, 'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
    'last_sign_in_at', u.last_sign_in_at, 'can_expenses', p.can_expenses, 'can_purchase', p.can_purchase, 'created_at', p.created_at,
    'contact_email', sa.contact_email, 'emergency_name', sa.emergency_name, 'emergency_relation', sa.emergency_relation,
    'emergency_phone', sa.emergency_phone, 'start_date', sa.start_date, 'onboard_at', sa.onboard_at,
    'contact_id', sa.contact_id, 'contact_made', sa.contact_made, 'emergency_contact_id', sa.emergency_contact_id)
  from staff_access sa left join profiles p on p.user_id = sa.id left join auth.users u on u.id = sa.id where sa.id = uid
$$;

-- the current staff not in Contacts yet: {dry: true} lists what would happen, {} saves them (owners)
create or replace function bp_staff_contacts_backfill(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare dry boolean := coalesce((a->>'dry')::boolean, false); s staff_access; out_ jsonb := '[]'; m contacts; ph text; res text;
begin
  if bp_require(array['owner','staff']) <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
  for s in select * from staff_access where role = 'staff' and contact_id is null order by deleted_at nulls first, display_name loop
    ph := bp_staff_phone(s.phone);
    m := null;
    if ph is not null then
      select * into m from contacts x where x.deleted_at is null
         and (bp_phone_key(x.phone) = bp_phone_key(ph) or bp_phone_key(x.phone2) = bp_phone_key(ph))
         and not exists (select 1 from staff_access o where o.contact_id = x.id) order by x.created_at limit 1;
    end if;
    res := case when s.deleted_at is not null then 'former' when m.id is not null then 'link' when ph is null then 'name_only' else 'new' end;
    if not dry then perform bp_staff_contact_sync(s.id, 'auto'); end if;
    out_ := out_ || jsonb_build_object('user_id', s.id, 'name', s.display_name, 'phone', s.phone, 'result', res,
                                       'contact_id', m.id, 'contact_name', m.name, 'contact_cats', coalesce(m.cats::jsonb, '[]'));
  end loop;
  return jsonb_build_object('rows', out_, 'saved', not dry);
end $$;

-- ============================================================================ sync (pull only on the PC)
do $$ declare d text; begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''emergency_contact_id''' in d) = 0 then
    d := regexp_replace(d, '(when ''staff_access''\\s+then array\\[[^\\]]*)\\]', '\\1,''contact_id'',''contact_made'',''emergency_contact_id'']');
    if position('''emergency_contact_id''' in d) = 0 then raise exception 'bp_sync_cols: the staff_access list was not found'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_staff_contact_sync(uuid, text)', 'bp_staff_contact_rules()', 'bp_contact_cat_sys(text)', 'bp_contact_is_staff(uuid)',
                           'bp_contact_staff_json(uuid)', 'bp_staff_contacts_visible()', 'bp_staff_contact_trg()', 'bp_contacts_staff_lock()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_staff_contacts_backfill(jsonb)', 'bp_contacts_list(jsonb)', 'bp_contacts_delete(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
