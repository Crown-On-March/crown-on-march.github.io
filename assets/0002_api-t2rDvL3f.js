const e=`-- API functions for the web/phone app. Names map 1:1 to the desktop IPC channels
-- (e.g. 'products:list' -> bp_products_list). Shapes match electron/repo.js.

-- ---------- settings ----------
create or replace function bp_settings_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb := jsonb_build_object(
  'shop_name_ar','بورد فون للاتصالات','shop_name_en','Board Phone','vat_number','','cr_number','','phone','',
  'address','','receipt_footer','شكراً لزيارتكم','vat_rate','15','receipt_width','80');
begin
  perform bp_require(array['owner','staff','device']);
  select res || coalesce(jsonb_object_agg(key, value), '{}') into res from settings;
  return res || jsonb_build_object('next_invoice_no', (select 'W-' || next_no from invoice_counters where device_code = 'W'),
                                    'role', bp_role(),
                                    'can_expenses', (select can_expenses from profiles where user_id = auth.uid()));
end $$;

create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text;
begin
  perform bp_require(array['owner']);
  for k, v in select * from jsonb_each_text(a) loop
    if k = any(array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width']) then
      insert into settings(key, value, updated_at) values (k, v, now())
      on conflict (key) do update set value = excluded.value, updated_at = now();
    end if;
  end loop;
  return bp_settings_get();
end $$;

-- ---------- categories ----------
create or replace function bp_categories_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff','device']);
  return coalesce((select jsonb_agg(to_jsonb(c) - 'sync_xid' order by c.sort, c.name_ar) from categories c where deleted_at is null), '[]');
end $$;

create or replace function bp_categories_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := nullif(a->>'id','')::uuid;
begin
  perform bp_require(array['owner']);
  if coalesce(a->>'name_ar','') = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if cid is not null then
    update categories set name_ar = a->>'name_ar', name_en = coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      color = coalesce(nullif(a->>'color',''), '#2F55D4'), updated_at = now() where id = cid;
  else
    cid := gen_random_uuid();
    insert into categories(id,name_ar,name_en,color,sort) values (cid, a->>'name_ar', coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      coalesce(nullif(a->>'color',''), '#2F55D4'), (select coalesce(max(sort),0)+1 from categories));
  end if;
  return to_jsonb(cid);
end $$;

-- ---------- products ----------
-- staff never see cost
create or replace function bp_product_json(p products, c categories, show_cost boolean) returns jsonb
language sql stable as $$
  select (to_jsonb(p) - 'sync_xid' - case when show_cost then 'x' else 'cost' end)
    || jsonb_build_object('cat_ar', c.name_ar, 'cat_en', c.name_en, 'cat_color', c.color)
$$;

create or replace function bp_products_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  s text := trim(coalesce(a->>'search','')); cat text := coalesce(a->>'categoryId','');
  inc boolean := coalesce((a->>'includeInactive')::boolean, false);
begin
  return coalesce((select jsonb_agg(bp_product_json(p, c, r = 'owner') order by p.name)
    from products p left join categories c on c.id = p.category_id
    where p.deleted_at is null and (inc or p.active = 1)
      and (cat = '' or p.category_id::text = cat)
      and (s = '' or p.name ilike '%' || s || '%' or p.barcode = s)), '[]');
end $$;

create or replace function bp_products_by_barcode(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); code text := trim(a #>> '{}');
begin
  return (select bp_product_json(p, c, r = 'owner') from products p left join categories c on c.id = p.category_id
          where p.barcode = code and p.deleted_at is null and p.active = 1 limit 1);
end $$;

create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := nullif(a->>'id','')::uuid; bc text := nullif(trim(coalesce(a->>'barcode','')),'');
  v_price bigint := round((a->>'price')::numeric); stk int := coalesce(round((a->>'stock')::numeric),0)::int;
begin
  perform bp_require(array['owner']);
  if trim(coalesce(a->>'name','')) = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if v_price is null or v_price < 0 then perform bp_raise('INVALID_PRICE'); end if;
  if bc is not null and exists (select 1 from products where barcode = bc and deleted_at is null and id is distinct from pid) then
    perform bp_raise('BARCODE_EXISTS'); end if;
  if pid is not null then
    update products set name = trim(a->>'name'), category_id = nullif(a->>'category_id','')::uuid, barcode = bc, price = v_price,
      cost = coalesce(round((a->>'cost')::numeric),0), track_stock = case when (a->>'track_stock')::boolean then 1 else 0 end,
      low_stock = coalesce(round((a->>'low_stock')::numeric),3), active = case when (a->>'active') = 'false' then 0 else 1 end,
      updated_at = now() where id = pid;
  else
    pid := gen_random_uuid();
    insert into products(id,name,category_id,barcode,price,cost,track_stock,stock,low_stock,active)
    values (pid, trim(a->>'name'), nullif(a->>'category_id','')::uuid, bc, v_price, coalesce(round((a->>'cost')::numeric),0),
      case when (a->>'track_stock')::boolean then 1 else 0 end, 0, coalesce(round((a->>'low_stock')::numeric),3),
      case when (a->>'active') = 'false' then 0 else 1 end);
    if stk <> 0 then insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, stk, 'opening'); end if;
  end if;
  return to_jsonb(pid);
end $$;

create or replace function bp_products_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform bp_require(array['owner']);
  update products set deleted_at = now(), updated_at = now() where id = (a #>> '{}')::uuid;
  return 'true';
end $$;

create or replace function bp_products_adjust_stock(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := (a->>'productId')::uuid; q int := round((a->>'change')::numeric); reason text := coalesce(a->>'reason','adjust');
  p products; ucost bigint := round(nullif(a->>'unitCost','')::numeric); cat uuid; amt bigint;
begin
  perform bp_require(array['owner']);
  if q is null or q = 0 then perform bp_raise('INVALID_QTY'); end if;
  select * into p from products where id = pid;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, q, reason);
  if reason = 'purchase' and ucost is not null then update products set cost = ucost, updated_at = now() where id = pid; end if;
  if coalesce((a->>'recordExpense')::boolean,false) and reason = 'purchase' and q > 0 then
    select id into cat from expense_categories where kind = 'stock' and deleted_at is null limit 1;
    amt := coalesce(ucost, p.cost) * q;
    if cat is not null and amt > 0 then
      insert into expenses(id,category_id,amount,description,payment_method,spent_at,created_by)
      values (gen_random_uuid(), cat, amt, p.name || ' × ' || q, coalesce(a->>'paymentMethod','cash'), bp_now_local(), auth.uid());
    end if;
  end if;
  return 'true';
end $$;

-- ---------- sales ----------
create or replace function bp_sale_json(sid uuid, show_cost boolean) returns jsonb
language sql stable security definer set search_path = public as $$
  select (to_jsonb(s) - 'sync_xid' - 'customer_phone' - case when show_cost then 'x' else 'cost_total' end)
    || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
       'items', coalesce((select jsonb_agg((to_jsonb(i) - 'sync_xid' - case when show_cost then 'x' else 'cost' end) order by i.created_at, i.id)
                          from sale_items i where i.sale_id = s.id and i.deleted_at is null), '[]'))
  from sales s where s.id = sid
$$;

create or replace function bp_sales_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); sid uuid := (a #>> '{}')::uuid;
begin
  if r = 'staff' and not exists (select 1 from sales where id = sid and left(sold_at,10) = bp_today()) then perform bp_raise('FORBIDDEN'); end if;
  return bp_sale_json(sid, r = 'owner');
end $$;

create or replace function bp_sales_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  f text := coalesce(a->>'from',''); t text := coalesce(a->>'to',''); q text := trim(coalesce(a->>'search','')); st text := coalesce(a->>'status','');
begin
  if r = 'staff' then f := bp_today(); t := bp_today(); end if;
  return coalesce((select jsonb_agg(x order by x->>'sold_at' desc) from (
    select (to_jsonb(s) - 'sync_xid' - 'customer_phone' - case when r = 'owner' then 'x' else 'cost_total' end)
      || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
        'summary', (select string_agg(i.name, '، ' order by i.created_at, i.id) from sale_items i where i.sale_id = s.id),
        'item_count', (select sum(i.qty) from sale_items i where i.sale_id = s.id)) as x
    from sales s
    where s.deleted_at is null
      and (f = '' or s.sold_at >= f) and (t = '' or s.sold_at < bp_add_days(t, 1))
      and (st = '' or s.status = st)
      and (q = '' or (s.device_code || '-' || s.invoice_no) ilike '%' || q || '%' or s.invoice_no::text like '%' || q || '%'
           or s.customer_name ilike '%' || q || '%'
           or exists (select 1 from sale_items i where i.sale_id = s.id and i.name ilike '%' || q || '%'))
    order by s.sold_at desc limit 500) z), '[]');
end $$;

-- web/phone sale: W series, totals always computed here
create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]';
begin
  if jsonb_typeof(a->'items') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if coalesce(a->>'paymentMethod','') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  rate := coalesce((select value from settings where key = 'vat_rate'), '15')::numeric;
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

-- deterministic id so a void done on two devices restores stock only once
create or replace function bp_void_move_id(item_id uuid) returns uuid language sql immutable as
$$ select extensions.uuid_generate_v5('6f1d3c4e-6a55-4b8e-9a51-0b0a2d7c9e11'::uuid, item_id::text || ':void') $$;

create or replace function bp_sales_void(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare sid uuid := (a #>> '{}')::uuid; s sales; i sale_items;
begin
  perform bp_require(array['owner']);
  select * into s from sales where id = sid;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if s.status <> 'void' then
    update sales set status = 'void', updated_at = now() where id = sid;
    for i in select * from sale_items where sale_id = sid loop
      if i.product_id is not null and exists (select 1 from products where id = i.product_id and track_stock = 1) then
        insert into stock_moves(id,product_id,change,reason,ref_id) values (bp_void_move_id(i.id), i.product_id, i.qty, 'void', sid)
        on conflict (id) do nothing;
      end if;
    end loop;
  end if;
  return bp_sale_json(sid, true);
end $$;

-- ---------- expenses ----------
create or replace function bp_expense_categories_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff']);
  return coalesce((select jsonb_agg(to_jsonb(c) - 'sync_xid' order by c.kind, c.name_ar) from expense_categories c where deleted_at is null), '[]');
end $$;

create or replace function bp_expense_categories_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := nullif(a->>'id','')::uuid; k text := case when a->>'kind' in ('fixed','variable','stock') then a->>'kind' else 'variable' end;
begin
  perform bp_require(array['owner']);
  if coalesce(a->>'name_ar','') = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if cid is not null then
    update expense_categories set name_ar = a->>'name_ar', name_en = coalesce(nullif(a->>'name_en',''), a->>'name_ar'), kind = k,
      color = coalesce(nullif(a->>'color',''), '#6B7088'), updated_at = now() where id = cid;
  else
    cid := gen_random_uuid();
    insert into expense_categories(id,name_ar,name_en,kind,color) values (cid, a->>'name_ar', coalesce(nullif(a->>'name_en',''), a->>'name_ar'), k,
      coalesce(nullif(a->>'color',''), '#6B7088'));
  end if;
  return to_jsonb(cid);
end $$;

create or replace function bp_expenses_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  f text := coalesce(a->>'from',''); t text := coalesce(a->>'to',''); cat text := coalesce(a->>'categoryId',''); q text := trim(coalesce(a->>'search',''));
begin
  return coalesce((select jsonb_agg(x order by x->>'spent_at' desc) from (
    select (to_jsonb(e) - 'sync_xid') || jsonb_build_object('cat_ar', c.name_ar, 'cat_en', c.name_en, 'cat_kind', c.kind, 'cat_color', c.color) as x
    from expenses e join expense_categories c on c.id = e.category_id
    where e.deleted_at is null
      and (r = 'owner' or e.created_by = auth.uid())
      and (f = '' or e.spent_at >= f) and (t = '' or e.spent_at < bp_add_days(t, 1))
      and (cat = '' or e.category_id::text = cat)
      and (q = '' or e.description ilike '%' || q || '%')
    order by e.spent_at desc limit 1000) z), '[]');
end $$;

create or replace function bp_expenses_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); eid uuid := nullif(a->>'id','')::uuid;
  amt bigint := round((a->>'amount')::numeric); spent text;
begin
  if r = 'staff' and not coalesce((select can_expenses from profiles where user_id = auth.uid()), false) then perform bp_raise('FORBIDDEN'); end if;
  if amt is null or amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  if nullif(a->>'category_id','') is null then perform bp_raise('CATEGORY_REQUIRED'); end if;
  if coalesce(a->>'payment_method','') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  spent := case when coalesce(a->>'date','') <> '' then (a->>'date') || ' ' || substr(bp_now_local(), 12) else bp_now_local() end;
  if eid is not null then
    if r = 'staff' and not exists (select 1 from expenses where id = eid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
    update expenses set category_id = (a->>'category_id')::uuid, amount = amt, description = nullif(a->>'description',''),
      payment_method = a->>'payment_method', attachment = nullif(a->>'attachment',''), spent_at = spent, updated_at = now() where id = eid;
  else
    eid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
    insert into expenses(id,category_id,amount,description,payment_method,attachment,spent_at,created_by)
    values (eid, (a->>'category_id')::uuid, amt, nullif(a->>'description',''), a->>'payment_method', nullif(a->>'attachment',''), spent, auth.uid());
  end if;
  return to_jsonb(eid);
end $$;

create or replace function bp_expenses_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform bp_require(array['owner']);
  update expenses set deleted_at = now(), updated_at = now() where id = (a #>> '{}')::uuid;
  return 'true';
end $$;

-- ---------- reports (mirror of repo.js rangeTotals / dashboard / report) ----------
create or replace function bp_range_totals(f text, t text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare rs record; re record; net_sales bigint; gross bigint;
begin
  select coalesce(sum(total),0) sales, coalesce(sum(vat),0) vat, coalesce(sum(cost_total),0) cogs, coalesce(sum(discount),0) discount, count(*) cnt
    into rs from sales where status = 'paid' and deleted_at is null and sold_at >= f and sold_at < bp_add_days(t, 1);
  select coalesce(sum(case when c.kind <> 'stock' then e.amount end),0) opex,
         coalesce(sum(case when c.kind = 'stock' then e.amount end),0) stock,
         coalesce(sum(case when c.kind = 'fixed' then e.amount end),0) fixed,
         coalesce(sum(case when c.kind = 'variable' then e.amount end),0) variable,
         coalesce(sum(e.amount),0) total
    into re from expenses e join expense_categories c on c.id = e.category_id
    where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1);
  net_sales := rs.sales - rs.vat; gross := net_sales - rs.cogs;
  return jsonb_build_object('sales', rs.sales, 'vat', rs.vat, 'netSales', net_sales, 'cogs', rs.cogs, 'discount', rs.discount, 'count', rs.cnt,
    'gross', gross, 'opex', re.opex, 'fixed', re.fixed, 'variable', re.variable, 'stockPurchases', re.stock, 'expensesTotal', re.total,
    'net', gross - re.opex);
end $$;
revoke all on function bp_range_totals(text, text) from public, anon, authenticated;

create or replace function bp_pct(a bigint, b bigint) returns jsonb language sql immutable as
$$ select case when b = 0 then 'null'::jsonb else to_jsonb(bp_jsround((a - b)::numeric / abs(b) * 100)) end $$;

create or replace function bp_dashboard_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare today text := bp_today(); yest text; ms text; pme text; pms text; dom int; psd text;
  t jsonb; y jsonb; m jsonb; pm jsonb; week jsonb := '[]'; d text; rr jsonb; i int;
begin
  perform bp_require(array['owner']);
  yest := bp_add_days(today, -1); ms := left(today, 8) || '01'; pme := bp_add_days(ms, -1); pms := left(pme, 8) || '01';
  dom := substr(today, 9)::int; psd := bp_add_days(pms, least(dom, substr(pme, 9)::int) - 1);
  t := bp_range_totals(today, today); y := bp_range_totals(yest, yest); m := bp_range_totals(ms, today); pm := bp_range_totals(pms, psd);
  for i in reverse 6..0 loop
    d := bp_add_days(today, -i); rr := bp_range_totals(d, d);
    week := week || jsonb_build_object('date', d, 'sales', rr->'sales', 'expenses', rr->'expensesTotal');
  end loop;
  return jsonb_build_object('today', t, 'yesterday', y, 'month', m,
    'change', jsonb_build_object('sales', bp_pct((t->>'sales')::bigint, (y->>'sales')::bigint),
                                 'expenses', bp_pct((t->>'expensesTotal')::bigint, (y->>'expensesTotal')::bigint),
                                 'net', bp_pct((m->>'net')::bigint, (pm->>'net')::bigint)),
    'week', week,
    'byCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', coalesce(c.name_ar,'أخرى'), 'name_en', coalesce(c.name_en,'Other'), 'color', coalesce(c.color,'#6B7088'),
                                  'total', sum(i.line_total)) x
        from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id left join categories c on c.id = p.category_id
        where s.status = 'paid' and s.sold_at >= ms group by c.id, c.name_ar, c.name_en, c.color) z), '[]'),
    'recentSales', (select coalesce(jsonb_agg(x), '[]') from (select jsonb_array_elements(bp_sales_list('{}')) x limit 6) z),
    'recentExpenses', (select coalesce(jsonb_agg(x), '[]') from (select jsonb_array_elements(bp_expenses_list('{}')) x limit 5) z),
    'lowStock', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'stock', stock, 'low_stock', low_stock) order by stock)
        from (select * from products where deleted_at is null and active = 1 and track_stock = 1 and stock <= low_stock order by stock limit 20) lp), '[]'));
end $$;

create or replace function bp_reports_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := a->>'from'; t text := a->>'to'; days int; series jsonb := '[]'; d text; rr jsonb; st text; nx text; aa text; bb text;
begin
  perform bp_require(array['owner']);
  if f is null or t is null then perform bp_raise('RANGE_REQUIRED'); end if;
  days := (t::date - f::date) + 1;
  if days <= 62 then
    d := f;
    while d <= t loop
      rr := bp_range_totals(d, d);
      series := series || jsonb_build_object('label', d, 'sales', rr->'sales', 'expenses', rr->'expensesTotal', 'net', rr->'net');
      d := bp_add_days(d, 1);
    end loop;
  else
    st := left(f, 8) || '01';
    while st <= t loop
      nx := to_char(st::date + interval '1 month', 'YYYY-MM-DD');
      aa := greatest(st, f); bb := least(bp_add_days(nx, -1), t);
      rr := bp_range_totals(aa, bb);
      series := series || jsonb_build_object('label', left(st, 7), 'sales', rr->'sales', 'expenses', rr->'expensesTotal', 'net', rr->'net');
      st := nx;
    end loop;
  end if;
  return jsonb_build_object('from', f, 'to', t, 'totals', bp_range_totals(f, t), 'series', series,
    'topProducts', coalesce((select jsonb_agg(x order by (x->>'revenue')::bigint desc) from (
        select jsonb_build_object('name', min(i.name), 'qty', sum(i.qty), 'revenue', sum(i.line_total), 'profit', sum(i.line_total - i.cost * i.qty)) x
        from sale_items i join sales s on s.id = i.sale_id
        where s.status = 'paid' and s.sold_at >= f and s.sold_at < bp_add_days(t, 1)
        group by coalesce(i.product_id::text, i.name) order by sum(i.line_total) desc limit 10) z), '[]'),
    'expensesByCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', c.name_ar, 'name_en', c.name_en, 'kind', c.kind, 'color', c.color, 'total', sum(e.amount), 'count', count(*)) x
        from expenses e join expense_categories c on c.id = e.category_id
        where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1) group by c.id) z), '[]'),
    'byPayment', coalesce((select jsonb_agg(jsonb_build_object('payment_method', payment_method, 'total', tot, 'count', cnt)) from (
        select payment_method, sum(total) tot, count(*) cnt from sales
        where status = 'paid' and sold_at >= f and sold_at < bp_add_days(t, 1) group by payment_method) z), '[]'),
    'salesByCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', coalesce(c.name_ar,'أخرى'), 'name_en', coalesce(c.name_en,'Other'), 'color', coalesce(c.color,'#6B7088'),
                                  'total', sum(i.line_total)) x
        from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id left join categories c on c.id = p.category_id
        where s.status = 'paid' and s.sold_at >= f and s.sold_at < bp_add_days(t, 1) group by c.id, c.name_ar, c.name_en, c.color) z), '[]'));
end $$;

-- who am I (web login)
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) from profiles p where user_id = auth.uid() and active
$$;
`;export{e as default};
