const e=`-- Notes upgrade «الملاحظات» (notes-upgrade previews 0-6, approved 2026-12-11, large tiles the default view). Mirror of
-- the notes functions of electron/repo.js and shared/notes.mjs. Paste after 0096. Safe to run twice.
--   * note_sections (synced): the sections / categories of the notes; five ready ones; no section = «عام».
--   * notes: section_id, archived_at (archived by hand), archive_auto (-1 = brought back, kept out of the auto archive),
--     mentions (json [{t:'s'|'c', id, name, phone?, cat?, seen?}]: @staff and @clients / suppliers), cal_at (its date on the
--     calendar, 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM'), cal_repeat, vis_ment (private + the mentioned staff see it).
--   * the archive: by hand, or done notes untouched for Settings › الملاحظات › auto archive days (worked out when read).
--   * the body stays plain text: '☐ ' / '☑ ' checklist items, '• ' bullets, '1. ' numbers, '———' a divider,
--     **bold**, ==highlight==, @Name mentions.
--   * permissions (limits): note_archive (missing = allowed), note_sections (owner only by default; supervisor preset yes).
--   * Settings: sales_rules.notes. Phone push of a new mention: bp_push_notes (Edge Function notify-push).
--   * sync_rules 36 (the PC holds note_sections and the new notes columns until then).

-- ============================================================================ tables
create table if not exists note_sections (
  id uuid primary key, name text not null, name_en text, icon text, color text, sort int not null default 0, created_by text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
do $$ begin
  execute 'create index if not exists note_sections_sync_xid on note_sections(sync_xid)';
  execute 'create or replace trigger note_sections_xid before update on note_sections for each row execute function bp_touch_xid()';
  execute 'alter table note_sections enable row level security';
  execute 'revoke all on note_sections from anon, authenticated';
end $$;
alter table notes add column if not exists section_id uuid;
alter table notes add column if not exists archived_at timestamptz;
alter table notes add column if not exists archive_auto int not null default 0;
alter table notes add column if not exists mentions text not null default '[]';
alter table notes add column if not exists cal_at text;
alter table notes add column if not exists cal_repeat text not null default 'none';
alter table notes add column if not exists vis_ment int not null default 0;
create index if not exists notes_section on notes(section_id);
create index if not exists notes_cal_at on notes(cal_at);

-- the ready sections (shared/notes.mjs SEED_SECTIONS: same ids and dates as on the PC)
insert into note_sections(id, name, name_en, icon, color, sort, created_at, updated_at) values
  ('a0e5e340-0000-4000-8000-000000000001', 'طلبات البضاعة', 'Stock orders', '📦', '#EA8A1A', 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('a0e5e340-0000-4000-8000-000000000002', 'الصيانة', 'Repairs', '🔧', '#0E7490', 2, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('a0e5e340-0000-4000-8000-000000000003', 'العملاء', 'Customers', '👥', '#16A34A', 3, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('a0e5e340-0000-4000-8000-000000000004', 'الشرائح والباقات', 'SIMs and packages', '💳', '#7C3AED', 4, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
  ('a0e5e340-0000-4000-8000-000000000005', 'المحل والإدارة', 'Shop and admin', '🏪', '#DB2777', 5, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')
on conflict (id) do nothing;

-- ============================================================================ helpers
-- Settings › الملاحظات (shared/notes.mjs DEFAULT_NOTES + sales_rules.notes)
create or replace function bp_notes_cfg() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare sr jsonb; o jsonb;
begin
  begin
    select case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end into sr from settings where key = 'sales_rules';
  exception when others then sr := '{}';
  end;
  o := case when jsonb_typeof(sr->'notes') = 'object' then sr->'notes' else '{}' end;
  return jsonb_build_object(
    'section', case when bp_uuid_or_null(o->>'section') is not null then o->'section' else 'null'::jsonb end,
    'ticked_bottom', coalesce(case when jsonb_typeof(o->'ticked_bottom') = 'boolean' then o->'ticked_bottom' end, 'true'),
    'auto_done', coalesce(case when jsonb_typeof(o->'auto_done') = 'boolean' then o->'auto_done' end, 'false'),
    'mention_staff', coalesce(case when jsonb_typeof(o->'mention_staff') = 'boolean' then o->'mention_staff' end, 'true'),
    'mention_cats', case when jsonb_typeof(o->'mention_cats') = 'array' then o->'mention_cats'
      else '["c0a70001-0000-4000-8000-000000000001","c0a70001-0000-4000-8000-000000000002","c0a70001-0000-4000-8000-000000000005","c0a70001-0000-4000-8000-000000000006"]' end,
    'auto_archive', case when o->>'auto_archive' in ('0','7','14','30') then (o->>'auto_archive')::int else 14 end,
    'cal_hide_done', coalesce(case when jsonb_typeof(o->'cal_hide_done') = 'boolean' then o->'cal_hide_done' end, 'true'));
end $$;
create or replace function bp_note_ments(s text) returns jsonb language plpgsql immutable as $$
declare j jsonb;
begin
  j := coalesce(s, '[]')::jsonb;
  return case when jsonb_typeof(j) = 'array' then j else '[]' end;
exception when others then return '[]';
end $$;
-- a body line: 0 = not a checklist item, 1 = open, 2 = ticked (shared/notes.mjs lineOf)
create or replace function bp_note_kind(s text) returns int language sql immutable as $$
  select case when s ~ '^(☑|✅|\\[[xX]\\]\\s)' then 2 when s ~ '^(☐|\\[ \\]\\s)' then 1 else 0 end
$$;
create or replace function bp_note_strip(s text) returns text language sql immutable as $$
  select regexp_replace(s, '^(☑\\s?|✅\\s?|☐\\s?|\\[[ xX]\\]\\s)', '')
$$;
-- '[ ] ' / '[x] ' / '- ' / '---' typed -> the marks (normalizeBody)
create or replace function bp_note_norm(b text) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(regexp_replace(regexp_replace(replace(b, E'\\r', ''),
           '^\\[ \\]\\s', '☐ ', 'gn'), '^\\[[xX]\\]\\s', '☑ ', 'gn'), '^- ', '• ', 'gn'), '^---\\s*$', '———', 'gn')
$$;
create or replace function bp_note_prog(b text) returns jsonb language sql immutable as $$
  select jsonb_build_object('done', count(*) filter (where bp_note_kind(l) = 2), 'total', count(*) filter (where bp_note_kind(l) > 0))
  from unnest(string_to_array(coalesce(b, ''), E'\\n')) l
$$;
-- the checklist items naming @name: {open, total}
create or replace function bp_note_items(b text, nm text) returns jsonb language sql immutable as $$
  select jsonb_build_object('open', count(*) filter (where bp_note_kind(l) = 1), 'total', count(*))
  from unnest(string_to_array(coalesce(b, ''), E'\\n')) l where nm is not null and bp_note_kind(l) > 0 and position('@' || nm in l) > 0
$$;
-- tick / untick line i (from 0); bottom: the ticked items move below the open ones of that list (tickLine)
create or replace function bp_note_tick_body(b text, i int, on_ boolean, bottom boolean) returns text language plpgsql immutable as $$
declare r text[] := string_to_array(coalesce(b, ''), E'\\n'); n int; a int; z int; opn text[] := '{}'; dn text[] := '{}'; k int;
begin
  n := coalesce(array_length(r, 1), 0);
  if i is null or i < 0 or i >= n or bp_note_kind(r[i + 1]) = 0 then return b; end if;
  r[i + 1] := case when on_ then '☑ ' else '☐ ' end || bp_note_strip(r[i + 1]);
  if bottom then
    a := i + 1; z := i + 1;
    while a > 1 and bp_note_kind(r[a - 1]) > 0 loop a := a - 1; end loop;
    while z < n and bp_note_kind(r[z + 1]) > 0 loop z := z + 1; end loop;
    for k in a..z loop
      if bp_note_kind(r[k]) = 2 then dn := dn || r[k]; else opn := opn || r[k]; end if;
    end loop;
    r := r[1:a - 1] || opn || dn || r[z + 1:n];
  end if;
  return array_to_string(r, E'\\n');
end $$;
-- the mentions whose @name is still in the text; a staff member's «seen» is kept from the old list (keepMentions)
create or replace function bp_note_keep_ments(l jsonb, txt text, old jsonb) returns jsonb language plpgsql immutable as $$
declare out_ jsonb := '[]'; m jsonb; nm text; seen text[] := '{}'; k text; x jsonb; o jsonb;
begin
  if jsonb_typeof(l) is distinct from 'array' then return '[]'; end if;
  for m in select * from jsonb_array_elements(l) loop
    exit when jsonb_array_length(out_) >= 30;
    if jsonb_typeof(m) <> 'object' or coalesce(m->>'t', '') not in ('s', 'c') or bp_uuid_or_null(m->>'id') is null then continue; end if;
    nm := left(trim(regexp_replace(regexp_replace(coalesce(m->>'name', ''), '[\\n\\r@]', ' ', 'g'), '\\s+', ' ', 'g')), 60);
    k := (m->>'t') || ':' || lower(m->>'id');
    if nm = '' or k = any(seen) or position('@' || nm in coalesce(txt, '')) = 0 then continue; end if;
    seen := seen || k;
    x := jsonb_build_object('t', m->>'t', 'id', lower(m->>'id'), 'name', nm);
    if m->>'t' = 'c' then
      if coalesce(m->>'phone', '') <> '' then x := x || jsonb_build_object('phone', left(regexp_replace(m->>'phone', '[^0-9+]', '', 'g'), 20)); end if;
      if bp_uuid_or_null(m->>'cat') is not null then x := x || jsonb_build_object('cat', lower(m->>'cat')); end if;
    else
      o := null;
      select e into o from jsonb_array_elements(case when jsonb_typeof(old) = 'array' then old else '[]' end) e
       where e->>'t' = 's' and lower(e->>'id') = lower(m->>'id') limit 1;
      x := x || jsonb_build_object('seen', coalesce((o->>'seen')::boolean, false));
    end if;
    out_ := out_ || jsonb_build_array(x);
  end loop;
  return out_;
end $$;
create or replace function bp_note_mentions_me(s text) returns boolean language sql stable as $$
  select exists (select 1 from jsonb_array_elements(bp_note_ments(s)) e where e->>'t' = 's' and e->>'id' = auth.uid()::text)
$$;
-- who sees a note: shared; the author; private «me + the mentioned» (vis_ment) for the staff it names
create or replace function bp_note_visible(n notes) returns boolean language sql stable as $$
  select n.visibility = 'all' or n.created_by = auth.uid() or (n.vis_ment = 1 and bp_note_mentions_me(n.mentions))
$$;
create or replace function bp_note_can_archive() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or coalesce((bp_limit('note_archive') #>> '{}')::boolean, true)
$$;
create or replace function bp_note_cal_ok(v text) returns text language plpgsql immutable as $$
declare s text := nullif(trim(replace(coalesce(v, ''), 'T', ' ')), '');
begin
  if s is null then return null; end if;
  if s !~ '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2}(:\\d{2})?)?$' then perform bp_raise('INVALID_DATE'); end if;
  return left(s, 16);
end $$;
create or replace function bp_note_section_ok(v text) returns uuid language sql stable security definer set search_path = public as $$
  select id from note_sections where id = bp_uuid_or_null(v) and deleted_at is null
$$;
create or replace function bp_note_get(nid uuid) returns notes language plpgsql stable security definer set search_path = public as $$
declare n notes;
begin
  select * into n from notes where id = nid and deleted_at is null;
  if n.id is null or not bp_note_visible(n) then perform bp_raise('NOT_FOUND'); end if;
  return n;
end $$;

-- ============================================================================ notes:list
-- a: {filter all|open|done|reminders|due|mine|checklists|archive|calendar, section 'general'|uuid, contact, q, from, to}
create or replace function bp_notes_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); flt text := coalesce(a->>'filter', 'all'); me uuid := auth.uid(); cfg jsonb := bp_notes_cfg();
  cut timestamptz := case when (cfg->>'auto_archive')::int > 0 then now() - make_interval(days => (cfg->>'auto_archive')::int) end;
  sec text := nullif(a->>'section', ''); q text := lower(nullif(trim(coalesce(a->>'q', '')), '')); ct text := lower(nullif(a->>'contact', ''));
  f text := case when coalesce(a->>'from', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'from' end;
  t text := case when coalesce(a->>'to', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'to' end;
  nowl text := bp_now_local(); can_ed boolean := bp_can('notes', 'edit'); hide_done boolean := (cfg->>'cal_hide_done')::boolean;
begin
  if flt = 'archive' and not bp_note_can_archive() then perform bp_raise('FORBIDDEN'); end if;
  return coalesce((select jsonb_agg(x.j || jsonb_build_object('mentions', x.ments, 'mine', x.mine,
            'due', x.remind_at is not null and x.done = 0 and x.remind_at <= nowl, 'mentioned', x.me_m is not null,
            'unseen', x.me_m is not null and not coalesce((x.me_m->>'seen')::boolean, false), 'can_edit', x.mine or can_ed,
            'archived', x.arch, 'progress', x.prog, 'my_items', case when x.me_m is null then '{"open":0,"total":0}'::jsonb else bp_note_items(x.body, x.me_m->>'name') end,
            'sale_label', (select s.device_code || '-' || s.invoice_no from sales s where s.id = x.sale_id))
          order by x.done, x.pinned desc, x.updated_at desc)
    from (select to_jsonb(n) - 'sync_xid' j, n.done, n.pinned, n.updated_at, n.remind_at, n.sale_id, n.section_id, n.title, n.body, n.cal_repeat,
            m.ments, n.created_by = me mine, bp_note_prog(n.body) prog,
            (select e from jsonb_array_elements(m.ments) e where e->>'t' = 's' and e->>'id' = me::text limit 1) me_m,
            (n.archived_at is not null or (cut is not null and n.done = 1 and n.archive_auto <> -1 and n.updated_at < cut)) arch,
            left(coalesce(n.cal_at, n.remind_at), 10) d
          from notes n cross join lateral (select bp_note_ments(n.mentions) ments) m
          where n.deleted_at is null and bp_note_visible(n)) x
    where (flt = 'archive') = x.arch
      and (sec is null or (sec = 'general' and x.section_id is null) or x.section_id::text = sec)
      and (ct is null or exists (select 1 from jsonb_array_elements(x.ments) e where e->>'t' = 'c' and e->>'id' = ct))
      and (q is null or position(q in lower(coalesce(x.title, '') || E'\\n' || coalesce(x.body, ''))) > 0)
      and (flt in ('all', 'archive') or (flt = 'open' and x.done = 0) or (flt = 'done' and x.done = 1)
           or (flt = 'reminders' and x.remind_at is not null and x.done = 0)
           or (flt = 'due' and x.remind_at is not null and x.done = 0 and x.remind_at <= nowl)
           or (flt = 'mine' and x.me_m is not null)
           or (flt = 'checklists' and (x.prog->>'total')::int > 0)
           or (flt = 'calendar' and x.d is not null and not (hide_done and x.done = 1)
               and (case when coalesce(x.cal_repeat, 'none') <> 'none' then t is null or x.d <= t
                         else (f is null or x.d >= f) and (t is null or x.d <= t) end)))), '[]');
end $$;

-- ============================================================================ notes:save
-- a: {id?, new_id?, title, body, color, pinned, done, remind_at, sale_id, visibility 'all'|'private'|'mentioned',
--     section_id, mentions, cal_at, cal_repeat}: the 3.4 fields keep their value when left out (older screens, imports)
create or replace function bp_notes_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); nid uuid := nullif(a->>'id','')::uuid; n notes; o notes; cfg jsonb := bp_notes_cfg();
  col text := case when a->>'color' in ('yellow','blue','green','purple','red','gray') then a->>'color' else 'yellow' end;
  vis text := case when a->>'visibility' in ('private', 'mentioned') then 'private' else 'all' end;
  vm int := case when a->>'visibility' = 'mentioned' then 1 else 0 end;
  rem text := nullif(trim(coalesce(a->>'remind_at','')),'');
  ti text := nullif(trim(a->>'title'),''); bo text := nullif(trim(bp_note_norm(a->>'body')),'');
  dn int := case when (a->>'done')::boolean then 1 else 0 end; pr jsonb; mine boolean;
  rep text := case when a->>'cal_repeat' in ('none','weekly','monthly','yearly') then a->>'cal_repeat' else 'none' end;
begin
  if ti is null and bo is null then perform bp_raise('NOTE_EMPTY'); end if;
  if rem is not null then
    if rem !~ '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2}(:\\d{2})?)?$' then perform bp_raise('INVALID_DATE'); end if;
    rem := rpad(case when length(rem) = 10 then rem || ' 09:00' else rem end, 19, ':00');
  end if;
  pr := bp_note_prog(bo);
  if (cfg->>'auto_done')::boolean and (pr->>'total')::int > 0 and pr->>'done' = pr->>'total' then dn := 1; end if;
  if nid is not null then
    select * into o from notes where id = nid and deleted_at is null;
    if o.id is null then perform bp_raise('NOT_FOUND'); end if;
    if not bp_note_visible(o) then perform bp_raise('FORBIDDEN'); end if;
    mine := o.created_by = auth.uid();
    if not mine then perform bp_need('notes', 'edit'); end if;
    update notes set title = ti, body = bo, color = col,
      pinned = case when (a->>'pinned')::boolean then 1 else 0 end, done = dn,
      remind_at = case when a ? 'remind_at' then rem else o.remind_at end, sale_id = nullif(a->>'sale_id','')::uuid,
      visibility = case when mine then vis else o.visibility end,
      vis_ment = case when mine and a ? 'visibility' then vm else o.vis_ment end,
      section_id = case when a ? 'section_id' then bp_note_section_ok(a->>'section_id') else o.section_id end,
      mentions = bp_note_keep_ments(case when a ? 'mentions' then a->'mentions' else bp_note_ments(o.mentions) end,
                                    coalesce(ti, '') || E'\\n' || coalesce(bo, ''), bp_note_ments(o.mentions))::text,
      cal_at = case when a ? 'cal_at' then bp_note_cal_ok(a->>'cal_at') else o.cal_at end,
      cal_repeat = case when a ? 'cal_repeat' then rep else o.cal_repeat end,
      archive_auto = case when dn = 0 then 0 else o.archive_auto end, updated_at = now()
    where id = nid
    returning * into n;
  else
    perform bp_need('notes', 'add');
    nid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
    insert into notes(id, title, body, color, pinned, done, remind_at, sale_id, visibility, vis_ment, section_id, mentions, cal_at, cal_repeat,
                      created_by, created_by_name)
    values (nid, ti, bo, col, case when (a->>'pinned')::boolean then 1 else 0 end, dn, rem, nullif(a->>'sale_id','')::uuid, vis, vm,
      case when a ? 'section_id' then bp_note_section_ok(a->>'section_id') else bp_note_section_ok(cfg->>'section') end,
      bp_note_keep_ments(a->'mentions', coalesce(ti, '') || E'\\n' || coalesce(bo, ''), '[]')::text,
      bp_note_cal_ok(a->>'cal_at'), rep, auth.uid(), (select display_name from profiles where user_id = auth.uid()))
    on conflict (id) do nothing
    returning * into n;
    if n.id is null then
      select * into n from notes where id = nid and created_by = auth.uid() and deleted_at is null;
      if n.id is null then perform bp_raise('FORBIDDEN'); end if;
    end if;
  end if;
  return to_jsonb(n) - 'sync_xid';
end $$;

-- ============================================================================ the small changes
-- {id, line, on}: tick a checklist line (the author, notes.edit, or a person the note mentions)
create or replace function bp_notes_tick(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); n notes := bp_note_get(bp_uuid_or_null(a->>'id')); cfg jsonb := bp_notes_cfg(); b text; pr jsonb;
begin
  if not (n.created_by = auth.uid() or bp_can('notes', 'edit') or bp_note_mentions_me(n.mentions)) then perform bp_raise('FORBIDDEN'); end if;
  b := bp_note_tick_body(n.body, (a->>'line')::int, coalesce((a->>'on')::boolean, false), (cfg->>'ticked_bottom')::boolean);
  pr := bp_note_prog(b);
  update notes set body = b, updated_at = now(),
    done = case when (cfg->>'auto_done')::boolean and (pr->>'total')::int > 0 and pr->>'done' = pr->>'total' then 1 else done end
  where id = n.id returning * into n;
  return to_jsonb(n) - 'sync_xid';
end $$;
-- {id, on}: archive / bring back (the author, or note_archive)
create or replace function bp_notes_archive(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); n notes := bp_note_get(bp_uuid_or_null(a->>'id')); on_ boolean := coalesce((a->>'on')::boolean, true);
begin
  if not (n.created_by = auth.uid() or bp_note_can_archive()) then perform bp_raise('FORBIDDEN'); end if;
  update notes set archived_at = case when on_ then now() end, archive_auto = case when on_ then 0 else -1 end, updated_at = now()
  where id = n.id returning * into n;
  return to_jsonb(n) - 'sync_xid';
end $$;
-- {id, date}: the calendar moved the note to another day (its time and reminder move with it)
create or replace function bp_notes_move(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); n notes := bp_note_get(bp_uuid_or_null(a->>'id')); d text := a->>'date'; frm text; days int;
begin
  if coalesce(d, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_DATE'); end if;
  if not (n.created_by = auth.uid() or bp_can('notes', 'edit')) then perform bp_raise('FORBIDDEN'); end if;
  frm := left(coalesce(n.cal_at, n.remind_at), 10);
  days := case when frm is null then 0 else d::date - frm::date end;
  update notes set
    cal_at = case when n.cal_at is not null then d || substr(n.cal_at, 11) when n.remind_at is null then d else null end,
    remind_at = case when n.remind_at is not null then to_char(left(n.remind_at, 10)::date + days, 'YYYY-MM-DD') || substr(n.remind_at, 11) end,
    updated_at = now()
  where id = n.id returning * into n;
  return to_jsonb(n) - 'sync_xid';
end $$;
-- {id}: I saw the note that mentions me
create or replace function bp_notes_seen(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); n notes := bp_note_get(bp_uuid_or_null(a->>'id')); l jsonb := bp_note_ments(n.mentions);
begin
  if not exists (select 1 from jsonb_array_elements(l) e where e->>'t' = 's' and e->>'id' = auth.uid()::text and not coalesce((e->>'seen')::boolean, false)) then
    return 'true';
  end if;
  update notes set updated_at = now(), mentions = (select jsonb_agg(case when e->>'t' = 's' and e->>'id' = auth.uid()::text
                                                       then e || '{"seen":true}' else e end) from jsonb_array_elements(l) e)::text
  where id = n.id;
  return 'true';
end $$;

-- ============================================================================ sections
create or replace function bp_notes_sections(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('notes', 'view');
begin
  return coalesce((select jsonb_agg(to_jsonb(s) - 'sync_xid' order by s.sort, s.name) from note_sections s where s.deleted_at is null), '[]');
end $$;
-- {id?, new_id?, name, name_en, icon, color, sort, delete?}: the owner or note_sections (notes of a deleted section go to «عام»)
create or replace function bp_notes_section_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); sid uuid := bp_uuid_or_null(a->>'id'); o note_sections; s note_sections;
  nm text := left(trim(regexp_replace(coalesce(a->>'name', ''), '\\s+', ' ', 'g')), 40);
  ne text := nullif(left(trim(regexp_replace(coalesce(a->>'name_en', ''), '\\s+', ' ', 'g')), 40), '');
  ic text := case when length(trim(coalesce(a->>'icon', ''))) between 1 and 8 then trim(a->>'icon') else '📝' end;
  co text := case when coalesce(a->>'color', '') ~ '^#[0-9a-fA-F]{6}$' then a->>'color' else '#3B4FD0' end;
begin
  if not (r = 'owner' or bp_lim_bool('note_sections')) then perform bp_raise('FORBIDDEN'); end if;
  if sid is not null then
    select * into o from note_sections where id = sid and deleted_at is null;
    if o.id is null then perform bp_raise('NOT_FOUND'); end if;
  end if;
  if coalesce((a->>'delete')::boolean, false) then
    if o.id is null then perform bp_raise('NOT_FOUND'); end if;
    update note_sections set deleted_at = now(), updated_at = now() where id = sid;
    update notes set section_id = null, updated_at = now() where section_id = sid;
    return 'true';
  end if;
  if nm = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if o.id is not null then
    update note_sections set name = nm, name_en = ne, icon = ic, color = co,
      sort = case when a ? 'sort' and jsonb_typeof(a->'sort') = 'number' then greatest(0, least(9999, (a->>'sort')::numeric::int)) else sort end, updated_at = now()
    where id = sid returning * into s;
  else
    insert into note_sections(id, name, name_en, icon, color, sort, created_by)
    values (coalesce(bp_uuid_or_null(a->>'new_id'), gen_random_uuid()), nm, ne, ic, co,
      case when jsonb_typeof(a->'sort') = 'number' then greatest(0, least(9999, (a->>'sort')::numeric::int))
           else coalesce((select max(sort) from note_sections where deleted_at is null), 0) + 1 end, auth.uid()::text)
    on conflict (id) do nothing
    returning * into s;
    if s.id is null then select * into s from note_sections where id = bp_uuid_or_null(a->>'new_id'); end if;
  end if;
  return to_jsonb(s) - 'sync_xid';
end $$;

-- ============================================================================ who can be mentioned
create or replace function bp_notes_people(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('notes', 'view');
begin
  if not (bp_notes_cfg()->>'mention_staff')::boolean then return '[]'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', display_name, 'role', role) order by case role when 'owner' then 0 else 1 end, display_name)
    from staff_access where deleted_at is null and active <> 0 and role in ('owner','staff')), '[]');
end $$;
-- {q}: contacts of the categories @ may search (Settings › الملاحظات), by name or phone; max 12
create or replace function bp_notes_contacts(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); mc jsonb := bp_notes_cfg()->'mention_cats'; q text := nullif(trim(coalesce(a->>'q', '')), ''); qp text;
begin
  if not (bp_can('customers', 'view') or bp_can('pos', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  qp := bp_phone_key(q);
  return coalesce((select jsonb_agg(y.x order by y.x->>'name') from (
    select jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'company', c.company,
             'cat', (select k from jsonb_array_elements_text(coalesce(c.cats::jsonb, '[]')) k where mc ? k limit 1)) x
    from contacts c
    where c.deleted_at is null and exists (select 1 from jsonb_array_elements_text(coalesce(c.cats::jsonb, '[]')) k where mc ? k)
      and (q is null or c.name ilike '%' || q || '%' or c.company ilike '%' || q || '%'
           or (length(qp) >= 3 and (bp_phone_key(c.phone) like '%' || qp || '%' or bp_phone_key(c.phone2) like '%' || qp || '%')))
    order by lower(c.name) limit 12) y), '[]');
end $$;

-- ============================================================================ phone push of a new mention (service role only)
create or replace function bp_push_notes() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('mentions', coalesce((select jsonb_agg(jsonb_build_object('note_id', n.id, 'user_id', e->>'id',
           'title', coalesce(n.title, left(n.body, 60)), 'by', n.created_by_name))
         from notes n cross join lateral jsonb_array_elements(bp_note_ments(n.mentions)) e
         where n.deleted_at is null and n.done = 0 and n.archived_at is null and n.updated_at > now() - interval '30 minutes'
           and e->>'t' = 's' and not coalesce((e->>'seen')::boolean, false) and e->>'id' is distinct from n.created_by::text
           and (n.visibility = 'all' or n.vis_ment = 1)), '[]'))
$$;

-- ============================================================================ the page view picks: «notes» / «cols.notes»
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_prefs_views(jsonb)'::regprocedure);
  if position('"cols.notes"' in d) = 0 then
    d := replace(d, '"cols.contacts":"list",', '"cols.contacts":"list","notes":"string","cols.notes":"list",');
    if position('"cols.notes"' in d) = 0 then raise exception 'bp_prefs_views: the kinds were not found'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ permissions: note_archive, note_sections (shared/perms.json)
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_perms_normalize(jsonb)'::regprocedure);
  if position('''note_archive''' in d) = 0 then
    d := regexp_replace(d, '''br_reports''\\]', '''br_reports'',''note_sections'']');
    d := regexp_replace(d, '''br_recv'',', '''br_recv'',''note_archive'',');
    if position('''note_archive''' in d) = 0 or position('''note_sections''' in d) = 0 then raise exception 'bp_perms_normalize: the lists were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_perm_preset(text)'::regprocedure);
  if position('note_archive' in d) = 0 then
    d := replace(d, '"br_recv":true', '"br_recv":true,"note_archive":true');
    d := replace(d, '"ws_sell":true}', '"ws_sell":true,"note_sections":true}');
    if position('note_archive' in d) = 0 or position('note_sections' in d) = 0 then raise exception 'bp_perm_preset: the presets were not found'; end if;
    execute d;
  end if;
end $$;
-- staff on the supervisor preset: its new switch
update staff_access sa set
  perms = bp_perms_normalize(jsonb_set(sa.perms, '{limits}', coalesce(sa.perms->'limits', '{}') || '{"note_sections":true}')),
  updated_at = now()
where sa.role = 'staff' and sa.preset = 'supervisor' and sa.perms ? 'areas'
  and not (coalesce(sa.perms->'limits', '{}') ? 'note_sections');

-- ============================================================================ sync: note_sections + the notes columns, sync_rules 36
do $$ declare d text; n int;
begin
  d := pg_get_functiondef('bp_sync_tables()'::regprocedure);
  if position('''note_sections''' in d) = 0 then
    d := regexp_replace(d, '''\\]', ''',''note_sections'']');
    if position('''note_sections''' in d) = 0 then raise exception 'bp_sync_tables: the list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''note_sections''' in d) = 0 then
    d := regexp_replace(d, '(when ''notes''\\s+then array\\[[^\\]]*)\\]', '\\1,''section_id'',''archived_at'',''archive_auto'',''mentions'',''cal_at'',''cal_repeat'',''vis_ment'']');
    d := regexp_replace(d, '(when ''loyalty_moves'')', 'when ''note_sections''    then array[''id'',''name'',''name_en'',''icon'',''color'',''sort'',''created_by'',''created_at'',''updated_at'',''deleted_at'']
    \\1');
    if position('''note_sections''' in d) = 0 or position('''vis_ment''' in d) = 0 then raise exception 'bp_sync_cols: lists not found'; end if;
    execute d;
  end if;
  -- never lower the number another file of this release already raised
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  select coalesce(max((m[1])::int), 0) into n from regexp_matches(d, '''sync_rules'', ([0-9]+)', 'g') m;
  if n < 36 then
    d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 36');
    execute d;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_notes_list(jsonb)', 'bp_notes_save(jsonb)', 'bp_notes_tick(jsonb)', 'bp_notes_archive(jsonb)', 'bp_notes_move(jsonb)',
                           'bp_notes_seen(jsonb)', 'bp_notes_sections(jsonb)', 'bp_notes_section_save(jsonb)', 'bp_notes_people(jsonb)', 'bp_notes_contacts(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_notes_cfg()', 'bp_note_can_archive()', 'bp_note_section_ok(text)', 'bp_note_get(uuid)', 'bp_push_notes()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  grant execute on function bp_push_notes() to service_role;
end $$;
`;export{e as default};
