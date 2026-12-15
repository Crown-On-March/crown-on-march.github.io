const e=`-- 3.3 «📍 موقع المنتج» label type (approved preview aisle-row-label 5, A3-5, 2026-12-10): a 5th label type 'location'
-- (a black frame with the aisle / row in a tab on top, the name, the barcode and the price) and its new element
-- 'frame'. The shelf labels B1 / B2 / B3 live in sales_rules.labels.shelf, a part of labels this check does not read,
-- so they need nothing here.
-- Every function that lists the label types learns 'location' (labels check, products save, variants save), the
-- designer layouts learn 'location' + 'location_offer', the layout elements learn 'frame', and products.label_type may be
-- 'location'. Patched in place (the functions keep every later change), run once.

alter table products drop constraint if exists products_label_type_ok;
alter table products add constraint products_label_type_ok check (label_type is null or label_type in ('price','barcode_price','full','barcode','location'));

do $$
declare f record; d text; n text;
begin
  for f in
    select p.oid, p.proname from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where s.nspname = 'public' and p.prokind = 'f'
       and p.prosrc like '%''barcode_price'',''full'',''barcode''%'
  loop
    d := pg_get_functiondef(f.oid);
    if position('''barcode'',''location''' in d) > 0 then continue; end if; -- already done
    n := replace(d, '''price'',''barcode_price'',''full'',''barcode'')', '''price'',''barcode_price'',''full'',''barcode'',''location'')');
    n := replace(n, '''full_offer'',''barcode_offer'')', '''full_offer'',''barcode_offer'',''location'',''location_offer'')');
    n := replace(n, '''barcode'',''digits'',''old_price''', '''barcode'',''digits'',''frame'',''old_price''');
    if n <> d then execute n; end if;
  end loop;
  -- the labels check must know the new type, layouts and element
  d := pg_get_functiondef('bp_labels_check(jsonb)'::regprocedure);
  if position('''location_offer''' in d) = 0 or position('''frame''' in d) = 0 or position('''barcode'',''location'')' in d) = 0 then
    raise exception 'bp_labels_check: the label type lists were not found';
  end if;
end $$;
`;export{e as default};
