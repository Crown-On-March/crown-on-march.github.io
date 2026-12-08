const e=`-- 2.9 (Crown On March POS): a product's English name and brand (approved previews product-en-brand 1-5, 2026-12-07).
--   * products.name_en (≤ 200) and products.brand (the brand's name as text, ≤ 60; brands come from «الأقسام والماركات»
--     plus the shop's own list in sales_rules.prodnames.extra, shared/prodnames.mjs).
--   * bp_products_save: name_en / brand (kept when not sent); a «required» field (sales_rules.prodnames.en / brand)
--     must be filled; a staff member changing them needs prod_details like the other details (2.4.2).
--   * bp_products_list: the search also finds the English name and the brand (sales_rules.prodnames.search, default on).
--   * bp_sale_json: a sale's items carry the product's name_en / brand (receipts and the A4 invoice print them).
--   * bp_products_set_brands: «fill the brand from the categories» (Settings) and its undo, and the Excel import's
--     English name / brand columns (products › edit).
--   * sync: products.name_en / brand (bp_sync_cols), bp_me sync_rules 29.
-- Paste in the Supabase SQL Editor after 0071 (it is safe to run twice).

alter table products add column if not exists name_en text;
alter table products add column if not exists brand text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_name_en_len') then
    alter table products add constraint products_name_en_len check (name_en is null or char_length(name_en) <= 200);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_brand_len') then
    alter table products add constraint products_brand_len check (brand is null or char_length(brand) <= 60);
  end if;
end $$;

-- the shop's choices (sales_rules.prodnames), {} when not set
create or replace function bp_prodnames() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select case when jsonb_typeof(v->'prodnames') = 'object' then v->'prodnames' end
                   from (select case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end v from settings where key = 'sales_rules') s), '{}'::jsonb);
$$;

-- ============================================================================ products:save (+ name_en / brand)
-- keep the 2.4.2 wrapper under bp_products_save_v242 (only on the first run); the new one checks, calls it, then sets the two
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_products_save_v242' and pronamespace = 'public'::regnamespace) then
    alter function public.bp_products_save(jsonb) rename to bp_products_save_v242;
  end if;
  revoke all on function public.bp_products_save_v242(jsonb) from public, anon, authenticated;
end $$;

create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'id'); old products; pn jsonb := bp_prodnames(); res jsonb; nid uuid;
  en text := nullif(left(trim(coalesce(a->>'name_en', '')), 200), ''); br text := nullif(left(trim(coalesce(a->>'brand', '')), 60), '');
begin
  if pid is not null then select * into old from products where id = pid; end if;
  if a ? 'name_en' and pn->>'en' = 'required' and en is null and coalesce(old.is_parent, 0) = 0 then perform bp_raise('NAME_EN_REQUIRED'); end if;
  if a ? 'brand' and pn->>'brand' = 'required' and br is null and coalesce((a->>'no_brand')::boolean, false) = false then perform bp_raise('BRAND_REQUIRED'); end if;
  res := bp_products_save_v242(a);
  if jsonb_typeof(res) <> 'string' then return res; end if; -- a refusal kept as a result ({bp_error: ...})
  -- staff: a changed English name / brand is a «details» change (prod_details). When the save above already used an
  -- approval with prod_details for this product it covers these too; else it is asked here (an error undoes the save).
  if old.id is not null and bp_role() <> 'owner'
     and ((a ? 'name_en' and en is distinct from old.name_en) or (a ? 'brand' and br is distinct from old.brand))
     and not exists (select 1 from approvals where id = bp_uuid_or_null(a->>'approvalId') and status = 'used' and used_ref = pid
                     and coalesce(details->'actions', '[]'::jsonb) @> '["prod_details"]'::jsonb) then
    perform bp_sw_rep(array['prod_details'], '{}', bp_uuid_or_null(a->>'approvalId'), pid);
  end if;
  nid := case when jsonb_typeof(res) = 'string' then bp_uuid_or_null(res #>> '{}') end;
  if nid is not null and (a ? 'name_en' or a ? 'brand') then
    update products set
      name_en = case when a ? 'name_en' then en else name_en end,
      brand = case when a ? 'brand' then br else brand end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
    where id = nid and (case when a ? 'name_en' then en is distinct from name_en else false end or case when a ? 'brand' then br is distinct from brand else false end);
  end if;
  return res;
end $$;

-- ============================================================================ products:setBrands (products › edit)
-- items: [{id, brand?, name_en?}] (a key not sent stays) -> {changed, before: [{id, brand?, name_en?}]} for the undo
create or replace function bp_products_set_brands(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare it jsonb; p products; b text; en text; was jsonb; before_ jsonb := '[]'; n int := 0;
begin
  perform bp_need('products', 'edit');
  for it in select * from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) limit 5000 loop
    if jsonb_typeof(it) <> 'object' then continue; end if;
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null;
    if p.id is null then continue; end if;
    b := case when it ? 'brand' then nullif(left(trim(coalesce(it->>'brand', '')), 60), '') else p.brand end;
    en := case when it ? 'name_en' then nullif(left(trim(coalesce(it->>'name_en', '')), 200), '') else p.name_en end;
    if b is not distinct from p.brand and en is not distinct from p.name_en then continue; end if;
    was := jsonb_build_object('id', p.id);
    if it ? 'brand' then was := was || jsonb_build_object('brand', p.brand); end if;
    if it ? 'name_en' then was := was || jsonb_build_object('name_en', p.name_en); end if;
    before_ := before_ || jsonb_build_array(was);
    update products set brand = b, name_en = en, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
    n := n + 1;
  end loop;
  if n > 0 then
    perform bp_log('product.brands', 'edit', 'product', null, n::text, jsonb_build_object('changed', n, 'undo', coalesce((a->>'undo')::boolean, false)));
  end if;
  return jsonb_build_object('changed', n, 'before', before_);
end $$;

-- ============================================================================ products:list: search the English name + brand
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_products_list(jsonb)'::regprocedure);
  if position('name_en ilike' in d) = 0 then
    n := replace(d, 'p.name ilike ''%'' || s || ''%'' or p.barcode = s',
      'p.name ilike ''%'' || s || ''%'' or p.barcode = s or (coalesce((bp_prodnames()->>''search'')::boolean, true) and (p.name_en ilike ''%'' || s || ''%'' or p.brand ilike ''%'' || s || ''%''))');
    if n = d then raise exception 'bp_products_list: the search step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ sales:get: the items' English name + brand (receipts)
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sale_json(uuid, boolean)'::regprocedure);
  if position('''name_en'', pr.name_en' in d) = 0 then
    n := replace(d, 'jsonb_build_object(''kind'', pr.kind, ', 'jsonb_build_object(''kind'', pr.kind, ''name_en'', pr.name_en, ''brand'', pr.brand, ');
    if n = d then raise exception 'bp_sale_json: the item extras were not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ sync: products.name_en / brand, sync_rules 29
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''name_en'',''brand''' in d) = 0 then
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''name_en'',''brand'']');
    if position('''name_en'',''brand''' in d) = 0 then raise exception 'bp_sync_cols: the products list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 29');
  execute d;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_save(jsonb)', 'bp_products_set_brands(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  revoke all on function bp_prodnames() from public, anon;
  grant execute on function bp_prodnames() to authenticated;
end $$;
`;export{e as default};
