const e=`-- 3.8 «الجرد» (stock-count previews 1-3, approved 2026-12-14). Mirror of electron/repo.js countSave / lastCounts.
--   * bp_products_count_save({lines: [{productId, change}], approvalId?, label?}): a whole count at once. Each line is a
--     stock move with reason 'count' (the stock_moves trigger moves the stock); a product that matched gets a move of
--     0 so «آخر جرد» knows it was counted. Who saves and the owner's approval of a shortage follow
--     sales_rules.stockcount (save: 'sup' | 'edit', approve: 'none' | 'over5' | 'any'), like the PC.
--   * bp_products_last_counts({}): { productId: last count time }.
-- The settings live in sales_rules.stockcount (the cloud keeps unknown sales_rules keys as they are). No sync change.

create or replace function bp_products_count_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('products', 'edit'); sc jsonb := coalesce(bp_sale_rules()->'stockcount', '{}');
  sup boolean; ln jsonb; pid uuid; q bigint; p products; short bigint := 0; more bigint := 0; matched int := 0; n int := 0;
  diffs jsonb := '[]'; ref uuid := gen_random_uuid(); appr text := coalesce(sc->>'approve', 'over5');
begin
  if jsonb_typeof(a->'lines') <> 'array' or jsonb_array_length(a->'lines') = 0 or jsonb_array_length(a->'lines') > 5000 then perform bp_raise('INVALID_INPUT'); end if;
  sup := r = 'owner' or exists (select 1 from staff_access where id = auth.uid() and preset = 'supervisor' and deleted_at is null);
  if not sup and coalesce(sc->>'save', 'sup') <> 'edit' then perform bp_raise('FORBIDDEN'); end if;
  for ln in select * from jsonb_array_elements(a->'lines') loop
    if bp_uuid_or_null(ln->>'productId') is null or coalesce(ln->>'change', '') !~ '^-?\\d{1,9}$' then perform bp_raise('INVALID_INPUT'); end if;
    q := (ln->>'change')::bigint;
    if q < 0 then short := short - q; else more := more + q; end if;
  end loop;
  if r <> 'owner' and short > 0 and (appr = 'any' or (appr = 'over5' and short > 5)) then
    if bp_uuid_or_null(a->>'approvalId') is null then
      return bp_need_approval('stock_count', short, case when appr = 'any' then 0 else 5 end, jsonb_build_object('label', a->>'label', 'short', short));
    end if;
    perform bp_approval_use(bp_uuid_or_null(a->>'approvalId'), 'stock_count', short, ref);
  end if;
  for ln in select * from jsonb_array_elements(a->'lines') loop
    pid := (ln->>'productId')::uuid; q := (ln->>'change')::bigint;
    select * into p from products where id = pid and deleted_at is null;
    if p.id is null or coalesce(p.track_stock, 0) = 0 then continue; end if;
    insert into stock_moves(id, product_id, change, reason) values (gen_random_uuid(), pid, q, 'count');
    n := n + 1;
    if q = 0 then matched := matched + 1;
    elsif jsonb_array_length(diffs) < 60 then diffs := diffs || jsonb_build_object('name', p.name, 'system', p.stock, 'counted', p.stock + q, 'diff', q); end if;
  end loop;
  perform bp_log('stock.count', 'stock', 'count', ref::text, nullif(left(coalesce(a->>'label', ''), 80), ''),
                 jsonb_build_object('products', n, 'matched', matched, 'short', short, 'more', more, 'counted', diffs));
  return jsonb_build_object('ok', true, 'saved', n, 'diffs', n - matched, 'matched', matched);
end $$;

create or replace function bp_products_last_counts(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('products', 'view');
begin
  return coalesce((select jsonb_object_agg(product_id, t) from (
    select product_id, max(created_at) t from stock_moves where reason = 'count' and deleted_at is null group by product_id) x), '{}');
end $$;

revoke all on function bp_products_count_save(jsonb) from public, anon;
revoke all on function bp_products_last_counts(jsonb) from public, anon;
grant execute on function bp_products_count_save(jsonb) to authenticated;
grant execute on function bp_products_last_counts(jsonb) to authenticated;
`;export{e as default};
