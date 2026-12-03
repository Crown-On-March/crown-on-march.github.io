const e=`-- 1.9.8 (f2): purchase orders to suppliers (shared/orders.mjs; the PC's electron/orders.js applies the same rules).
-- Settings in sales_rules.orders. Receiving = a normal purchase invoice (bp_purchases_create) + bp_orders_receive,
-- recorded once per invoice. Schedules make draft orders when their time comes (bp_orders_run_due, called by the app).

create or replace function bp_orders_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'who' and coalesce(t->>'who', '') not in ('owner_purchases','owner'))
     or (t ? 'send_via' and coalesce(t->>'send_via', '') not in ('whatsapp','email'))
     or exists (select 1 from unnest(array['on','show_prices','partial']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')
     or exists (select 1 from (values ('cover_days', 1, 120), ('alert_days', 0, 60), ('lookback', 7, 180), ('expected_days', 0, 60)) v(k, lo, hi)
                where t ? v.k and (jsonb_typeof(t->v.k) <> 'number' or (t->>v.k)::numeric not between v.lo and v.hi or (t->>v.k)::numeric <> round((t->>v.k)::numeric)))
     or (t ? 'remind_min' and (jsonb_typeof(t->'remind_min') <> 'number' or (t->>'remind_min')::numeric not in (0, 15, 60, 180, 1440))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
end $$;

create or replace function bp_sales_rules_check(j jsonb) returns void language plpgsql immutable set search_path = public as $$
declare t jsonb := j->'tamara';
begin
  if exists (select 1 from unnest(array['cust_name_req','cust_phone_req','walkin_btn','save_contact','review_default','sup_name_req','sup_phone_req','save_supplier']) x where j ? x and jsonb_typeof(j->x) <> 'boolean')
     or (j ? 'req_min' and (jsonb_typeof(j->'req_min') <> 'number' or (j->>'req_min')::numeric not between 0 and 100000000))
     or (j ? 'review_ask' and coalesce(j->>'review_ask', '') not in ('required','optional','always','never'))
     or (j ? 'dupe_level' and coalesce(j->>'dupe_level', '') not in ('strict','medium','loose'))
     or (j ? 'tamara' and jsonb_typeof(t) <> 'object') then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  if jsonb_typeof(t) = 'object' and (
       (t ? 'pct' and (jsonb_typeof(t->'pct') <> 'number' or (t->>'pct')::numeric not between 0 and 30))
       or (t ? 'fixed' and (jsonb_typeof(t->'fixed') <> 'number' or (t->>'fixed')::numeric not between 0 and 100000 or (t->>'fixed')::numeric <> round((t->>'fixed')::numeric)))
       or (t ? 'vat' and (jsonb_typeof(t->'vat') <> 'number' or (t->>'vat')::numeric not between 0 and 30))
       or (t ? 'payer' and coalesce(t->>'payer', '') not in ('customer','shop'))
       or (t ? 'months' and (jsonb_typeof(t->'months') <> 'array' or jsonb_array_length(t->'months') not between 1 and 12
                             or exists (select 1 from jsonb_array_elements(t->'months') m where jsonb_typeof(m) <> 'number' or m::text::numeric not between 1 and 24 or m::text::numeric <> round(m::text::numeric))))
       or exists (select 1 from unnest(array['on','staff']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
  perform bp_trial_check(j->'trial'); -- b2
  perform bp_labels_check(j->'labels'); -- b7
  perform bp_data_io_check(j->'data_io'); -- b9
  perform bp_scan_check(j->'scan'); -- b10
  perform bp_orders_check(j->'orders'); -- f2
end $$;

create table if not exists purchase_orders (
  id uuid primary key default gen_random_uuid(),
  device_code text not null default 'W', order_no int not null,
  supplier text not null check (length(supplier) between 1 and 80), supplier_phone text, supplier_email text,
  status text not null default 'draft' check (status in ('draft','sent','on_way','partial','done','cancelled')),
  expected_at text, note text, sent_via text, sent_at text, schedule_id uuid, run_key text unique, total bigint not null default 0,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id(),
  unique (device_code, order_no));
create table if not exists purchase_order_items (
  id uuid primary key default gen_random_uuid(), order_id uuid not null references purchase_orders(id),
  product_id uuid, name text not null, qty int not null check (qty > 0), received int not null default 0 check (received >= 0), unit_cost bigint not null default 0,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz, sync_xid xid8 not null default pg_current_xact_id());
create index if not exists purchase_order_items_order on purchase_order_items(order_id);
create table if not exists order_receipts (
  order_id uuid not null references purchase_orders(id), purchase_id uuid not null, lines jsonb not null,
  created_at timestamptz not null default now(), primary key (order_id, purchase_id));
create table if not exists order_schedules (
  id uuid primary key default gen_random_uuid(), supplier text not null, supplier_phone text, supplier_email text,
  repeat text not null check (repeat in ('daily','weekly','biweekly','monthly')), weekday int, monthday int, time text not null default '10:00',
  start text not null, content text not null check (content in ('fixed','suggested')), items jsonb not null default '[]',
  send_via text not null default 'whatsapp', active boolean not null default true, next_at text,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
do $$ declare t text; begin
  foreach t in array array['purchase_orders','purchase_order_items','order_receipts','order_schedules'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

create or replace function bp_orders_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'on', coalesce((bp_sale_rules()->'orders'->>'on')::boolean, true),
    'who', coalesce(bp_sale_rules()->'orders'->>'who', 'owner_purchases'),
    'cover_days', coalesce((bp_sale_rules()->'orders'->>'cover_days')::int, 14),
    'alert_days', coalesce((bp_sale_rules()->'orders'->>'alert_days')::int, 3),
    'lookback', coalesce((bp_sale_rules()->'orders'->>'lookback')::int, 30),
    'expected_days', coalesce((bp_sale_rules()->'orders'->>'expected_days')::int, 2),
    'remind_min', coalesce((bp_sale_rules()->'orders'->>'remind_min')::int, 60),
    'partial', coalesce((bp_sale_rules()->'orders'->>'partial')::boolean, true))
$$;

-- kind 'view' | 'change' (shared/orders.mjs ordersAllowed)
create or replace function bp_orders_gate(kind text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); c jsonb := bp_orders_cfg();
begin
  if not (c->>'on')::boolean then perform bp_raise('ORDERS_OFF'); end if;
  if r = 'owner' then return c; end if;
  if kind = 'view' then
    if not (bp_can('purchases', 'view') or bp_can('purchases', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  elsif c->>'who' <> 'owner_purchases' or not bp_can('purchases', 'add') then perform bp_raise('FORBIDDEN');
  end if;
  return c;
end $$;

create or replace function bp_order_label(dev text, no int) returns text language sql immutable set search_path = public as
$$ select 'PO-' || case when dev = 'W' then '' else dev || '-' end || lpad(no::text, 4, '0') $$;

create or replace function bp_order_json(oid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select to_jsonb(o) - 'sync_xid' || jsonb_build_object('label', bp_order_label(o.device_code, o.order_no),
    'items', coalesce((select jsonb_agg(to_jsonb(i) - 'sync_xid' order by i.created_at, i.id) from purchase_order_items i where i.order_id = o.id and i.deleted_at is null), '[]'))
  from purchase_orders o where o.id = oid
$$;

create or replace function bp_orders_list(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare st text := coalesce(nullif(a->>'status', ''), 'open');
begin
  perform bp_orders_gate('view');
  return coalesce((select jsonb_agg(bp_order_json(o.id) order by o.created_at desc) from (
    select * from purchase_orders where deleted_at is null
      and (st = 'all' or (st = 'open' and status in ('draft','sent','on_way','partial')) or status = st)
    order by created_at desc limit 500) o), '[]');
end $$;

create or replace function bp_orders_get(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare oid text := case when jsonb_typeof(a) = 'string' then a #>> '{}' else a->>'id' end; r jsonb;
begin
  perform bp_orders_gate('view');
  if oid !~* '^[0-9a-f-]{36}$' then perform bp_raise('NOT_FOUND'); end if;
  select bp_order_json(id) into r from purchase_orders where id = oid::uuid and deleted_at is null;
  if r is null then perform bp_raise('NOT_FOUND'); end if;
  return r;
end $$;

-- items checked like electron/orders.js cleanItems -> [{product_id, name, qty, unit_cost}]
create or replace function bp_order_items_clean(items jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare it jsonb; p products; q numeric; c numeric; out jsonb := '[]'; nm text;
begin
  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items) = 0 then perform bp_raise('EMPTY_ORDER'); end if;
  if jsonb_array_length(items) > 200 then perform bp_raise('INVALID_INPUT'); end if;
  for it in select value from jsonb_array_elements(items) with ordinality order by ordinality loop
    q := case when jsonb_typeof(it->'qty') = 'number' then (it->>'qty')::numeric end;
    if q is null or q <> round(q) or q < 1 or q > 100000 then perform bp_raise('INVALID_QTY'); end if;
    p := null;
    if nullif(it->>'product_id', '') is not null then
      if it->>'product_id' !~* '^[0-9a-f-]{36}$' then perform bp_raise('NOT_FOUND'); end if;
      select * into p from products where id = (it->>'product_id')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
    end if;
    nm := coalesce(p.name, left(trim(coalesce(it->>'name', '')), 120));
    if nm = '' then perform bp_raise('NAME_REQUIRED'); end if;
    c := case when it->'unit_cost' is null or jsonb_typeof(it->'unit_cost') = 'null' or it->>'unit_cost' = '' then coalesce(p.cost, 0)
              when jsonb_typeof(it->'unit_cost') = 'number' then (it->>'unit_cost')::numeric end;
    if c is null or c <> round(c) or c < 0 or c > 100000000 then perform bp_raise('INVALID_PRICE'); end if;
    out := out || jsonb_build_object('product_id', p.id, 'name', nm, 'qty', q::int, 'unit_cost', c::bigint);
  end loop;
  return out;
end $$;

-- internal: save as the caller (schedule runs pass sid / rk)
create or replace function bp_order_put(a jsonb, c jsonb, sid uuid, rk text) returns jsonb language plpgsql security definer set search_path = public as $$
declare sup text := left(trim(coalesce(a->>'supplier', '')), 80); items jsonb; oid uuid; old purchase_orders; exp text; tot bigint; it jsonb; n int := 0; no int;
begin
  if sup = '' then perform bp_raise('SUPPLIER_REQUIRED'); end if;
  items := bp_order_items_clean(a->'items');
  exp := case when coalesce(a->>'expected_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'expected_at' else bp_add_days(bp_today(), (c->>'expected_days')::int) end;
  select coalesce(sum((x->>'qty')::bigint * (x->>'unit_cost')::bigint), 0) into tot from jsonb_array_elements(items) x;
  oid := case when coalesce(a->>'id', '') ~* '^[0-9a-f-]{36}$' then (a->>'id')::uuid else gen_random_uuid() end;
  select * into old from purchase_orders where id = oid;
  if old.id is not null then
    if old.deleted_at is not null or old.status not in ('draft','sent') then perform bp_raise('ORDER_LOCKED'); end if;
    update purchase_orders set supplier = sup, supplier_phone = nullif(trim(a->>'supplier_phone'), ''), supplier_email = nullif(trim(a->>'supplier_email'), ''),
      expected_at = exp, note = nullif(trim(a->>'note'), ''), total = tot, updated_at = now() where id = oid;
    -- marked, not deleted, so the change reaches the shop PCs (sync, 0040)
    update purchase_order_items set deleted_at = now(), updated_at = now() where order_id = oid and deleted_at is null;
  else
    perform pg_advisory_xact_lock(hashtext('bp_purchase_orders_W'));
    select coalesce(max(order_no), 0) + 1 into no from purchase_orders where device_code = 'W';
    insert into purchase_orders(id, device_code, order_no, supplier, supplier_phone, supplier_email, status, expected_at, note, schedule_id, run_key, total, created_by)
    values (oid, 'W', no, sup, nullif(trim(a->>'supplier_phone'), ''), nullif(trim(a->>'supplier_email'), ''), 'draft', exp, nullif(trim(a->>'note'), ''), sid, rk, tot, auth.uid());
  end if;
  for it in select value from jsonb_array_elements(items) with ordinality order by ordinality loop
    insert into purchase_order_items(order_id, product_id, name, qty, unit_cost, created_at, updated_at)
    values (oid, nullif(it->>'product_id', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'unit_cost')::bigint, now() + make_interval(secs => n * 0.001), now());
    n := n + 1;
  end loop;
  perform bp_log(case when old.id is null then 'order.create' else 'order.edit' end, 'purchase', 'order', oid::text,
    (select bp_order_label(device_code, order_no) from purchase_orders where id = oid), jsonb_build_object('supplier', sup, 'items', jsonb_array_length(items), 'total', tot));
  return bp_order_json(oid);
end $$;

create or replace function bp_orders_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return bp_order_put(a, bp_orders_gate('change'), null, null);
end $$;

create or replace function bp_orders_set_status(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare o purchase_orders; t text := coalesce(a->>'status', ''); via text; ok boolean;
begin
  perform bp_orders_gate('change');
  if coalesce(a->>'id', '') !~* '^[0-9a-f-]{36}$' then perform bp_raise('NOT_FOUND'); end if;
  select * into o from purchase_orders where id = (a->>'id')::uuid and deleted_at is null for update;
  if o.id is null then perform bp_raise('NOT_FOUND'); end if;
  ok := case t when 'cancelled' then o.status in ('draft','sent','on_way') when 'on_way' then o.status in ('draft','sent')
               when 'sent' then o.status = 'draft' when 'draft' then o.status = 'sent' else false end;
  if not ok then perform bp_raise('ORDER_LOCKED'); end if;
  via := case when t = 'sent' then case when a->>'via' in ('whatsapp','email') then a->>'via' else 'whatsapp' end else o.sent_via end;
  update purchase_orders set status = t, sent_via = via, sent_at = case when t = 'sent' then bp_now_local() else sent_at end, updated_at = now() where id = o.id;
  if t in ('sent','cancelled') then
    perform bp_log(case when t = 'sent' then 'order.send' else 'order.cancel' end, 'purchase', 'order', o.id::text, bp_order_label(o.device_code, o.order_no), jsonb_build_object('via', via));
  end if;
  return bp_order_json(o.id);
end $$;

-- {id, purchase_id, lines: [{item_id, qty}]}
create or replace function bp_orders_receive(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_orders_gate('change'); o purchase_orders; l jsonb; q numeric; got bigint; want bigint; st text; n int := 0;
begin
  if not bp_can('purchases', 'add') then perform bp_raise('FORBIDDEN'); end if;
  if coalesce(a->>'id', '') !~* '^[0-9a-f-]{36}$' or coalesce(a->>'purchase_id', '') !~* '^[0-9a-f-]{36}$' then perform bp_raise('NOT_FOUND'); end if;
  select * into o from purchase_orders where id = (a->>'id')::uuid and deleted_at is null for update;
  if o.id is null or not exists (select 1 from purchases where id = (a->>'purchase_id')::uuid and status <> 'void') then perform bp_raise('NOT_FOUND'); end if;
  if exists (select 1 from order_receipts where order_id = o.id and purchase_id = (a->>'purchase_id')::uuid) then return bp_order_json(o.id); end if;
  if o.status not in ('draft','sent','on_way','partial') then perform bp_raise('ORDER_LOCKED'); end if;
  if jsonb_typeof(a->'lines') is distinct from 'array' or jsonb_array_length(a->'lines') = 0 then perform bp_raise('INVALID_INPUT'); end if;
  for l in select value from jsonb_array_elements(a->'lines') loop
    q := case when jsonb_typeof(l->'qty') = 'number' then (l->>'qty')::numeric end;
    if q is null or q < 0 or q <> round(q) or coalesce(l->>'item_id', '') !~* '^[0-9a-f-]{36}$'
       or not exists (select 1 from purchase_order_items where id = (l->>'item_id')::uuid and order_id = o.id and deleted_at is null) then perform bp_raise('INVALID_INPUT'); end if;
    update purchase_order_items set received = received + q::int, updated_at = now() where id = (l->>'item_id')::uuid;
    n := n + q::int;
  end loop;
  select sum(least(qty, received)), sum(qty) into got, want from purchase_order_items where order_id = o.id and deleted_at is null;
  if not (c->>'partial')::boolean and got < want then perform bp_raise('PARTIAL_OFF'); end if;
  st := case when got = 0 then o.status when got >= want then 'done' else 'partial' end;
  insert into order_receipts(order_id, purchase_id, lines) values (o.id, (a->>'purchase_id')::uuid, a->'lines');
  update purchase_orders set status = st, updated_at = now() where id = o.id;
  perform bp_log('order.receive', 'purchase', 'order', o.id::text, bp_order_label(o.device_code, o.order_no), jsonb_build_object('status', st, 'pieces', n));
  return bp_order_json(o.id);
end $$;

-- tracked products with their sales in the lookback days and the supplier each was last bought from
create or replace function bp_order_suggest_rows(c jsonb) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'barcode', p.barcode, 'stock', p.stock, 'low_stock', p.low_stock, 'track_stock', p.track_stock,
      'active', p.active, 'cost', case when bp_see_cost() then p.cost end, 'category_id', p.category_id,
      'sold', coalesce((select sum(si.qty) from sale_items si join sales s on s.id = si.sale_id
                        where si.product_id = p.id and s.status = 'paid' and s.deleted_at is null and s.sold_at >= bp_add_days(bp_today(), -(c->>'lookback')::int)), 0),
      'supplier', (select pu.supplier from purchase_items pi join purchases pu on pu.id = pi.purchase_id
                   where pi.product_id = p.id and pu.status <> 'void' and pu.supplier is not null order by pu.purchased_at desc limit 1)) order by p.name), '[]')
  from products p where p.deleted_at is null and p.active = 1 and p.track_stock = 1
$$;
create or replace function bp_orders_suggest(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  return bp_order_suggest_rows(bp_orders_gate('view'));
end $$;

-- shared/orders.mjs nextRun: first run at or after f ('yyyy-mm-dd HH:MM')
create or replace function bp_order_next_run(s jsonb, f text) returns text language plpgsql immutable set search_path = public as $$
declare tm text := case when coalesce(s->>'time', '') ~ '^\\d{2}:\\d{2}$' then s->>'time' else '10:00' end;
  st date := greatest(coalesce(nullif(s->>'start', '')::date, left(f, 10)::date), left(f, 10)::date); d date; at text; i int;
begin
  for i in 0..399 loop
    d := st + i; at := to_char(d, 'YYYY-MM-DD') || ' ' || tm;
    continue when at < f;
    if s->>'repeat' = 'daily' then return at; end if;
    if s->>'repeat' = 'monthly' then
      if extract(day from d) = coalesce((s->>'monthday')::int, 1) then return at; end if;
      continue;
    end if;
    continue when extract(dow from d) <> coalesce((s->>'weekday')::int, 0);
    if s->>'repeat' = 'weekly' then return at; end if;
    if ((d - coalesce(nullif(s->>'start', '')::date, d)) / 7) % 2 = 0 then return at; end if;
  end loop;
  return null;
end $$;

create or replace function bp_orders_schedules(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_orders_gate('view');
  return coalesce((select jsonb_agg(to_jsonb(s) - 'sync_xid' order by s.supplier) from order_schedules s where deleted_at is null), '[]');
end $$;

create or replace function bp_orders_schedule_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare sid uuid; items jsonb := '[]'; st text; rep text := a->>'repeat'; cont text := coalesce(a->>'content', 'fixed'); tm text := coalesce(nullif(a->>'time', ''), '10:00');
  via text := coalesce(nullif(a->>'send_via', ''), 'whatsapp'); wd int; md int; act boolean := coalesce((a->>'active')::boolean, true); s jsonb; sup text := left(trim(coalesce(a->>'supplier', '')), 80);
begin
  perform bp_orders_gate('change');
  if rep is null or rep not in ('daily','weekly','biweekly','monthly') or tm !~ '^([01]\\d|2[0-3]):[0-5]\\d$' or cont not in ('fixed','suggested') or via not in ('whatsapp','email')
     or (a ? 'weekday' and jsonb_typeof(a->'weekday') <> 'null' and (jsonb_typeof(a->'weekday') <> 'number' or (a->>'weekday')::numeric not in (0,1,2,3,4,5,6)))
     or (a ? 'monthday' and jsonb_typeof(a->'monthday') <> 'null' and (jsonb_typeof(a->'monthday') <> 'number' or (a->>'monthday')::numeric not between 1 and 28 or (a->>'monthday')::numeric <> round((a->>'monthday')::numeric))) then
    perform bp_raise('INVALID_INPUT');
  end if;
  if sup = '' then perform bp_raise('SUPPLIER_REQUIRED'); end if;
  if cont = 'fixed' then
    if jsonb_typeof(a->'items') is distinct from 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_ORDER'); end if;
    items := bp_order_items_clean(a->'items');
  end if;
  wd := coalesce((a->>'weekday')::int, 0); md := coalesce((a->>'monthday')::int, 1);
  st := case when coalesce(a->>'start', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'start' else bp_today() end;
  s := jsonb_build_object('repeat', rep, 'weekday', wd, 'monthday', md, 'time', tm, 'start', st);
  sid := case when coalesce(a->>'id', '') ~* '^[0-9a-f-]{36}$' then (a->>'id')::uuid else gen_random_uuid() end;
  insert into order_schedules(id, supplier, supplier_phone, supplier_email, repeat, weekday, monthday, time, start, content, items, send_via, active, next_at, created_by)
  values (sid, sup, nullif(trim(a->>'supplier_phone'), ''), nullif(trim(a->>'supplier_email'), ''), rep, wd, md, tm, st, cont, items, via, act,
          case when act then bp_order_next_run(s, left(bp_now_local(), 16)) end, auth.uid())
  on conflict (id) do update set supplier = excluded.supplier, supplier_phone = excluded.supplier_phone, supplier_email = excluded.supplier_email, repeat = excluded.repeat,
    weekday = excluded.weekday, monthday = excluded.monthday, time = excluded.time, start = excluded.start, content = excluded.content, items = excluded.items,
    send_via = excluded.send_via, active = excluded.active, next_at = excluded.next_at, updated_at = now(), deleted_at = null;
  perform bp_log('order.schedule', 'purchase', 'order_schedule', sid::text, sup, jsonb_build_object('repeat', rep, 'content', cont, 'active', act));
  return (select to_jsonb(x) - 'sync_xid' from order_schedules x where id = sid);
end $$;

create or replace function bp_orders_schedule_delete(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare sid text := case when jsonb_typeof(a) = 'string' then a #>> '{}' else a->>'id' end;
begin
  perform bp_orders_gate('change');
  if sid ~* '^[0-9a-f-]{36}$' then update order_schedules set deleted_at = now(), updated_at = now(), active = false where id = sid::uuid; end if;
  return jsonb_build_object('ok', true);
end $$;

-- {now?: 'yyyy-mm-dd HH:MM'} -> {created: [order], soon: [schedule]}
create or replace function bp_orders_run_due(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_orders_gate('change'); nw text := case when coalesce(a->>'now', '') ~ '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$' then a->>'now' else left(bp_now_local(), 16) end;
  s order_schedules; rk text; items jsonb; created jsonb := '[]'; aft text; un text;
begin
  for s in select * from order_schedules where deleted_at is null and active and next_at is not null and next_at <= nw order by next_at for update loop
    rk := s.id::text || '@' || s.next_at;
    if not exists (select 1 from purchase_orders where run_key = rk) then
      items := s.items;
      if s.content = 'suggested' then
        select coalesce(jsonb_agg(jsonb_build_object('product_id', r->>'id', 'name', r->>'name', 'unit_cost', coalesce((r->>'cost')::bigint, 0),
            'qty', greatest(1, ceil(((r->>'sold')::numeric / (c->>'lookback')::int) * (c->>'cover_days')::int - greatest((r->>'stock')::int, 0))::int,
                            greatest((r->>'low_stock')::int, 0) * 2 - greatest((r->>'stock')::int, 0)))), '[]')
          into items
          from jsonb_array_elements(bp_order_suggest_rows(c)) r
         where trim(coalesce(r->>'supplier', '')) = trim(s.supplier)
           and (greatest((r->>'stock')::int, 0) <= greatest((r->>'low_stock')::int, 0)
                or ((r->>'sold')::numeric > 0 and greatest((r->>'stock')::int, 0) / ((r->>'sold')::numeric / (c->>'lookback')::int) <= (c->>'alert_days')::int));
      end if;
      if jsonb_array_length(items) > 0 then
        created := created || bp_order_put(jsonb_build_object('supplier', s.supplier, 'supplier_phone', s.supplier_phone, 'supplier_email', s.supplier_email, 'items', items), c, s.id, rk);
      end if;
    end if;
    aft := to_char(to_timestamp(s.next_at, 'YYYY-MM-DD HH24:MI') + interval '1 minute', 'YYYY-MM-DD HH24:MI');
    update order_schedules set next_at = bp_order_next_run(jsonb_build_object('repeat', s.repeat, 'weekday', s.weekday, 'monthday', s.monthday, 'time', s.time, 'start', s.start),
                                                          greatest(aft, nw)), updated_at = now() where id = s.id;
  end loop;
  un := to_char(to_timestamp(nw, 'YYYY-MM-DD HH24:MI') + make_interval(mins => (c->>'remind_min')::int), 'YYYY-MM-DD HH24:MI');
  return jsonb_build_object('created', created, 'soon', case when (c->>'remind_min')::int = 0 then '[]'::jsonb else coalesce((select jsonb_agg(to_jsonb(x) - 'sync_xid')
    from order_schedules x where deleted_at is null and active and next_at > nw and next_at <= un), '[]') end);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_orders_check(jsonb)','bp_orders_cfg()','bp_orders_gate(text)','bp_order_label(text,integer)','bp_order_json(uuid)','bp_order_items_clean(jsonb)',
                           'bp_order_put(jsonb,jsonb,uuid,text)','bp_order_suggest_rows(jsonb)','bp_order_next_run(jsonb,text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_orders_list(jsonb)','bp_orders_get(jsonb)','bp_orders_save(jsonb)','bp_orders_set_status(jsonb)','bp_orders_receive(jsonb)','bp_orders_suggest(jsonb)',
                           'bp_orders_schedules(jsonb)','bp_orders_schedule_save(jsonb)','bp_orders_schedule_delete(jsonb)','bp_orders_run_due(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
