const e=`-- 0108 (3.10 notes attachments, approved notes-editor previews 6 + 7, 2026-12-15): a note keeps files (photos, scanned
-- documents, PDF). Mirror of shared/notes.mjs cleanAttachments + electron/repo.js. Paste after 0105. Safe to run twice.
--   * notes.attachments: JSON text [{ref, name, type 'image'|'pdf', kind 'file'|'photo'|'scan', size, at}], at most 20;
--     ref = 'sb:notes/<note id>/<file>' in the attachments bucket (the PC uploads its own files when it syncs).
--   * the bucket: whoever sees the note reads its files; its author (or notes.edit) adds them (bp_private.attachment_ok).
--     A file taken off a note stays in the bucket (members cannot delete objects), it is only no longer listed.
--   * Settings › الملاحظات › المرفقات: sales_rules.notes.att (on, types, max per note, scan look, photo size, 📎 badge).
--   * sync_rules 38 (the PC holds the column until then).

alter table notes add column if not exists attachments text not null default '[]';

-- ============================================================================ helpers
-- the files a save may keep: the note's own folder only, known fields, at most Settings' max (or as many as it had), never 20+
create or replace function bp_note_atts(l jsonb, nid uuid, old text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare sr jsonb; mx int := 10; had int := 0; out_ jsonb := '[]'; e jsonb; ref text;
begin
  if jsonb_typeof(l) <> 'array' then return '[]'; end if;
  begin
    select case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end into sr from settings where key = 'sales_rules';
  exception when others then sr := '{}';
  end;
  if sr #>> '{notes,att,max}' in ('5', '10', '20') then mx := (sr #>> '{notes,att,max}')::int; end if;
  begin had := jsonb_array_length(coalesce(old, '[]')::jsonb); exception when others then had := 0; end;
  mx := least(20, greatest(mx, had));
  for e in select x from jsonb_array_elements(l) x loop
    exit when jsonb_array_length(out_) >= mx;
    continue when jsonb_typeof(e) <> 'object';
    ref := e->>'ref';
    continue when ref is null or ref !~* ('^sb:notes/' || nid::text || '/[A-Za-z0-9._-]{1,120}$');
    continue when exists (select 1 from jsonb_array_elements(out_) y where y->>'ref' = ref);
    out_ := out_ || jsonb_build_array(jsonb_build_object(
      'ref', ref, 'name', coalesce(nullif(left(e->>'name', 120), ''), regexp_replace(ref, '^.*/', '')),
      'type', case when ref ~* '\\.pdf$' then 'pdf' else 'image' end,
      'kind', case when e->>'kind' in ('photo', 'scan') then e->>'kind' else 'file' end,
      'size', case when coalesce(e->>'size', '') ~ '^\\d{1,9}$' then least((e->>'size')::bigint, 10485760) else 0 end,
      'at', case when coalesce(e->>'at', '') ~ '^\\d{4}-\\d{2}-\\d{2}T[0-9:.]+Z?$' then e->'at' else 'null'::jsonb end));
  end loop;
  return out_;
end $$;

-- ============================================================================ notes:save (0097 + attachments)
-- a: {id?, new_id?, title, body, color, pinned, done, remind_at, sale_id, visibility 'all'|'private'|'mentioned',
--     section_id, mentions, cal_at, cal_repeat, attachments}: fields left out keep their value (older screens, imports)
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
      attachments = case when a ? 'attachments' then bp_note_atts(a->'attachments', nid, o.attachments)::text else o.attachments end,
      archive_auto = case when dn = 0 then 0 else o.archive_auto end, updated_at = now()
    where id = nid
    returning * into n;
  else
    perform bp_need('notes', 'add');
    nid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
    insert into notes(id, title, body, color, pinned, done, remind_at, sale_id, visibility, vis_ment, section_id, mentions, cal_at, cal_repeat,
                      attachments, created_by, created_by_name)
    values (nid, ti, bo, col, case when (a->>'pinned')::boolean then 1 else 0 end, dn, rem, nullif(a->>'sale_id','')::uuid, vis, vm,
      case when a ? 'section_id' then bp_note_section_ok(a->>'section_id') else bp_note_section_ok(cfg->>'section') end,
      bp_note_keep_ments(a->'mentions', coalesce(ti, '') || E'\\n' || coalesce(bo, ''), '[]')::text,
      bp_note_cal_ok(a->>'cal_at'), rep, bp_note_atts(a->'attachments', nid, '[]')::text, auth.uid(), (select display_name from profiles where user_id = auth.uid()))
    on conflict (id) do nothing
    returning * into n;
    if n.id is null then
      select * into n from notes where id = nid and created_by = auth.uid() and deleted_at is null;
      if n.id is null then perform bp_raise('FORBIDDEN'); end if;
    end if;
  end if;
  return to_jsonb(n) - 'sync_xid';
end $$;

-- ============================================================================ the bucket: the notes folder
create or replace function bp_private.attachment_ok(obj text, for_write boolean, obj_owner text default null) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); me profiles; top text; oid_txt text; v_id uuid; n int; mine boolean;
begin
  if r in ('owner', 'device') then return true; end if;
  if r is distinct from 'staff' then return false; end if;
  -- 2.9: the shop's sale print files, read only
  if obj ~* '^saleprints/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9._-]{1,90}\\.pdf$' then
    return not for_write;
  end if;
  -- staff: exactly <folder>/<uuid>/<file>
  top := split_part(obj, '/', 1); oid_txt := split_part(obj, '/', 2);
  if oid_txt !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or split_part(obj, '/', 3) = '' or split_part(obj, '/', 4) <> '' then return false; end if;
  v_id := oid_txt::uuid;
  select * into me from profiles where user_id = auth.uid();
  if top = 'expenses' then
    if for_write and not coalesce(me.can_expenses, false) then return false; end if;
    select count(*), bool_or(created_by = auth.uid() and deleted_at is null) into n, mine from expenses where id = v_id;
  elsif top = 'purchases' and to_regclass('public.purchases') is not null then
    if not coalesce((to_jsonb(me) ->> 'can_purchase')::boolean, false) then return false; end if;
    execute 'select count(*), bool_or(created_by = $2 and deleted_at is null) from public.purchases where id = $1'
      into n, mine using v_id, auth.uid();
  elsif top = 'notes' then
    -- 3.10: a note's files: whoever sees the note reads them; its author, or notes.edit, adds files
    if for_write and not (bp_can('notes', 'add') or bp_can('notes', 'edit')) then return false; end if;
    select count(*), bool_or(bp_note_visible(x) and (not for_write or x.created_by = auth.uid() or bp_can('notes', 'edit')))
      into n, mine from notes x where x.id = v_id and x.deleted_at is null;
  else
    return false;
  end if;
  -- a file for a row that doesn't exist yet may be uploaded (the app picks the id, uploads, then saves)
  -- and read back by its uploader only; once the row exists only its creator gets in.
  if n = 0 then return for_write or obj_owner = auth.uid()::text; end if;
  return coalesce(mine, false);
end $$;
revoke all on function bp_private.attachment_ok(text, boolean, text) from public, anon;
grant execute on function bp_private.attachment_ok(text, boolean, text) to authenticated;

-- ============================================================================ sync: notes.attachments, sync_rules 38
do $$ declare d text; n int;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''attachments''' in d) = 0 then
    d := regexp_replace(d, '(when ''notes''\\s+then array\\[[^\\]]*)\\]', '\\1,''attachments'']');
    if position('''attachments''' in d) = 0 then raise exception 'bp_sync_cols: the notes list was not found'; end if;
    execute d;
  end if;
  -- never lower the number another file of this release already raised
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  select coalesce(max((m[1])::int), 0) into n from regexp_matches(d, '''sync_rules'', ([0-9]+)', 'g') m;
  if n < 38 then
    d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 38');
    execute d;
  end if;
end $$;

-- ============================================================================ grants
revoke all on function bp_note_atts(jsonb, uuid, text) from public, anon, authenticated;
revoke all on function bp_notes_save(jsonb) from public, anon;
grant execute on function bp_notes_save(jsonb) to authenticated;
`;export{e as default};
