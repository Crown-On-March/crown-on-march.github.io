const n=`-- 3.9 (Crown On March POS): product quality «الجودة» أصلي / تجاري (approved product-quality previews 1-4, 2026-12-14;
-- shown only in the stock (Products) and on the Sale page, never on prints; shared/quality.mjs).
--   * products.quality: a grade key ('genuine' | 'commercial' | the shop's own, ^[a-z0-9_]{1,20}$), null = not set (a sub
--     product then takes its main product's). The grades' names / colours live in sales_rules.quality (Settings).
--   * bp_products_save: takes \`quality\` (kept when not sent); staff changing it need «تفاصيل المنتج» (prod_details) or a PIN.
--   * bp_products_set_quality: the grade of many products at once (Products › «تعيين الجودة», the sub products window,
--     the Excel import) + undo -> {changed, before: [{id, quality}]}.
--   * sync: products.quality (bp_sync_cols), bp_me sync_rules 37.
-- Run after 0104; it is safe to run twice.

alter table products add column if not exists quality text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_quality_ok') then
    alter table products add constraint products_quality_ok check (quality is null or quality ~ '^[a-z0-9_]{1,20}$');
  end if;
end $$;

-- a grade key as sent (null / '' = not set); anything else is refused
create or replace function bp_quality_clean(v jsonb) returns text language plpgsql immutable set search_path = public as $$
begin
  if v is null or jsonb_typeof(v) = 'null' or coalesce(v #>> '{}', '') = '' then return null; end if;
  if jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^[a-z0-9_]{1,20}$' then perform bp_raise('INVALID_INPUT'); end if;
  return v #>> '{}';
end $$;

-- ============================================================================ products:save + quality
do $$ begin
  if to_regprocedure('bp_products_save_v380(jsonb)') is null then
    alter function public.bp_products_save(jsonb) rename to bp_products_save_v380;
  end if;
end $$;
create or replace function bp_products_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'id'); old products; q text; res jsonb; nid uuid;
begin
  if pid is not null then select * into old from products where id = pid; end if;
  if a ? 'quality' then q := bp_quality_clean(a->'quality'); else q := old.quality; end if;
  res := bp_products_save_v380(a - 'quality');
  if jsonb_typeof(res) <> 'string' then return res; end if;
  nid := bp_uuid_or_null(res #>> '{}');
  if nid is null or not (a ? 'quality') then return res; end if;
  -- staff: a changed quality is a «details» change (prod_details), unless the save above used the PIN already
  if old.id is not null and bp_role() <> 'owner' and old.quality is distinct from q
     and not exists (select 1 from approvals where id = bp_uuid_or_null(a->>'approvalId') and status = 'used' and used_ref = pid
                     and coalesce(details->'actions', '[]'::jsonb) @> '["prod_details"]'::jsonb) then
    perform bp_sw_rep(array['prod_details'], '{}', bp_uuid_or_null(a->>'approvalId'), pid);
  end if;
  update products set quality = q, updated_at = greatest(now(), updated_at + interval '1 millisecond')
   where id = nid and quality is distinct from q;
  if old.id is not null and old.quality is distinct from q then
    perform bp_log('product.quality', 'edit', 'product', nid::text, old.name, jsonb_build_object('quality', q, 'was', old.quality));
  end if;
  return res;
end $$;

-- ============================================================================ products:setQuality
-- items: [{id, quality: key | null}]; approvalId; undo -> {changed, before: [{id, quality}]}
create or replace function bp_products_set_quality(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare it jsonb; p products; q text; rows jsonb := '[]'; before_ jsonb := '[]'; n int := 0; undo_ boolean := coalesce((a->>'undo')::boolean, false);
begin
  perform bp_need('products', 'edit');
  for it in select * from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) limit 5000 loop
    if jsonb_typeof(it) <> 'object' then continue; end if;
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null;
    if p.id is null then continue; end if;
    q := bp_quality_clean(it->'quality');
    if p.quality is not distinct from q then continue; end if;
    rows := rows || jsonb_build_array(jsonb_build_object('id', p.id, 'q', q, 'oq', p.quality, 'name', p.name));
  end loop;
  if jsonb_array_length(rows) = 0 then return jsonb_build_object('changed', 0, 'before', '[]'::jsonb); end if;
  perform bp_sw_rep(array['prod_details'], '{}', bp_uuid_or_null(a->>'approvalId'), (rows->0->>'id')::uuid);
  for it in select * from jsonb_array_elements(rows) loop
    before_ := before_ || jsonb_build_array(jsonb_build_object('id', it->>'id', 'quality', it->'oq'));
    update products set quality = nullif(it->>'q', ''), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = (it->>'id')::uuid;
    n := n + 1;
  end loop;
  if n = 1 then
    perform bp_log('product.quality', 'edit', 'product', rows->0->>'id', rows->0->>'name',
      jsonb_build_object('quality', rows->0->'q', 'was', rows->0->'oq', 'undo', undo_));
  else
    perform bp_log('product.quality', 'edit', 'product', null, n::text, jsonb_build_object('changed', n, 'quality', rows->0->'q', 'undo', undo_));
  end if;
  return jsonb_build_object('changed', n, 'before', before_);
end $$;

-- ============================================================================ sync: products.quality, sync_rules 37
do $$ declare d text; n int;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''quality''' in d) = 0 then
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''quality'']');
    if position('''quality''' in d) = 0 then raise exception 'bp_sync_cols: the products list was not found'; end if;
    execute d;
  end if;
  -- never lower the number another file of this release already raised
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  select coalesce(max((m[1])::int), 0) into n from regexp_matches(d, '''sync_rules'', ([0-9]+)', 'g') m;
  if n < 37 then
    d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 37');
    execute d;
  end if;
end $$;

-- ============================================================================ grants
revoke all on function bp_products_save_v380(jsonb) from public, anon, authenticated;
revoke all on function bp_quality_clean(jsonb) from public, anon;
grant execute on function bp_quality_clean(jsonb) to authenticated;
revoke all on function bp_products_save(jsonb) from public, anon;
grant execute on function bp_products_save(jsonb) to authenticated;
revoke all on function bp_products_set_quality(jsonb) from public, anon;
grant execute on function bp_products_set_quality(jsonb) to authenticated;
`;export{n as default};
