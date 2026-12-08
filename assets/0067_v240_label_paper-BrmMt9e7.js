const e=`-- 2.4 (approved previews label-38x25): the 38x25 mm label size, and sales_rules.labels.paper (one paper for every
-- label: size, orientation, rotation, margins, who sets the page size) + labels.layouts (the label designer's layouts,
-- positions in fractions of the printable box). Mirror of shared/labels.mjs checkLabels + shared/label-layout.mjs.
create or replace function bp_labels_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
declare k text; v jsonb; e text; ev jsonb; n text;
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'size' and coalesce(t->>'size', '') not in ('38x25','50x25','50x38','40x30','58x40','a4-3x7','a4-4x10','custom'))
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
     or (t ? 'show' and (jsonb_typeof(t->'show') <> 'object' or exists (select 1 from jsonb_each(t->'show') x where jsonb_typeof(x.value) <> 'boolean'))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if t ? 'types' then
    for k, v in select key, value from jsonb_each(t->'types') loop
      if k not in ('price','barcode_price','full','barcode') or jsonb_typeof(v) <> 'object' or v ? 'types' or v ? 'type' or v ? 'paper' or v ? 'layouts' then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
      perform bp_labels_check(v);
    end loop;
  end if;
  if t ? 'paper' then
    v := t->'paper';
    if jsonb_typeof(v) <> 'object'
       or (v ? 'all' and jsonb_typeof(v->'all') <> 'boolean')
       or (v ? 'size' and coalesce(v->>'size', '') not in ('38x25','40x30','50x25','50x30','50x38','58x40','60x40','custom'))
       or (v ? 'rotate' and (jsonb_typeof(v->'rotate') <> 'number' or (v->>'rotate')::numeric not in (0, 90, 180, 270)))
       or (v ? 'send' and coalesce(v->>'send', '') not in ('app','printer'))
       or (v ? 'w' and (jsonb_typeof(v->'w') <> 'number' or (v->>'w')::numeric not between 15 and 120))
       or (v ? 'h' and (jsonb_typeof(v->'h') <> 'number' or (v->>'h')::numeric not between 10 and 120))
       or exists (select 1 from unnest(array['mt','mr','mb','ml']) m where v ? m and (jsonb_typeof(v->m) <> 'number' or (v->>m)::numeric not between 0 and 10)) then
      perform bp_raise('TEMPLATE_INVALID');
    end if;
  end if;
  if t ? 'layouts' then
    if jsonb_typeof(t->'layouts') <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    for k, v in select key, value from jsonb_each(t->'layouts') loop
      if k not in ('price','barcode_price','full','barcode','repair') or jsonb_typeof(v) <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
      for e, ev in select key, value from jsonb_each(v) loop
        if e not in ('shop','name','category','loc','price','vat_note','barcode','digits','date','dep','who','dev','extra','no') or jsonb_typeof(ev) <> 'object'
           or (ev ? 'b' and jsonb_typeof(ev->'b') <> 'boolean')
           or (ev ? 'al' and coalesce(ev->>'al', '') not in ('r','c','l'))
           or (ev ? 'lines' and (jsonb_typeof(ev->'lines') <> 'number' or (ev->>'lines')::numeric not in (1, 2))) then
          perform bp_raise('TEMPLATE_INVALID');
        end if;
        foreach n in array array['x','y','w','h','fs'] loop
          if ev ? n and (jsonb_typeof(ev->n) <> 'number' or (ev->>n)::numeric not between -0.5 and 1.5) then perform bp_raise('TEMPLATE_INVALID'); end if;
        end loop;
      end loop;
    end loop;
  end if;
end $$;
revoke all on function bp_labels_check(jsonb) from public, anon, authenticated;
`;export{e as default};
