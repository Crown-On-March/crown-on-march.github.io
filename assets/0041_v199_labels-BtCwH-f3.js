const e=`-- 1.9.9: label types. sales_rules.labels gains type (default type), maker_price_only and types {price, barcode_price,
-- full, barcode} each with its own size / w / h / price_size / show (checked with the same rules), and the 50x25 size.
create or replace function bp_labels_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
declare k text; v jsonb;
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'size' and coalesce(t->>'size', '') not in ('50x25','50x38','40x30','58x40','a4-3x7','a4-4x10','custom'))
     or (t ? 'code' and coalesce(t->>'code', '') not in ('code128','ean13','qr'))
     or (t ? 'price_size' and coalesce(t->>'price_size', '') not in ('m','l','xl'))
     or (t ? 'w' and (jsonb_typeof(t->'w') <> 'number' or (t->>'w')::numeric not between 20 and 120))
     or (t ? 'h' and (jsonb_typeof(t->'h') <> 'number' or (t->>'h')::numeric not between 15 and 100))
     or (t ? 'dx' and (jsonb_typeof(t->'dx') <> 'number' or (t->>'dx')::numeric not between -10 and 10))
     or (t ? 'dy' and (jsonb_typeof(t->'dy') <> 'number' or (t->>'dy')::numeric not between -10 and 10))
     or (t ? 'after_purchase' and jsonb_typeof(t->'after_purchase') <> 'boolean')
     or (t ? 'maker_price_only' and jsonb_typeof(t->'maker_price_only') <> 'boolean')
     or (t ? 'type' and coalesce(t->>'type', '') not in ('price','barcode_price','full','barcode'))
     or (t ? 'types' and jsonb_typeof(t->'types') <> 'object')
     or (t ? 'show' and (jsonb_typeof(t->'show') <> 'object' or exists (select 1 from jsonb_each(t->'show') e where jsonb_typeof(e.value) <> 'boolean'))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if t ? 'types' then
    for k, v in select key, value from jsonb_each(t->'types') loop
      if k not in ('price','barcode_price','full','barcode') or jsonb_typeof(v) <> 'object' or v ? 'types' or v ? 'type' then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
      perform bp_labels_check(v);
    end loop;
  end if;
end $$;
revoke all on function bp_labels_check(jsonb) from public, anon, authenticated;
`;export{e as default};
