const e=`-- 0032: Board Phone POS 1.9.8 (b7) — price / barcode labels. The label settings are part of sales_rules (checked by
-- bp_labels_check, 0031). A product without a barcode gets a store-internal EAN-13 when its label is printed:
-- 20 + 9 (the web series) + a running number + the check digit (the PC uses its own series digit, electron/labels.js).
create or replace function bp_ean_check(d12 text) returns int language sql immutable set search_path = public as $$
  select (10 - (sum(substr(d12, i, 1)::int * case when i % 2 = 0 then 3 else 1 end) % 10)::int) % 10 from generate_series(1, 12) i
$$;

-- {ids: [product id]} -> [{id, barcode}]
create or replace function bp_products_assign_barcodes(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ids uuid[]; n bigint; p products; bc text; out_ jsonb := '[]';
begin
  perform bp_need('products', 'edit');
  select array_agg(distinct bp_uuid_or_null(x)) into ids from jsonb_array_elements_text(case when jsonb_typeof(a->'ids') = 'array' then a->'ids' else '[]' end) x;
  if ids is null or array_position(ids, null) is not null or cardinality(ids) > 500 then perform bp_raise('INVALID_INPUT'); end if;
  perform pg_advisory_xact_lock(hashtext('bp_internal_barcode'));
  select coalesce(max(substr(barcode, 4, 9)::bigint), 0) + 1 into n from products where barcode ~ '^209[0-9]{10}$';
  for p in select * from products where id = any (ids) and deleted_at is null order by name for update loop
    if nullif(trim(coalesce(p.barcode, '')), '') is not null then
      out_ := out_ || jsonb_build_object('id', p.id, 'barcode', p.barcode);
      continue;
    end if;
    bc := '209' || lpad(n::text, 9, '0');
    bc := bc || bp_ean_check(bc);
    n := n + 1;
    update products set barcode = bc, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
    perform bp_log('product.update', 'edit', 'product', p.id::text, p.name, jsonb_build_object('before', jsonb_build_object('barcode', null), 'after', jsonb_build_object('barcode', bc), 'reason', 'labels'));
    out_ := out_ || jsonb_build_object('id', p.id, 'barcode', bc);
  end loop;
  return out_;
end $$;

do $$ declare f text; begin
  execute 'revoke all on function bp_ean_check(text) from public, anon, authenticated';
  foreach f in array array['bp_products_assign_barcodes(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
