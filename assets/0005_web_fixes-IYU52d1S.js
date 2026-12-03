const e=`-- 0005: small fixes found while wiring the web/phone app to the API. Only \`create or replace function\`;
-- no table, data or grant changes (grants on an existing function survive create or replace).
--
-- bp_sales_create
--   1. A call without an "items" array (or with items = null) slipped past the EMPTY_CART check:
--      jsonb_typeof(null) <> 'array' is NULL, so the IF did not fire and an empty W invoice with
--      total 0 was written (and a W number consumed). Now raises EMPTY_CART.
--   2. An empty vat_rate setting ('' saved from the Settings screen) made ''::numeric fail with a raw
--      22P02 error. Now matches the desktop (Number('') || 0): empty -> 0, missing row -> 15.
--   Everything else is unchanged from 0002 (staff: catalogue prices and discount forced, W series).

create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]'; vr text;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if coalesce(a->>'paymentMethod','') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  select value into vr from settings where key = 'vat_rate';
  rate := case when not found then 15
               when coalesce(trim(vr), '') = '' then 0
               when trim(vr) ~ '^[0-9]+(\\.[0-9]+)?$' then trim(vr)::numeric
               else 15 end;
  for it in select * from jsonb_array_elements(a->'items') loop
    qty := round((it->>'qty')::numeric);
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    p := null; cost := 0; nm := it->>'name';
    if nullif(it->>'productId','') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      nm := p.name; cost := p.cost;
    end if;
    price := coalesce(round((it->>'price')::numeric), p.price);
    -- staff cannot change prices of catalogue items
    if r = 'staff' and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm,'') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm);
  end loop;
  disc := greatest(0, least(coalesce(round((a->>'discount')::numeric),0), sub));
  if r = 'staff' then disc := 0; end if;
  tot := sub - disc;
  vat := bp_jsround(tot * rate / (100 + rate));
  update invoice_counters set next_no = next_no + 1 where device_code = 'W' returning next_no - 1 into no;
  insert into sales(id,device_code,invoice_no,customer_name,subtotal,discount,total,vat,vat_rate,cost_total,payment_method,status,note,sold_at,created_by)
  values (sid,'W',no,nullif(a->>'customerName',''),sub,disc,tot,vat,rate,ctot,a->>'paymentMethod','paid',nullif(a->>'note',''),bp_now_local(),auth.uid());
  for it in select * from jsonb_array_elements(lines) loop
    insert into sale_items(id,sale_id,product_id,name,qty,price,cost,line_total)
    values (gen_random_uuid(), sid, nullif(it->>'pid','')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id,product_id,change,reason,ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  return bp_sale_json(sid, r = 'owner');
end $$;
`;export{e as default};
