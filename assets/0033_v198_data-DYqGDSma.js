const e=`-- 0033: Board Phone POS 1.9.8 (b9) — the import / export centre.
--   * sales_rules.data_io: the centre's settings (shared/dataio.mjs checkDataIo); who may import (owner | perm) and
--     who may export (owner | perm) are enforced here on top of each data's own permission.
--   * bp_data_rows / bp_import_apply keep their 1.3 bodies (renamed *_v13, no longer callable by the app) behind
--     wrappers that check the who-may rule first.
--   * sales_archive: sales and returns brought in from the shop's old program. Read-only, kept apart from the sales
--     (no stock, vault or report effect); brought in only before the shop's official start (trial_resets 'official').
--   * fix (1.9.7): bp_contacts_save failed on the web for an existing contact ("column reference cats is ambiguous":
--     the variable had the column's name); the import's update / merge of customers and suppliers goes through it.
--   * bp_log_add learns the client actions import.file / import.undo (imports the screen runs through the save
--     channels, and their undo).
create table if not exists sales_archive (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('sale', 'return')),
  doc_no text not null check (length(doc_no) between 1 and 60),
  doc_at text not null check (doc_at ~ '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$'),
  customer text, phone text, payment text, items text, invoice text, reason text, note text,
  vat bigint not null default 0, total bigint not null,
  batch_id uuid not null, file_name text,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists sales_archive_doc on sales_archive(kind, lower(doc_no));
create index if not exists sales_archive_batch on sales_archive(batch_id);
create index if not exists sales_archive_sync_xid on sales_archive(sync_xid);
alter table sales_archive enable row level security;
revoke all on sales_archive from anon, authenticated;
create or replace trigger sales_archive_xid before update on sales_archive for each row execute function bp_touch_xid();

-- sales_rules.data_io
create or replace function bp_data_io_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'format' and coalesce(t->>'format', '') not in ('xlsx','csv','pdf','bpbak'))
     or (t ? 'on_exist' and coalesce(t->>'on_exist', '') not in ('ask','skip','update'))
     or (t ? 'stock' and coalesce(t->>'stock', '') not in ('replace','add'))
     or (t ? 'who_import' and coalesce(t->>'who_import', '') not in ('owner','perm'))
     or (t ? 'who_export' and coalesce(t->>'who_export', '') not in ('owner','perm'))
     or exists (select 1 from unnest(array['phone_norm','vat_incl','backup','weekly','log']) x where t ? x and jsonb_typeof(t->x) <> 'boolean') then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
end $$;

create or replace function bp_sales_rules_check(j jsonb) returns void language plpgsql immutable set search_path = public as $$
declare t jsonb := j->'tamara';
begin
  if exists (select 1 from unnest(array['cust_name_req','cust_phone_req','walkin_btn','save_contact','review_default','sup_name_req','sup_phone_req','save_supplier']) x where j ? x and jsonb_typeof(j->x) <> 'boolean')
     or (j ? 'req_min' and (jsonb_typeof(j->'req_min') <> 'number' or (j->>'req_min')::numeric not between 0 and 100000000))
     or (j ? 'review_ask' and coalesce(j->>'review_ask', '') not in ('required','optional','always','never'))
     or (j ? 'dupe_level' and coalesce(j->>'dupe_level', '') not in ('strict','medium','loose'))
     or (j ? 'tamara' and jsonb_typeof(t) <> 'object') then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if jsonb_typeof(t) = 'object' and (
       (t ? 'pct' and (jsonb_typeof(t->'pct') <> 'number' or (t->>'pct')::numeric not between 0 and 30))
       or (t ? 'fixed' and (jsonb_typeof(t->'fixed') <> 'number' or (t->>'fixed')::numeric not between 0 and 100000 or (t->>'fixed')::numeric <> round((t->>'fixed')::numeric)))
       or (t ? 'vat' and (jsonb_typeof(t->'vat') <> 'number' or (t->>'vat')::numeric not between 0 and 30))
       or (t ? 'payer' and coalesce(t->>'payer', '') not in ('customer','shop'))
       or (t ? 'months' and (jsonb_typeof(t->'months') <> 'array' or jsonb_array_length(t->'months') not between 1 and 12
                             or exists (select 1 from jsonb_array_elements(t->'months') m where jsonb_typeof(m) <> 'number' or m::text::numeric not between 1 and 24 or m::text::numeric <> round(m::text::numeric))))
       or exists (select 1 from unnest(array['on','staff']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  perform bp_trial_check(j->'trial'); -- b2
  perform bp_labels_check(j->'labels'); -- b7
  perform bp_data_io_check(j->'data_io'); -- b9
end $$;

-- who may import / export (the owner always; staff when the setting is 'perm' and, for an export, the Export permission)
create or replace function bp_io_gate(kind text) returns void language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); io jsonb := coalesce(bp_sale_rules()->'data_io', '{}');
begin
  if r = 'owner' then return; end if;
  if kind = 'export' then
    if coalesce(io->>'who_export', 'perm') <> 'perm' or not bp_lim_bool('export') then perform bp_raise('FORBIDDEN'); end if;
  elsif coalesce(io->>'who_import', 'owner') <> 'perm' then perform bp_raise('FORBIDDEN');
  end if;
end $$;

do $$ begin
  if to_regprocedure('bp_data_rows_v13(jsonb)') is null then alter function bp_data_rows(jsonb) rename to bp_data_rows_v13; end if;
  if to_regprocedure('bp_import_apply_v13(jsonb)') is null then alter function bp_import_apply(jsonb) rename to bp_import_apply_v13; end if;
end $$;
create or replace function bp_data_rows(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform bp_io_gate('export');
  return bp_data_rows_v13(a);
end $$;
create or replace function bp_import_apply(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform bp_io_gate('import');
  return bp_import_apply_v13(a);
end $$;

-- {kind: 'sale' | 'return', rows: [{doc_no, date, customer, phone, payment, items, invoice, reason, note, vat, total}]
--  (money in halalas), dry_run, file_name, batch_id?} -> {created, updated, unchanged, skipped, errors, batch_id, dry_run}
create or replace function bp_archive_import(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text := a->>'kind'; rws jsonb := a->'rows'; dry boolean := coalesce((a->>'dry_run')::boolean, false);
  b uuid := coalesce(bp_uuid_or_null(a->>'batch_id'), gen_random_uuid()); res jsonb; r jsonb; i int := 0;
  created int := 0; unchanged int := 0; skipped int := 0; errs jsonb := '[]'; seen text[] := '{}';
  no text; at_ text; tot numeric; vt numeric; fname text := nullif(left(trim(coalesce(a->>'file_name', '')), 200), '');
begin
  perform bp_need('sales', 'view');
  perform bp_io_gate('import');
  if k is null or k not in ('sale', 'return') then perform bp_raise('INVALID_INPUT'); end if;
  if exists (select 1 from trial_resets where kind = 'official' and deleted_at is null) then perform bp_raise('ARCHIVE_CLOSED'); end if;
  if rws is null or jsonb_typeof(rws) <> 'array' or jsonb_array_length(rws) = 0 then perform bp_raise('IMPORT_EMPTY'); end if;
  if jsonb_array_length(rws) > 5000 then perform bp_raise('IMPORT_TOO_MANY'); end if;
  for r in select x from jsonb_array_elements(rws) x loop
    i := i + 1;
    if jsonb_typeof(r) <> 'object' then r := '{}'; end if;
    no := nullif(trim(coalesce(r->>'doc_no', '')), '');
    at_ := coalesce(r->>'date', '');
    if no is null or length(no) > 60 then errs := errs || jsonb_build_object('row', i, 'field', 'doc_no', 'code', 'REQUIRED'); skipped := skipped + 1; continue; end if;
    if at_ !~ '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2}(:\\d{2})?)?$' then errs := errs || jsonb_build_object('row', i, 'field', 'date', 'code', 'INVALID_DATE'); skipped := skipped + 1; continue; end if;
    if jsonb_typeof(r->'total') <> 'number' or (r->>'total')::numeric <> round((r->>'total')::numeric) or abs((r->>'total')::numeric) > 1e11 then
      errs := errs || jsonb_build_object('row', i, 'field', 'total', 'code', 'INVALID_NUMBER'); skipped := skipped + 1; continue; end if;
    if r ? 'vat' and jsonb_typeof(r->'vat') not in ('number', 'null') or (jsonb_typeof(r->'vat') = 'number' and ((r->>'vat')::numeric <> round((r->>'vat')::numeric) or abs((r->>'vat')::numeric) > 1e11)) then
      errs := errs || jsonb_build_object('row', i, 'field', 'vat', 'code', 'INVALID_NUMBER'); skipped := skipped + 1; continue; end if;
    if lower(no) = any (seen) then errs := errs || jsonb_build_object('row', i, 'field', 'doc_no', 'code', 'DUPLICATE_IN_FILE'); skipped := skipped + 1; continue; end if;
    seen := seen || lower(no);
    if exists (select 1 from sales_archive where kind = k and lower(doc_no) = lower(no) and deleted_at is null) then unchanged := unchanged + 1; continue; end if;
    if not dry then
      insert into sales_archive(kind, doc_no, doc_at, customer, phone, payment, items, invoice, reason, note, vat, total, batch_id, file_name, created_by)
      values (k, no, case length(at_) when 10 then at_ || ' 12:00:00' when 16 then at_ || ':00' else at_ end,
              left(nullif(trim(r->>'customer'), ''), 80), left(nullif(trim(r->>'phone'), ''), 20), left(nullif(trim(r->>'payment'), ''), 30),
              left(nullif(trim(r->>'items'), ''), 2000), left(nullif(trim(r->>'invoice'), ''), 60), left(nullif(trim(r->>'reason'), ''), 200),
              left(nullif(trim(r->>'note'), ''), 500), coalesce((r->>'vat')::bigint, 0), (r->>'total')::bigint, b, fname, auth.uid());
    end if;
    created := created + 1;
  end loop;
  if not dry then
    perform bp_log('import.apply', 'import', case k when 'sale' then 'sales' else 'returns' end, null, fname,
                   jsonb_build_object('entity', k || '_archive', 'file_name', fname, 'rows', jsonb_array_length(rws), 'created', created,
                                      'unchanged', unchanged, 'skipped', skipped, 'errors', jsonb_array_length(errs), 'batch_id', b));
  end if;
  return jsonb_build_object('created', created, 'updated', 0, 'unchanged', unchanged, 'skipped', skipped, 'errors', errs, 'batch_id', b, 'dry_run', dry);
end $$;

-- {kind?, from?, to?} -> rows, newest first
create or replace function bp_archive_list(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k text := coalesce(a->>'kind', ''); f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', '');
begin
  perform bp_need('sales', 'view');
  return coalesce((select jsonb_agg(to_jsonb(x) - 'sync_xid' order by x.doc_at desc, x.doc_no) from (
    select * from sales_archive where deleted_at is null and (k not in ('sale', 'return') or kind = k)
      and (f = '' or doc_at >= f) and (t = '' or doc_at < t || ' 99') order by doc_at desc limit 20000) x), '[]');
end $$;

-- {batch_id} -> {removed}: the undo of one archive import (the owner, or the person who brought it in)
create or replace function bp_archive_undo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare b uuid := bp_uuid_or_null(a->>'batch_id'); r text := bp_require(array['owner','staff']); n int;
begin
  perform bp_need('sales', 'view');
  if b is null then perform bp_raise('INVALID_INPUT'); end if;
  if r <> 'owner' and exists (select 1 from sales_archive where batch_id = b and deleted_at is null and created_by is distinct from auth.uid()) then
    perform bp_raise('FORBIDDEN'); end if;
  update sales_archive set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where batch_id = b and deleted_at is null;
  get diagnostics n = row_count;
  perform bp_log('import.undo', 'import', 'archive', null, null, jsonb_build_object('batch_id', b, 'removed', n));
  return jsonb_build_object('removed', n);
end $$;

create or replace function bp_log_add(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); act text := a->>'action'; cat text; lid uuid;
begin
  cat := case act when 'print.reprint' then 'print' when 'auth.sign_in' then 'auth' when 'auth.sign_out' then 'auth' when 'export.file' then 'export'
                    when 'terminal.update' then 'settings' when 'invoice.send' then 'print'
                    when 'import.file' then 'import' when 'import.undo' then 'import' end; -- 1.9.8 (b9)
  if cat is null then perform bp_raise('FORBIDDEN'); end if;
  -- web terminal profiles live in the browser (spec §4.6): their change is logged by the client
  if act = 'terminal.update' and not bp_can('settings', 'edit') then perform bp_raise('FORBIDDEN'); end if;
  lid := bp_log(act, cat, left(a->>'entity_type', 40), left(a->>'entity_id', 80), left(a->>'entity_label', 120),
                case when jsonb_typeof(a->'details') = 'object' and length((a->'details')::text) <= 4000
                     then (a->'details') - 'pin' - 'password' - 'mid' else '{}' end);
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

-- 1.9.7 fix: the variable is cats_ (it was cats, the name of the column)
create or replace function bp_contacts_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); old contacts; nm text := nullif(trim(coalesce(a->>'name', '')), '');
  ph text; ph2 text; dup contacts; cats_ jsonb;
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
  cats_ := bp_contact_cats_check(a->'cats');
  if old.id is not null then
    update contacts set name = nm, phone = ph, phone2 = ph2, company = nullif(trim(coalesce(a->>'company', '')), ''),
      note = nullif(trim(coalesce(a->>'note', '')), ''), cats = cats_::text, deleted_at = null,
      updated_at = greatest(now(), contacts.updated_at + interval '1 millisecond') where id = old.id;
  else
    cid := coalesce(cid, gen_random_uuid());
    insert into contacts(id, name, phone, phone2, company, note, cats, created_by)
      values (cid, nm, ph, ph2, nullif(trim(coalesce(a->>'company', '')), ''), nullif(trim(coalesce(a->>'note', '')), ''), cats_::text, auth.uid());
  end if;
  return (select bp_contact_json(c) from contacts c where c.id = cid);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_data_rows_v13(jsonb)', 'bp_import_apply_v13(jsonb)', 'bp_io_gate(text)', 'bp_data_io_check(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_data_rows(jsonb)', 'bp_import_apply(jsonb)', 'bp_archive_import(jsonb)', 'bp_archive_list(jsonb)', 'bp_archive_undo(jsonb)', 'bp_log_add(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
