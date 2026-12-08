const e=`-- 2.6.0 (Crown On March POS): the seven asks of 2026-12-08 (approved previews six-asks-dec8 1-7).
--   * products.description / description_en (≤ 600) and products.features (a JSON array text, ≤ 8 lines of ≤ 80):
--     bp_products_save + bp_products_variants_save keep them (kept when not sent); a staff member changing them needs
--     prod_details (main product) / var_custom (a variant) like the other details; bp_products_set_info for the Excel
--     import; the search finds them (sales_rules.prodinfo.on + search); bp_sale_json gives the items' features (+ the
--     main product's) to the receipt, the A4 invoice and the WhatsApp message.
--   * renaming a ready option / value (renames [{key, from, to, presets}]) renames it in sales_rules.products.presets
--     too (var_values for staff, like a new value).
--   * remote support: a cashier may allow the session with their own PIN by default (approve_roles.cashier true when
--     the shop never set it), and «the most a staff member may allow» (remote.staff_max_kind) caps a staff decision.
--   * the repair labour typed at the sale (repairs:save with fromSale): a cut over «أقصى خصم على الصيانة»
--     (rep_discount_pct) needs an approval with rep_parts.
--   * sync: products.description / description_en / features (bp_sync_cols), bp_me sync_rules 30.
-- Paste in the Supabase SQL Editor (project «Board Phone POS») after 0074. It is safe to run twice.

alter table products add column if not exists description text;
alter table products add column if not exists description_en text;
alter table products add column if not exists features text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_description_len') then
    alter table products add constraint products_description_len check (description is null or char_length(description) <= 600);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_description_en_len') then
    alter table products add constraint products_description_en_len check (description_en is null or char_length(description_en) <= 600);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_features_len') then
    alter table products add constraint products_features_len check (features is null or char_length(features) <= 1200);
  end if;
end $$;

-- the shop's choices (sales_rules.prodinfo), {} when not set
create or replace function bp_prodinfo() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select case when jsonb_typeof(v->'prodinfo') = 'object' then v->'prodinfo' end
                   from (select case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end v from settings where key = 'sales_rules') s), '{}'::jsonb);
$$;

-- a description: trimmed, blank-line runs folded, cut at the shop's max (150 | 300 | 600) -> text | null
create or replace function bp_desc_clean(v text) returns text language sql stable set search_path = public as $$
  select nullif(left(trim(regexp_replace(regexp_replace(replace(coalesce(v, ''), E'\\r', ''), E'[ \\t]+\\n', E'\\n', 'g'), E'\\n{3,}', E'\\n\\n', 'g')),
    case when (bp_prodinfo()->>'max') in ('150','300','600') then (bp_prodinfo()->>'max')::int else 300 end), '');
$$;

-- features: a JSON array, or JSON / lines of text -> a JSON array text of ≤ 8 distinct lines of ≤ 80, or null
create or replace function bp_features_clean(v jsonb) returns text language plpgsql immutable set search_path = public as $$
declare arr jsonb; t text; x text; out_ jsonb := '[]';
begin
  if v is null or jsonb_typeof(v) = 'null' then return null; end if;
  if jsonb_typeof(v) = 'array' then arr := v;
  elsif jsonb_typeof(v) = 'string' then
    t := trim(v #>> '{}');
    if left(t, 1) = '[' then begin arr := t::jsonb; exception when others then arr := null; end; end if;
    if arr is null or jsonb_typeof(arr) <> 'array' then arr := to_jsonb(regexp_split_to_array(t, E'\\n|\\\\s*[•·]\\\\s*')); end if;
  else return null; end if;
  for x in select e #>> '{}' from jsonb_array_elements(arr) e loop
    x := left(trim(regexp_replace(regexp_replace(coalesce(x, ''), '\\s+', ' ', 'g'), '^[-•·✓*]\\s*', '')), 80);
    if x = '' or out_ @> to_jsonb(array[x]) then continue; end if;
    out_ := out_ || to_jsonb(array[x]);
    exit when jsonb_array_length(out_) >= 8;
  end loop;
  return case when jsonb_array_length(out_) > 0 then out_::text end;
end $$;

-- ============================================================================ products:save (+ description / features)
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_products_save_v290' and pronamespace = 'public'::regnamespace) then
    alter function public.bp_products_save(jsonb) rename to bp_products_save_v290;
  end if;
  revoke all on function public.bp_products_save_v290(jsonb) from public, anon, authenticated;
end $$;

create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'id'); old products; res jsonb; nid uuid;
  d text := bp_desc_clean(a->>'description'); de text := bp_desc_clean(a->>'description_en'); f text := bp_features_clean(a->'features');
  hit boolean := a ? 'description' or a ? 'description_en' or a ? 'features';
begin
  if pid is not null then select * into old from products where id = pid; end if;
  res := bp_products_save_v290(a);
  if jsonb_typeof(res) <> 'string' or not hit then return res; end if;
  if old.id is not null and bp_role() <> 'owner'
     and ((a ? 'description' and d is distinct from old.description) or (a ? 'description_en' and de is distinct from old.description_en)
          or (a ? 'features' and f is distinct from old.features))
     and not exists (select 1 from approvals where id = bp_uuid_or_null(a->>'approvalId') and status = 'used' and used_ref = pid
                     and coalesce(details->'actions', '[]'::jsonb) @> '["prod_details"]'::jsonb) then
    perform bp_sw_rep(array['prod_details'], '{}', bp_uuid_or_null(a->>'approvalId'), pid);
  end if;
  nid := bp_uuid_or_null(res #>> '{}');
  if nid is not null then
    update products set
      description = case when a ? 'description' then d else description end,
      description_en = case when a ? 'description_en' then de else description_en end,
      features = case when a ? 'features' then f else features end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
    where id = nid and ((a ? 'description' and d is distinct from description) or (a ? 'description_en' and de is distinct from description_en)
                        or (a ? 'features' and f is distinct from features));
  end if;
  return res;
end $$;

-- ============================================================================ products:variantsSave (+ info, renames)
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_products_variants_save_v242' and pronamespace = 'public'::regnamespace) then
    alter function public.bp_products_variants_save(jsonb) rename to bp_products_variants_save_v242;
  end if;
  revoke all on function public.bp_products_variants_save_v242(jsonb) from public, anon, authenticated;
end $$;

create or replace function bp_products_variants_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pa jsonb := coalesce(a->'parent', '{}'); par products; ex products; v jsonb; o jsonb; res jsonb; i int; pid uuid; extra text[] := '{}'; off text[];
  vs jsonb := case when jsonb_typeof(a->'variants') = 'array' then a->'variants' else '[]' end;
  rn jsonb := case when jsonb_typeof(a->'renames') = 'array' then a->'renames' else '[]' end; r jsonb;
  sr jsonb; pr jsonb; pre jsonb; p jsonb; vals jsonb; k int; j int; tov text; fromv text; changed boolean := false;
  appr uuid := bp_uuid_or_null(a->>'approvalId');
begin
  if bp_uuid_or_null(pa->>'id') is not null then select * into par from products where id = (pa->>'id')::uuid and deleted_at is null; end if;
  if bp_role() <> 'owner' then
    if exists (select 1 from jsonb_array_elements(rn) x where coalesce((x->>'presets')::boolean, false)) then extra := extra || 'var_values'::text; end if;
    if exists (select 1 from jsonb_array_elements(vs) x where nullif(trim(coalesce(x->>'description', '')), '') is not null or bp_features_clean(x->'features') is not null)
      then extra := extra || 'var_custom'::text; end if;
    if par.id is not null and ((pa ? 'description' and bp_desc_clean(pa->>'description') is distinct from par.description)
        or (pa ? 'description_en' and bp_desc_clean(pa->>'description_en') is distinct from par.description_en)
        or (pa ? 'features' and bp_features_clean(pa->'features') is distinct from par.features)) then extra := extra || 'prod_details'::text; end if;
  end if;
  res := bp_products_variants_save_v242(a);
  pid := bp_uuid_or_null(res->>'id');
  -- staff: switches the 2.4.2 save did not ask for; an approval it already used for them covers these
  if cardinality(extra) > 0 then
    select coalesce(array_agg(x), '{}') into off from unnest(extra) x where not bp_rep_ok(x);
    if cardinality(off) > 0 and not exists (select 1 from approvals where id = appr and status = 'used' and coalesce(details->'actions', '[]'::jsonb) @> to_jsonb(off)) then
      perform bp_sw_rep(off, '{}', appr, pid);
    end if;
  end if;
  -- the main product's description / features (kept when not sent)
  if pid is not null and (pa ? 'description' or pa ? 'description_en' or pa ? 'features') then
    update products set
      description = case when pa ? 'description' then bp_desc_clean(pa->>'description') else description end,
      description_en = case when pa ? 'description_en' then bp_desc_clean(pa->>'description_en') else description_en end,
      features = case when pa ? 'features' then bp_features_clean(pa->'features') else features end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
    where id = pid;
  end if;
  -- each variant's own
  for i in 0 .. jsonb_array_length(vs) - 1 loop
    v := vs->i; o := res->'variants'->i;
    if o is null or not (v ? 'description' or v ? 'description_en' or v ? 'features') then continue; end if;
    update products set
      description = case when v ? 'description' then bp_desc_clean(v->>'description') else description end,
      description_en = case when v ? 'description_en' then bp_desc_clean(v->>'description_en') else description_en end,
      features = case when v ? 'features' then bp_features_clean(v->'features') else features end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
    where id = (o->>'id')::uuid;
  end loop;
  -- renames with «also in the ready options» (shared/product-rules.mjs renamePresets)
  if exists (select 1 from jsonb_array_elements(rn) x where coalesce((x->>'presets')::boolean, false)) then
    select case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end into sr from settings where key = 'sales_rules';
    sr := coalesce(sr, '{}');
    pr := case when jsonb_typeof(sr->'products') = 'object' then sr->'products' else '{}' end;
    pre := case when jsonb_typeof(pr->'presets') = 'array' then pr->'presets' end;
    if pre is not null then
      for r in select * from jsonb_array_elements(rn) loop
        if not coalesce((r->>'presets')::boolean, false) or jsonb_typeof(r->'key') <> 'string' then continue; end if;
        tov := left(trim(coalesce(r->>'to', '')), 30);
        if tov = '' then continue; end if;
        fromv := r->>'from';
        for k in 0 .. jsonb_array_length(pre) - 1 loop
          p := pre->k;
          if p->>'key' <> r->>'key' then continue; end if;
          if fromv is null or fromv = '' then
            if p->>'ar' is distinct from tov then
              if p->>'en' is null or p->>'en' = p->>'ar' then p := p || jsonb_build_object('en', tov); end if;
              p := p || jsonb_build_object('ar', tov); changed := true;
            end if;
          else
            vals := coalesce(p->'values', '[]');
            j := (select min(n - 1) from jsonb_array_elements_text(vals) with ordinality t(x, n) where x = fromv);
            if j is not null and fromv <> tov then
              -- the new name takes the old one's place; a copy of it further on goes (the editor's save may have added it)
              vals := jsonb_set(vals, array[j::text], to_jsonb(tov));
              vals := (select coalesce(jsonb_agg(x order by n), '[]') from (select x, n, row_number() over (partition by x order by n) c
                        from jsonb_array_elements_text(vals) with ordinality t(x, n)) z where c = 1);
              p := p || jsonb_build_object('values', vals); changed := true;
            end if;
          end if;
          pre := jsonb_set(pre, array[k::text], p);
        end loop;
      end loop;
      if changed then
        sr := sr || jsonb_build_object('products', pr || jsonb_build_object('presets', pre));
        update settings set value = sr::text, updated_at = greatest(now(), updated_at + interval '1 millisecond') where key = 'sales_rules';
      end if;
    end if;
    if coalesce((pr->>'rename_log')::boolean, true) then
      perform bp_log('product.variants', 'edit', 'product', pid::text, par.name, jsonb_build_object('renamed', rn));
    end if;
  end if;
  return res;
end $$;

-- ============================================================================ products:setInfo (Excel import; products › edit)
create or replace function bp_products_set_info(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare it jsonb; p products; d text; de text; f text; n int := 0;
begin
  perform bp_need('products', 'edit');
  perform bp_sw_rep(array['prod_details'], '{}', bp_uuid_or_null(a->>'approvalId'), null);
  for it in select * from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) limit 5000 loop
    if jsonb_typeof(it) <> 'object' then continue; end if;
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null;
    if p.id is null then continue; end if;
    d := case when it ? 'description' then bp_desc_clean(it->>'description') else p.description end;
    de := case when it ? 'description_en' then bp_desc_clean(it->>'description_en') else p.description_en end;
    f := case when it ? 'features' then bp_features_clean(it->'features') else p.features end;
    if d is not distinct from p.description and de is not distinct from p.description_en and f is not distinct from p.features then continue; end if;
    update products set description = d, description_en = de, features = f, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
    n := n + 1;
  end loop;
  if n > 0 then perform bp_log('product.info', 'edit', 'product', null, n::text, jsonb_build_object('changed', n)); end if;
  return jsonb_build_object('changed', n);
end $$;

-- ============================================================================ products:list: search the description + features
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_products_list(jsonb)'::regprocedure);
  if position('p.description ilike' in d) = 0 then
    n := replace(d, 'p.name_en ilike ''%'' || s || ''%'' or p.brand ilike ''%'' || s || ''%'')',
      'p.name_en ilike ''%'' || s || ''%'' or p.brand ilike ''%'' || s || ''%'') or (coalesce((bp_prodinfo()->>''on'')::boolean, true) and coalesce((bp_prodinfo()->>''search'')::boolean, true) and length(s) >= 2 and (p.description ilike ''%'' || s || ''%'' or p.description_en ilike ''%'' || s || ''%'' or p.features ilike ''%'' || s || ''%''))');
    if n = d then raise exception 'bp_products_list: the search step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ sales:get: the items' features (+ the main product's)
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sale_json(uuid, boolean)'::regprocedure);
  if position('''features'', pr.features' in d) = 0 then
    n := replace(d, 'jsonb_build_object(''kind'', pr.kind, ''name_en'', pr.name_en, ',
      'jsonb_build_object(''kind'', pr.kind, ''features'', pr.features, ''parent_features'', (select pp.features from products pp where pp.id = pr.parent_id), ''name_en'', pr.name_en, ');
    if n = d then raise exception 'bp_sale_json: the item extras were not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ remote support: cashier allows with own PIN
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_remote_cfg()'::regprocedure);
  if position('staff_max_kind' in d) = 0 then
    n := replace(d, '''approve_roles'', coalesce(r->''approve_roles'', ''{}''::jsonb),',
      '''approve_roles'', ''{"owner": true, "supervisor": true, "cashier": true}''::jsonb || case when jsonb_typeof(r->''approve_roles'') = ''object'' then r->''approve_roles'' else ''{}''::jsonb end,
    ''staff_max_kind'', case when r->>''staff_max_kind'' in (''check'',''view'',''control'') then r->>''staff_max_kind'' else ''control'' end,');
    if n = d then raise exception 'bp_remote_cfg: approve_roles was not found'; end if;
    execute n;
  end if;
  d := pg_get_functiondef('bp_remote_decide(jsonb)'::regprocedure);
  if position('staff_max_kind' in d) = 0 then
    n := replace(d, 'return bp_remote_start(s, coalesce(a->>''granted'', s.kind),',
      'return bp_remote_start(s, case when role_ = ''staff'' and coalesce((select preset from staff_access where id = auth.uid()), ''custom'') in (''cashier'',''accountant'',''custom'')
        and array_position(array[''check'',''view'',''control''], coalesce(a->>''granted'', s.kind)) > array_position(array[''check'',''view'',''control''], c->>''staff_max_kind'')
        then c->>''staff_max_kind'' else coalesce(a->>''granted'', s.kind) end,');
    if n = d then raise exception 'bp_remote_decide: the start step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ repairs:save: the labour cut at the sale
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_repairs_save_v250' and pronamespace = 'public'::regnamespace) then
    alter function public.bp_repairs_save(jsonb) rename to bp_repairs_save_v250;
  end if;
  revoke all on function public.bp_repairs_save_v250(jsonb) from public, anon, authenticated;
end $$;

create or replace function bp_repairs_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare rid uuid := bp_uuid_or_null(a->>'id'); oldp bigint; newp bigint; res jsonb; appr uuid := bp_uuid_or_null(a->>'approvalId');
begin
  if rid is not null then select price into oldp from repairs where id = rid and deleted_at is null; end if;
  res := bp_repairs_save_v250(a);
  if coalesce((a->>'fromSale')::boolean, false) and rid is not null and oldp > 0 and bp_role() <> 'owner' then
    select price into newp from repairs where id = rid;
    if newp < oldp and (oldp - newp) * 100 > oldp * bp_lim_int('rep_discount_pct')
       and not exists (select 1 from approvals where id = appr and status = 'used' and used_ref = rid and coalesce(details->'actions', '[]'::jsonb) @> '["rep_parts"]'::jsonb) then
      perform bp_sw_rep('{}', array['rep_parts'], appr, rid);
    end if;
  end if;
  return res;
end $$;

-- ============================================================================ sync: the three product columns, sync_rules 30
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''description'',''description_en'',''features''' in d) = 0 then
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''description'',''description_en'',''features'']');
    if position('''description'',''description_en'',''features''' in d) = 0 then raise exception 'bp_sync_cols: the products list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 30');
  execute d;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_save(jsonb)', 'bp_products_variants_save(jsonb)', 'bp_products_set_info(jsonb)', 'bp_repairs_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_prodinfo()', 'bp_desc_clean(text)', 'bp_features_clean(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
