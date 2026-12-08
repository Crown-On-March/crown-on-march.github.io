const e=`-- 2.5 customer special orders (طلبات العملاء; shared/custorders.mjs, electron/custorders.js, PC migrateV31). Apply after 0056.
--   * customer_orders: the shop orders a product a customer asked for; supplier cost + the shop's profit = the customer's
--     price (worked out on the screen by shared/custorders.mjs quote; stored as unit_price / total). Money in halalas;
--     markup_value is basis points for 'pct', halalas for 'amt' / 'price'. Synced (last writer wins, like contacts).
--   * The deposit goes into the vault of its method at once (vault_moves kind 'adjust', ref_id = the order, ref_label =
--     its number); a cancel refunds it (a negative move) unless the settings keep it.
--   * bp_sales_create {custOrderId}: the order's line sells at its price without edit_price; the deposit still held is
--     taken off like store credit (credit_applied, credit_ref = the order's id); the order becomes done.
--   * A voided sale gives its order back (trigger on sales); a web purchase invoice moves ordered orders of its
--     products to arrived (trigger on purchase_items of W purchases; the PC does the same for its own invoices).
--   * Settings: sales_rules.custorders (checked by shared/custorders.mjs checkCustOrders on the screens and the PC).
--   * sync: customer_orders joins bp_sync_tables / bp_sync_cols, bp_me sync_rules 24.

create table if not exists customer_orders (
  id uuid primary key default gen_random_uuid(), device_code text, order_no integer not null, contact_id text, customer_name text, customer_phone text,
  product_id uuid, name text not null, qty integer not null default 1, supplier text, supplier_phone text,
  unit_cost bigint, markup_mode text, markup_value bigint, unit_price bigint not null, total bigint not null,
  deposit bigint not null default 0, deposit_method text, deposit_at text, deposit_refund bigint not null default 0,
  status text not null default 'requested' check (status in ('requested','ordered','arrived','notified','done','cancelled')),
  expected_at text, note text, po_id uuid, sale_id uuid, ordered_at text, arrived_at text, notified_at text, done_at text,
  cancelled_at text, cancel_reason text, created_by text, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id(),
  constraint customer_orders_money_ok check (unit_price >= 0 and total >= 0 and deposit >= 0 and deposit_refund >= 0 and deposit_refund <= deposit and qty >= 1),
  constraint customer_orders_mode_ok check (markup_mode is null or markup_mode in ('pct','amt','price')),
  constraint customer_orders_method_ok check (deposit_method is null or deposit_method in ('cash','card','transfer')));
create index if not exists customer_orders_sync_xid on customer_orders(sync_xid);
create index if not exists customer_orders_status on customer_orders(status);
create index if not exists customer_orders_product on customer_orders(product_id);
create index if not exists customer_orders_sale on customer_orders(sale_id);
create or replace trigger customer_orders_xid before update on customer_orders for each row execute function bp_touch_xid();
alter table customer_orders enable row level security;
revoke all on customer_orders from anon, authenticated;

-- ============================================================================ rules
create or replace function bp_custorders_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := bp_sale_rules()->'custorders';
begin
  if jsonb_typeof(o) is distinct from 'object' then o := '{}'; end if;
  return jsonb_build_object(
    'on', coalesce((o->>'on')::boolean, true),
    'who', case when o->>'who' = 'owner' then 'owner' else 'all' end,
    'cost_who', case when o->>'cost_who' = 'all' then 'all' else 'owner' end,
    'prefix', case when coalesce(o->>'prefix', 'x') ~ '^[A-Za-z؀-ۿ-]{0,6}$' then o->>'prefix' else 'SO-' end,
    'deposit', case when o->>'deposit' in ('none','optional','required') then o->>'deposit' else 'optional' end,
    'deposit_pct', case when (o->>'deposit_pct') ~ '^\\d+$' and (o->>'deposit_pct')::int between 1 and 100 then (o->>'deposit_pct')::int else 20 end,
    'refund', case when o->>'refund' in ('refund','keep','ask') then o->>'refund' else 'refund' end,
    'expected_days', case when (o->>'expected_days') ~ '^\\d+$' and (o->>'expected_days')::int between 0 and 90 then (o->>'expected_days')::int else 3 end);
end $$;

-- view: anyone who may sell; change: per the 'who' setting
create or replace function bp_custorders_gate(kind text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); c jsonb := bp_custorders_cfg();
begin
  if not (c->>'on')::boolean then perform bp_raise('CUSTORDERS_OFF'); end if;
  if r = 'owner' then return c; end if;
  if not bp_can('pos', 'add') then perform bp_raise('FORBIDDEN'); end if;
  if kind = 'change' and c->>'who' = 'owner' then perform bp_raise('FORBIDDEN'); end if;
  return c;
end $$;

create or replace function bp_custorder_label(dev text, no int) returns text language sql stable set search_path = public as $$
  select coalesce(bp_custorders_cfg()->>'prefix', 'SO-') || case when dev is null or dev = 'A' then '' else dev end || lpad(coalesce(no, 0)::text, 4, '0')
$$;

create or replace function bp_custorder_see(c jsonb) returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or c->>'cost_who' = 'all' or bp_see_cost()
$$;

create or replace function bp_custorder_json(o customer_orders, see boolean) returns jsonb language sql stable set search_path = public as $$
  select (to_jsonb(o) - 'sync_xid' - case when see then 'x' else 'unit_cost' end - case when see then 'x' else 'markup_value' end
                                   - case when see then 'x' else 'markup_mode' end)
         || jsonb_build_object('label', bp_custorder_label(o.device_code, o.order_no),
                               'held', case when o.status = 'done' then 0 else greatest(0, o.deposit - o.deposit_refund) end)
         || case when see then '{}'::jsonb else jsonb_build_object('unit_cost', null, 'markup_value', null, 'markup_mode', null) end
$$;

-- the deposit into (amount > 0) or out of the vault of its method; none for a method without a vault
create or replace function bp_custorder_money(o customer_orders, amt bigint, m text, rsn text) returns void
language plpgsql security definer set search_path = public as $$
declare vid uuid := bp_vault_default(bp_vault_cfg(), coalesce(m, 'cash'));
begin
  if amt = 0 or vid is null then return; end if;
  perform bp_vault_move(null, vid, amt, 'adjust', o.id, bp_custorder_label(o.device_code, o.order_no), rsn, null);
end $$;

-- ============================================================================ custorders:list / get
create or replace function bp_custorders_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_custorders_gate('view'); see boolean := bp_custorder_see(c); st text := coalesce(a->>'status', 'all');
begin
  return jsonb_build_object('see_cost', see, 'orders', coalesce((
    select jsonb_agg(bp_custorder_json(o, see) order by o.created_at desc) from (
      select * from customer_orders o where o.deleted_at is null
        and (st = 'all' or (st = 'open' and o.status in ('requested','ordered','arrived','notified'))
             or (st = 'ready' and o.status in ('arrived','notified')) or o.status = st)
      order by o.created_at desc limit 1000) o), '[]'));
end $$;

create or replace function bp_custorders_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_custorders_gate('view'); o customer_orders;
begin
  select * into o from customer_orders where id = bp_id_arg(a) and deleted_at is null;
  if o.id is null then perform bp_raise('NOT_FOUND'); end if;
  return bp_custorder_json(o, bp_custorder_see(c));
end $$;

-- ============================================================================ custorders:save
-- {id?, contact_id, customer_name, customer_phone, product_id, name, qty, supplier, supplier_phone, unit_cost, markup_mode,
--  markup_value, unit_price, expected_at, note, deposit, deposit_method, status?: 'requested' | 'ordered', po_id}
create or replace function bp_custorders_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_custorders_gate('change'); see boolean := bp_custorder_see(c);
  nm text := left(trim(coalesce(a->>'name', '')), 200); cname text := nullif(left(trim(coalesce(a->>'customer_name', '')), 120), '');
  cphone text := bp_phone_clean(a->>'customer_phone'); n_qty int; price bigint; tot bigint; p products; cost bigint; mm text; mv bigint;
  exp text; dep bigint; meth text; old customer_orders; o customer_orders; oid uuid; no int; addd bigint := 0; st text; need bigint;
begin
  if nm = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if cname is null and cphone is null then perform bp_raise('CUSTOMER_REQUIRED'); end if;
  n_qty := coalesce(round(bp_num_or(a->>'qty', 'INVALID_QTY')), 1);
  if n_qty < 1 or n_qty > 10000 then perform bp_raise('INVALID_QTY'); end if;
  price := round(bp_num_or(a->>'unit_price', 'INVALID_PRICE'));
  if price is null or price < 0 or price > 1000000000 then perform bp_raise('INVALID_PRICE'); end if;
  tot := price * n_qty;
  if nullif(a->>'product_id', '') is not null then
    select * into p from products where id = bp_uuid_or_null(a->>'product_id') and deleted_at is null;
    if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  end if;
  exp := case when coalesce(a->>'expected_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'expected_at' else bp_add_days(bp_today(), (c->>'expected_days')::int) end;
  dep := coalesce(round(bp_num_or(nullif(a->>'deposit', ''), 'INVALID_INPUT')), 0);
  meth := case when a->>'deposit_method' in ('cash','card','transfer') then a->>'deposit_method' else 'cash' end;
  oid := case when coalesce(a->>'id', '') ~* '^[0-9a-f-]{36}$' then (a->>'id')::uuid else gen_random_uuid() end;
  select * into old from customer_orders where id = oid for update;
  -- cost: who may not see it keeps what is there (a new order: the product's cost)
  if see then
    cost := round(bp_num_or(nullif(a->>'unit_cost', ''), 'INVALID_NUMBER'));
    mm := case when a->>'markup_mode' in ('pct','amt','price') then a->>'markup_mode' end;
    mv := round(bp_num_or(nullif(a->>'markup_value', ''), 'INVALID_NUMBER'));
  else
    cost := coalesce(old.unit_cost, p.cost); mm := old.markup_mode; mv := old.markup_value;
  end if;
  if cost is not null and (cost < 0 or cost > 1000000000) then perform bp_raise('INVALID_NUMBER'); end if;
  if old.id is not null then
    if old.deleted_at is not null or old.status not in ('requested','ordered','arrived','notified') then perform bp_raise('ORDER_LOCKED'); end if;
    if dep < old.deposit and dep <> 0 then perform bp_raise('INVALID_INPUT'); end if;
    addd := greatest(0, dep - old.deposit);
    if old.deposit + addd - old.deposit_refund > tot then perform bp_raise('DEPOSIT_TOO_BIG'); end if;
    update customer_orders set contact_id = nullif(trim(coalesce(a->>'contact_id', '')), ''), customer_name = cname, customer_phone = cphone,
      product_id = p.id, name = nm, qty = n_qty, supplier = nullif(trim(coalesce(a->>'supplier', '')), ''),
      supplier_phone = nullif(trim(coalesce(a->>'supplier_phone', '')), ''), unit_cost = cost, markup_mode = mm, markup_value = mv,
      unit_price = price, total = tot, expected_at = exp, note = nullif(trim(coalesce(a->>'note', '')), ''), deposit = old.deposit + addd,
      deposit_method = coalesce(old.deposit_method, case when addd > 0 then meth end), deposit_at = coalesce(old.deposit_at, case when addd > 0 then bp_now_local() end),
      updated_at = greatest(now(), old.updated_at + interval '1 millisecond')
     where id = oid returning * into o;
    if addd > 0 then perform bp_custorder_money(o, addd, meth, 'عربون طلب عميل'); end if;
    perform bp_log('custorder.edit', 'purchase', 'custorder', oid::text, bp_custorder_label(o.device_code, o.order_no),
                   jsonb_strip_nulls(jsonb_build_object('total', tot, 'deposit_added', nullif(addd, 0))));
    return bp_custorder_json(o, see);
  end if;
  need := case when c->>'deposit' = 'none' then 0 else round(tot * (c->>'deposit_pct')::int / 100.0) end;
  if dep < 0 or dep > tot or (c->>'deposit' = 'none' and dep <> 0) then perform bp_raise('INVALID_INPUT'); end if;
  if c->>'deposit' = 'required' and dep < need then perform bp_raise('DEPOSIT_REQUIRED'); end if;
  st := case when a->>'status' = 'ordered' then 'ordered' else 'requested' end;
  perform pg_advisory_xact_lock(hashtext('bp_customer_orders_W'));
  select coalesce(max(order_no), 0) + 1 into no from customer_orders where device_code = 'W';
  insert into customer_orders(id, device_code, order_no, contact_id, customer_name, customer_phone, product_id, name, qty, supplier, supplier_phone,
    unit_cost, markup_mode, markup_value, unit_price, total, deposit, deposit_method, deposit_at, status, expected_at, note, po_id, ordered_at,
    created_by, created_by_name)
  values (oid, 'W', no, nullif(trim(coalesce(a->>'contact_id', '')), ''), cname, cphone, p.id, nm, n_qty, nullif(trim(coalesce(a->>'supplier', '')), ''),
    nullif(trim(coalesce(a->>'supplier_phone', '')), ''), cost, mm, mv, price, tot, dep, case when dep > 0 then meth end,
    case when dep > 0 then bp_now_local() end, st, exp, nullif(trim(coalesce(a->>'note', '')), ''), bp_uuid_or_null(a->>'po_id'),
    case when st = 'ordered' then bp_now_local() end, auth.uid()::text, bp_actor_name())
  returning * into o;
  if dep > 0 then perform bp_custorder_money(o, dep, meth, 'عربون طلب عميل'); end if;
  if cname is not null or cphone is not null then perform bp_contact_ensure(cname, cphone, 'client'); end if;
  perform bp_log('custorder.create', 'purchase', 'custorder', oid::text, bp_custorder_label('W', no),
                 jsonb_strip_nulls(jsonb_build_object('name', nm, 'qty', n_qty, 'total', tot, 'deposit', nullif(dep, 0), 'method', case when dep > 0 then meth end)));
  return bp_custorder_json(o, see);
end $$;

-- ============================================================================ custorders:status
-- {id, status, po_id?, refund?: boolean, reason?}
create or replace function bp_custorders_status(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_custorders_gate('change'); o customer_orders; tgt text := coalesce(a->>'status', ''); rf bigint := 0; held bigint;
begin
  select * into o from customer_orders where id = bp_id_arg(a) and deleted_at is null for update;
  if o.id is null then perform bp_raise('NOT_FOUND'); end if;
  if tgt = o.status and tgt <> 'notified' then return bp_custorder_json(o, bp_custorder_see(c)); end if;
  if tgt <> o.status and not (
       (o.status = 'requested' and tgt in ('ordered','arrived','cancelled')) or (o.status = 'ordered' and tgt in ('requested','arrived','cancelled'))
    or (o.status = 'arrived' and tgt in ('notified','ordered','cancelled')) or (o.status = 'notified' and tgt in ('arrived','cancelled'))) then
    perform bp_raise('ORDER_LOCKED');
  end if;
  if tgt = 'cancelled' then
    held := greatest(0, o.deposit - o.deposit_refund);
    rf := case when c->>'refund' = 'refund' or (c->>'refund' = 'ask' and coalesce((a->>'refund')::boolean, false)) then held else 0 end;
  end if;
  update customer_orders set status = tgt,
    ordered_at = case when tgt = 'ordered' then coalesce(ordered_at, bp_now_local()) else ordered_at end,
    po_id = case when tgt = 'ordered' then coalesce(bp_uuid_or_null(a->>'po_id'), po_id) else po_id end,
    arrived_at = case when tgt = 'arrived' then coalesce(arrived_at, bp_now_local()) else arrived_at end,
    notified_at = case when tgt = 'notified' then bp_now_local() else notified_at end,
    cancelled_at = case when tgt = 'cancelled' then bp_now_local() else cancelled_at end,
    cancel_reason = case when tgt = 'cancelled' then nullif(trim(coalesce(a->>'reason', '')), '') else cancel_reason end,
    deposit_refund = deposit_refund + rf,
    updated_at = greatest(now(), o.updated_at + interval '1 millisecond')
   where id = o.id returning * into o;
  if rf > 0 then perform bp_custorder_money(o, -rf, o.deposit_method, 'رد عربون طلب عميل'); end if;
  perform bp_log('custorder.' || tgt, 'purchase', 'custorder', o.id::text, bp_custorder_label(o.device_code, o.order_no),
                 case when tgt = 'cancelled' then jsonb_strip_nulls(jsonb_build_object('refund', nullif(rf, 0))) else '{}'::jsonb end);
  return bp_custorder_json(o, bp_custorder_see(c));
end $$;

-- ============================================================================ a voided sale gives its order back
create or replace function bp_custorder_on_void() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'void' and old.status is distinct from 'void' then
    update customer_orders set status = 'arrived', sale_id = null, done_at = null, updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where sale_id = new.id and status = 'done' and deleted_at is null;
  end if;
  return new;
end $$;
create or replace trigger sales_custorder_void after update of status on sales for each row execute function bp_custorder_on_void();

-- ============================================================================ a web purchase invoice: ordered orders arrive
-- (oldest first, up to the quantity bought; the PC does the same for its own invoices and syncs the result)
create or replace function bp_custorder_on_purchase() returns trigger language plpgsql security definer set search_path = public as $$
declare left_ int := new.qty; o customer_orders;
begin
  if new.product_id is null or coalesce(new.qty, 0) <= 0 or new.deleted_at is not null then return new; end if;
  if not exists (select 1 from purchases pu where pu.id = new.purchase_id and pu.device_code = 'W') then return new; end if;
  begin
    if not (bp_custorders_cfg()->>'on')::boolean then return new; end if;
  exception when others then return new;
  end;
  for o in select * from customer_orders where product_id = new.product_id and status in ('ordered','requested') and deleted_at is null
           order by case status when 'ordered' then 0 else 1 end, created_at for update loop
    exit when left_ < o.qty;
    left_ := left_ - o.qty;
    update customer_orders set status = 'arrived', arrived_at = bp_now_local(), updated_at = greatest(now(), o.updated_at + interval '1 millisecond') where id = o.id;
    perform bp_log('custorder.arrived', 'purchase', 'custorder', o.id::text, bp_custorder_label(o.device_code, o.order_no), jsonb_build_object('auto', true));
  end loop;
  return new;
end $$;
create or replace trigger purchase_items_custorder after insert on purchase_items for each row execute function bp_custorder_on_purchase();

-- ============================================================================ sales:create (0056 + customer orders)
create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('pos', 'add');
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]'; n int := 0; ts timestamptz; pm text := coalesce(a->>'paymentMethod', '');
  can_price boolean := r = 'owner' or bp_lim_bool('edit_price'); pct bigint; appr uuid := bp_uuid_or_null(a->>'approvalId');
  card jsonb := null; cs jsonb; cr jsonb := a->'credit'; camt bigint := 0; bal bigint; cn adjustments;
  cash jsonb := a->'cash'; crec bigint; cchg bigint; cpart bigint := 0; due bigint;
  rp repairs; rp_used boolean := false; rp_line boolean;
  -- 1.9.8 (b5, b6, b8)
  sr jsonb := bp_sale_rules(); tm jsonb; months int; fee_price bigint := null; fee_ok bigint; tnote text := null;
  cname text := nullif(trim(coalesce(a->>'customerName', '')), ''); cphone text; rv boolean; needs_c boolean; walk boolean;
  extra numeric;
  -- 2.4 service products (shared/services.mjs)
  scfg jsonb := bp_svc_cfg(); g text; pg text; grps text[] := '{}'; snotes text[] := '{}'; short bigint := 0; chk jsonb;
  sappr uuid := bp_uuid_or_null(a->>'svcApprovalId');
  -- 2.5 customer special orders (shared/custorders.mjs)
  co customer_orders; co_used boolean := false; co_held bigint;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  if nullif(a->>'svcApprovalId', '') is not null and (sappr is null or sappr = appr) then perform bp_raise('APPROVAL_INVALID'); end if;
  rate := bp_vat_rate();
  -- 1.9.7: "deliver + invoice" of a repair ticket
  if nullif(a->>'repairId', '') is not null then
    select * into rp from repairs where id = bp_uuid_or_null(a->>'repairId') and deleted_at is null for update;
    if rp.id is null then perform bp_raise('NOT_FOUND'); end if;
    if rp.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  end if;
  -- 2.5: delivering a customer order: its line sells at the order's price, its deposit is taken off like store credit
  if nullif(a->>'custOrderId', '') is not null then
    select * into co from customer_orders where id = bp_uuid_or_null(a->>'custOrderId') and deleted_at is null for update;
    if co.id is null then perform bp_raise('NOT_FOUND'); end if;
    if co.status not in ('requested','ordered','arrived','notified') then perform bp_raise('ORDER_LOCKED'); end if;
  end if;
  for it in select value from jsonb_array_elements(a->'items') with ordinality order by ordinality loop
    qty := round((it->>'qty')::numeric);
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    p := null; cost := 0; nm := it->>'name';
    -- 1.9.8 (b8): the Tamara fee line is priced by the rules after the loop
    if coalesce((it->>'tamaraFee')::boolean, false) and nullif(it->>'productId', '') is null then
      if fee_price is not null or qty <> 1 then perform bp_raise('TAMARA_FEE_INVALID'); end if;
      fee_price := round((it->>'price')::numeric);
      continue;
    end if;
    -- 2.5: the customer order's line (once, its quantity and price; its product or a free line)
    if co.id is not null and not co_used and coalesce((it->>'custOrder')::boolean, false) and qty = co.qty
       and round((it->>'price')::numeric) = co.unit_price
       and coalesce(nullif(it->>'productId', '')::uuid::text, '') = coalesce(co.product_id::text, '') then
      co_used := true;
      if co.product_id is not null then
        select * into p from products where id = co.product_id and deleted_at is null;
        if p.id is null then perform bp_raise('NOT_FOUND'); end if;
        nm := p.name; cost := p.cost;
      else
        nm := coalesce(nullif(it->>'name', ''), co.name); cost := coalesce(co.unit_cost, 0);
      end if;
      price := co.unit_price;
      sub := sub + price * qty; ctot := ctot + cost * qty;
      lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm, 'grp', null);
      continue;
    end if;
    -- the ticket's labour line sells at the ticket's price without edit_price (once, qty 1)
    rp_line := rp.id is not null and not rp_used and coalesce((it->>'repair')::boolean, false) and nullif(it->>'productId', '') is null
               and qty = 1 and round((it->>'price')::numeric) = rp.price;
    if rp_line then
      rp_used := true;
    elsif nullif(it->>'productId', '') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      nm := p.name; cost := p.cost;
    elsif not can_price then
      -- a custom item has a free price (spec 4.3: needs limits.edit_price)
      perform bp_raise('CUSTOM_ITEM_OWNER_ONLY');
    end if;
    price := coalesce(round((it->>'price')::numeric), p.price);
    -- 2.4: the labour of a service is priced by its method; its parts (svcOf = the labour's group) are stock lines
    if p.id is not null and p.kind = 'service' then
      g := it->>'svcGrp';
      if g is null or g !~ '^[a-z0-9]{1,16}$' or g = any (grps) then perform bp_raise('INVALID_INPUT'); end if;
      chk := bp_svc_price_check(p, price, scfg, r = 'owner', can_price, it->>'svcNote');
      if not (chk->>'ok')::boolean then perform bp_raise(chk->>'code'); end if;
      short := short + coalesce((chk->>'short')::bigint, 0) * qty;
      grps := grps || g;
      if nullif(trim(coalesce(it->>'svcNote', '')), '') is not null then snotes := snotes || (nm || ': ' || left(trim(it->>'svcNote'), 200)); end if;
      sub := sub + price * qty; ctot := ctot + cost * qty;
      lines := lines || jsonb_build_object('pid', p.id, 'track', 0, 'qty', qty, 'price', price, 'cost', cost, 'name', nm,
                                           'grp', g, 'tech', left(nullif(trim(coalesce(it->>'svcTech', '')), ''), 60));
      continue;
    end if;
    pg := null;
    if jsonb_typeof(it->'svcOf') is not null and jsonb_typeof(it->'svcOf') <> 'null' then
      if p.id is null or p.kind = 'service' or coalesce(p.is_parent, 0) = 1 then perform bp_raise('SVC_PART_INVALID'); end if;
      pg := it->>'svcOf';
    end if;
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    if not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm, 'grp', pg);
  end loop;
  if co.id is not null and not co_used then perform bp_raise('CUSTORDER_LINE'); end if;
  if exists (select 1 from jsonb_array_elements(lines) l where l->>'grp' is not null and not ((l->>'grp') = any (grps))) then
    perform bp_raise('SVC_PART_INVALID');
  end if;
  -- 2.4: a labour price under a service's minimum needs a supervisor / owner approval (kind discount, details.svc)
  if short > 0 then
    if sappr is null then
      perform bp_log('limit.exceeded', 'alert', 'approval', null, null,
                     jsonb_build_object('kind', 'discount', 'amount', short, 'limit_value', 0, 'svc', true), 'alert');
      return bp_fail('SVC_APPROVAL_REQUIRED', jsonb_build_object('kind', 'discount', 'amount', short, 'limit_value', 0));
    end if;
    perform bp_approval_use(sappr, 'discount', short, sid);
  end if;
  disc := greatest(0, least(coalesce(round((a->>'discount')::numeric), 0), sub));
  if r <> 'owner' and disc > 0 then
    if not bp_can('pos', 'edit') then
      disc := 0; -- no discount right: ignored, as 1.2 did for staff
    else
      pct := bp_lim_int('max_discount_pct');
      if disc * 100 > sub * pct then
        if appr is null then
          return bp_need_approval('discount', disc, (sub * pct) / 100, jsonb_build_object('subtotal', sub, 'discount', disc));
        end if;
        perform bp_approval_use(appr, 'discount', disc, sid);
      end if;
    end if;
  end if;
  -- 1.9.8 (b8): Tamara = a transfer; the customer's fee (with its VAT, rounded once) is checked against the rules
  if jsonb_typeof(a->'tamara') = 'object' then
    tm := coalesce(sr->'tamara', '{}');
    months := round(bp_num_or(a->'tamara'->>'months', 'TAMARA_INVALID'));
    if coalesce((tm->>'on')::boolean, true) is false
       or not (months = any (coalesce((select array_agg(x::int) from jsonb_array_elements_text(tm->'months') x), array[2,3,4,6,12]))) then
      perform bp_raise('TAMARA_INVALID');
    end if;
    if r <> 'owner' and coalesce((tm->>'staff')::boolean, true) is false then perform bp_raise('FORBIDDEN'); end if;
    if pm <> 'transfer' then perform bp_raise('INVALID_PAYMENT'); end if;
    extra := ((sub - disc) * coalesce((tm->>'pct')::numeric, 6.99) / 100 + coalesce((tm->>'fixed')::numeric, 150))
             * (100 + coalesce((tm->>'vat')::numeric, 15)) / 100;
    fee_ok := bp_jsround(extra);
    if coalesce(tm->>'payer', 'customer') = 'customer' then
      if fee_price is distinct from fee_ok then perform bp_raise('TAMARA_FEE_INVALID'); end if;
    elsif fee_price is not null then perform bp_raise('TAMARA_FEE_INVALID');
    end if;
    tnote := 'تمارا ' || months || ' أشهر · القسط '
             || to_char((sub - disc + coalesce(fee_price, 0))::numeric / 100 / months, 'FM999999990.00');
  elsif fee_price is not null then perform bp_raise('TAMARA_FEE_INVALID');
  end if;
  if fee_price is not null then
    sub := sub + fee_price;
    lines := lines || jsonb_build_object('pid', null, 'track', null, 'qty', 1, 'price', fee_price, 'cost', 0, 'name', 'رسوم خدمة تمارا');
  end if;
  tot := sub - disc;
  -- 1.9.8 (b5): the customer's name and mobile (the owner's walk-in button skips it once, when the shop allows it)
  needs_c := not (coalesce((sr->>'req_min')::bigint, 0) > 0 and tot < (sr->>'req_min')::bigint);
  walk := coalesce((a->>'walkIn')::boolean, false) and coalesce((sr->>'walkin_btn')::boolean, false) and r = 'owner';
  cphone := bp_phone_clean(a->>'customerPhone');
  if needs_c and not walk then
    if coalesce((sr->>'cust_name_req')::boolean, false) and cname is null then perform bp_raise('CUSTOMER_REQUIRED'); end if;
    if coalesce((sr->>'cust_phone_req')::boolean, false) then
      if cphone is null then perform bp_raise('PHONE_REQUIRED'); end if;
      if length(regexp_replace(cphone, '\\D', '', 'g')) < 9 then perform bp_raise('INVALID_PHONE'); end if;
    end if;
  end if;
  -- 1.9.8 (b6): include the "rate your experience" request? (a missing setting keeps 1.9.7: always)
  rv := case coalesce(sr->>'review_ask', 'always')
          when 'always' then true when 'never' then false
          else coalesce((a->>'reviewAsk')::boolean, case when sr->>'review_ask' = 'optional' then coalesce((sr->>'review_default')::boolean, true) end) end;
  if rv is null then perform bp_raise('REVIEW_REQUIRED'); end if;
  if pm = 'card' then
    cs := bp_json_setting('card_settings');
    card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                     and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
  end if;
  if jsonb_typeof(cr) = 'object' and coalesce(bp_num_or(cr->>'amount', 'INVALID_INPUT'), 0) > 0 then
    camt := round(bp_num_or(cr->>'amount', 'INVALID_INPUT'));
    select * into cn from adjustments
     where id = bp_adj_find(cr->>'ref') and doc_type = 'CN' and method in ('store_credit','exchange') and deleted_at is null for update;
    if cn.id is null then perform bp_raise('CREDIT_NOT_FOUND'); end if;
    bal := cn.total - bp_credit_used(cn.id);
    if camt > least(bal, tot) then perform bp_raise('CREDIT_INSUFFICIENT'); end if;
  end if;
  if co.id is not null then
    co_held := greatest(0, co.deposit - co.deposit_refund);
    if co_held > 0 then
      if camt > 0 then perform bp_raise('CREDIT_INSUFFICIENT'); end if; -- one credit per sale
      camt := least(co_held, tot);
    end if;
  end if;
  -- 1.4 cash screen: the cash handed over and the change; with card_part the rest went on a card (split)
  if pm = 'cash' and jsonb_typeof(cash) = 'object' then
    due := tot - camt;
    crec := round(bp_num_or(cash->>'received', 'INVALID_INPUT'));
    cpart := coalesce(round(bp_num_or(cash->>'card_part', 'INVALID_INPUT')), 0);
    if crec is null or crec < 0 or crec > 100000000 or cpart < 0 then perform bp_raise('INVALID_INPUT'); end if;
    if cpart > 0 then
      if crec + cpart <> due then perform bp_raise('INVALID_INPUT'); end if;
      cs := bp_json_setting('card_settings');
      card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                       and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
      cchg := 0;
    else
      if crec < due then perform bp_raise('CASH_SHORT'); end if;
      cchg := crec - due;
    end if;
  end if;
  vat := bp_jsround(tot * rate / (100 + rate));
  update invoice_counters set next_no = next_no + 1 where device_code = 'W' returning next_no - 1 into no;
  insert into sales(id, device_code, invoice_no, customer_name, customer_phone, review_ask, subtotal, discount, total, vat, vat_rate, cost_total, payment_method, status, note, sold_at, created_by,
                    card_provider, card_type, card_last4, card_approval, card_rrn, card_terminal, card_entry, credit_applied, credit_ref,
                    cash_received, cash_change, card_part)
  values (sid, 'W', no, cname, cphone, case when rv then 1 else 0 end, sub, disc, tot, vat, rate, ctot, pm, 'paid',
          left(nullif(concat_ws(' · ', tnote, nullif(trim(coalesce(a->>'note', '')), ''), nullif(array_to_string(snotes, ' · '), '')), ''), 1000), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, coalesce(cn.id, case when camt > 0 and co.id is not null then co.id end),
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at, svc_grp, svc_tech)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts, it->>'grp', it->>'tech');
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc,
                                                      'card_last4', card->>'last4', 'credit', nullif(camt, 0),
                                                      'cash_received', crec, 'change', cchg, 'card_part', nullif(cpart, 0),
                                                      'credit_label', case when cn.id is not null then bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no) end,
                                                      'approval_id', appr, 'svc_approval_id', sappr,
                                                      'repair', case when rp.id is not null then bp_repair_label(rp.device_code, rp.repair_no) end,
                                                      'custorder', co.id, 'deposit', case when co.id is not null then nullif(camt, 0) end)));
  if co.id is not null then
    update customer_orders set status = 'done', sale_id = sid, done_at = bp_now_local(), arrived_at = coalesce(arrived_at, bp_now_local()),
      updated_at = greatest(now(), customer_orders.updated_at + interval '1 millisecond') where id = co.id;
    perform bp_log('custorder.done', 'purchase', 'custorder', co.id::text, bp_custorder_label(co.device_code, co.order_no), '{}'::jsonb);
  end if;
  if rp.id is not null then
    update repairs set status = 'delivered', waiting_for = null, sale_id = sid, delivered_at = bp_now_local(),
      history = (bp_json_arr(history) || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'status', 'delivered', 'by', bp_me_name(), 'sale_id', sid)))::text,
      updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = rp.id;
  end if;
  -- 1.9.8 (b5): a new customer joins the contacts book (a known number gets the client category, nothing doubled)
  if coalesce((sr->>'save_contact')::boolean, false) and (cname is not null or cphone is not null) then
    perform bp_contact_ensure(cname, cphone, 'client');
  end if;
  return bp_sale_json(sid, bp_see_cost());
end $$;

-- ============================================================================ the sale as JSON (0056 + deposit_order)
create or replace function bp_sale_json(sid uuid, show_cost boolean) returns jsonb
language sql stable security definer set search_path = public as $$
  select (to_jsonb(s) - 'sync_xid' - case when show_cost then 'x' else 'cost_total' end
          -- 1.9.8 (b5): the mobile for those who see customers, and for the seller of the invoice (to send it)
          - case when bp_can('customers', 'view') or s.created_by = auth.uid() then 'x' else 'customer_phone' end)
    || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
       'items', coalesce((select jsonb_agg((to_jsonb(i) - 'sync_xid' - case when show_cost then 'x' else 'cost' end)
                            || coalesce((select jsonb_build_object('kind', pr.kind, 'svc_warranty', case when pr.kind = 'service' then (pr.svc::jsonb->>'warranty')::int end)
                                        from products pr where pr.id = i.product_id), '{}') order by i.created_at, i.id)
                          from sale_items i where i.sale_id = s.id and i.deleted_at is null), '[]'),
       'seller_name', (select display_name from profiles where user_id = s.created_by),
       'adjustments', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'label', bp_adj_label(d.doc_type, d.device_code, d.doc_no),
                          'doc_type', d.doc_type, 'purpose', d.purpose, 'total', d.total, 'paid', d.paid, 'method', d.method, 'issued_at', d.issued_at)
                          order by d.issued_at, d.created_at, d.doc_type) from adjustments d where d.sale_id = s.id and d.deleted_at is null), '[]'),
       'edits', coalesce((select jsonb_agg(to_jsonb(e) - 'sync_xid' order by e.version) from sale_edits e where e.sale_id = s.id and e.deleted_at is null), '[]'),
       'edited', exists (select 1 from sale_edits e where e.sale_id = s.id and e.deleted_at is null),
       'current', bp_sale_current(s.id),
       -- 2.5: the deposit of a customer order taken off this sale
       'deposit_order', case when s.credit_applied > 0 then (select bp_custorder_label(o.device_code, o.order_no) from customer_orders o where o.id = s.credit_ref) end)
  from sales s where s.id = sid
$$;

-- ============================================================================ sync: customer_orders, sync_rules 24
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices','vaults','vault_moves','sale_vaults','day_closes','roster','roster_requests',
               'product_photos','contact_cats','contacts','repairs',
               'trial_resets','sales_archive','sales_archive_lines','purchase_orders','purchase_order_items','order_schedules','calendar_events',
               'purchase_drafts','customer_orders'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon','logo','logo_bg']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator',
                                         'label_type','merged_into','parent_id','attrs','is_parent','sort','loc_place','loc_shelf','loc_row','loc_box','kind','svc']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part','customer_phone','review_ask']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at','svc_grp','svc_tech']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at',
                                         'supplier_phone']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'staff_access'       then array['id','display_name','username','email','role','active','preset','perms','pin_hash','pin_set_at','phone','created_at','updated_at','deleted_at',
                                         'owner_rank','totp_on','access_until']
    when 'user_prefs'         then array['id','prefs','created_at','updated_at','deleted_at']
    when 'adjustments'        then array['id','doc_type','device_code','doc_no','sale_id','sale_label','purpose','edit_id','reason_code','reason_text','customer_name',
                                         'total','vat','vat_rate','cost_total','method','paid','card_provider','card_type','card_last4','card_approval','card_rrn',
                                         'card_terminal','card_entry','approval_id','approved_by','approved_by_name','issued_at','created_by','created_by_name',
                                         'created_at','updated_at','deleted_at']
    when 'adjustment_items'   then array['id','adjustment_id','ref_item_id','product_id','name','qty','price','cost','line_total','restock','reason_code','created_at','updated_at','deleted_at']
    when 'sale_edits'         then array['id','sale_id','version','reason_code','reason_text','before','after','cn_id','dn_id','net','device_code','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'attendance'         then array['id','user_id','user_name','kind','local_at','work_date','shift_id','device_code','device_label','source','lat','lng','accuracy_m','distance_m','created_by','created_at','updated_at','deleted_at',
                                         'method','needs_review','reviewed_by','reviewed_at','last_activity_at','edit_reason','device_id','device_type']
    when 'approvals'          then array['id','kind','status','requested_by','requested_by_name','device_code','amount','limit_value','details','decided_by','decided_by_name','decided_at','method','used_ref','expires_at','created_at','updated_at','deleted_at']
    when 'activity_log'       then array['id','at','local_at','actor_id','actor_name','actor_role','device_code','device_label','source','action','category','entity_type','entity_id','entity_label','severity','ref_id','details','created_at',
                                         'device_id','device_type']
    when 'user_photos'        then array['id','photo','updated_by','created_at','updated_at','deleted_at']
    when 'devices'            then array['id','kind','code','name','type_id','blocked','last_seen_at','last_user_id','last_user_name','user_agent','updated_by','created_at','updated_at','deleted_at']
    when 'vaults'             then array['id','name','kind','ref_no','counted','staff_visible','is_default','sort','active','color','created_by','updated_by','created_at','updated_at','deleted_at']
    when 'vault_moves'        then array['id','vault_id','amount','kind','ref_id','ref_label','reason','moved_at','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'sale_vaults'        then array['id','sale_id','vault_id','method','amount','created_at','updated_at','deleted_at']
    when 'day_closes'         then array['id','close_date','status','counts','keep','deposit','report','note','saved_by','saved_by_name','approved_by','approved_by_name','approved_at','created_at','updated_at','deleted_at']
    when 'roster'             then array['id','work_date','shift_id','user_id','user_name','status','pub','note','created_by','updated_by','published_at','created_at','updated_at','deleted_at']
    when 'roster_requests'    then array['id','kind','user_id','user_name','work_date','shift_id','other_user_id','other_user_name','reason','status','decided_by','decided_by_name','decided_at','created_at','updated_at','deleted_at']
    when 'product_photos'     then array['id','photo','on_pos','updated_by','created_at','updated_at','deleted_at']
    when 'contact_cats'       then array['id','sys','name_ar','name_en','color','sort','is_default','created_at','updated_at','deleted_at']
    when 'contacts'           then array['id','name','phone','phone2','company','note','cats','created_by','created_at','updated_at','deleted_at']
    when 'repairs'            then array['id','device_code','repair_no','contact_id','customer_name','customer_phone','device','issue','serial','passcode','accessories','device_condition',
                                         'status','waiting_for','estimate','price','tech_id','tech_name','booked_at','received_at','ready_at','delivered_at','sale_id',
                                         'parts','history','note','track','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'trial_resets'       then array['id','kind','at','picks','counts','by_id','by_name','note','created_at','updated_at','deleted_at']
    when 'sales_archive'      then array['id','kind','doc_no','doc_at','customer','phone','payment','items','invoice','reason','note','vat','total','batch_id','file_name',
                                         'created_by','created_at','updated_at','deleted_at','lines_count','cost_total']
    when 'sales_archive_lines' then array['id','archive_id','kind','doc_at','barcode','name','category','product_id','category_id','qty','price','line_total','cost',
                                         'batch_id','deleted_batch','created_at','updated_at','deleted_at']
    when 'purchase_orders'    then array['id','device_code','order_no','supplier','supplier_phone','supplier_email','status','expected_at','note','sent_via','sent_at',
                                         'schedule_id','run_key','total','created_by','created_at','updated_at','deleted_at']
    when 'purchase_order_items' then array['id','order_id','product_id','name','qty','received','unit_cost','created_at','updated_at','deleted_at']
    when 'order_schedules'    then array['id','supplier','supplier_phone','supplier_email','repeat','weekday','monthday','time','start','content','items','send_via',
                                         'active','next_at','created_by','created_at','updated_at','deleted_at']
    when 'calendar_events'    then array['id','title','kind','date','time','minutes','repeat','until','remind_min','note','user_id','user_name',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'purchase_drafts'    then array['id','device_code','supplier','supplier_phone','supplier_invoice','doc_date','payment_method','note','record_expense',
                                         'items','photos','total','item_count','qty_total','stock_done','stock_at','source','order_id',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'customer_orders'    then array['id','device_code','order_no','contact_id','customer_name','customer_phone','product_id','name','qty','supplier','supplier_phone',
                                         'unit_cost','markup_mode','markup_value','unit_price','total','deposit','deposit_method','deposit_at','deposit_refund','status',
                                         'expected_at','note','po_id','sale_id','ordered_at','arrived_at','notified_at','done_at','cancelled_at','cancel_reason',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
  end $$;

create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 23,
           'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
           'preset', coalesce(sa.preset, case when p.role = 'owner' then 'owner' else 'custom' end),
           'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
           'photo', (select ph.photo from user_photos ph where ph.id = p.user_id and ph.deleted_at is null))
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p left join staff_access sa on sa.id = p.user_id where p.user_id = auth.uid() and p.active
$$;

create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 24,
           'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
           'preset', coalesce(sa.preset, case when p.role = 'owner' then 'owner' else 'custom' end),
           'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
           'photo', (select ph.photo from user_photos ph where ph.id = p.user_id and ph.deleted_at is null))
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p left join staff_access sa on sa.id = p.user_id where p.user_id = auth.uid() and p.active
$$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_custorders_list(jsonb)','bp_custorders_get(jsonb)','bp_custorders_save(jsonb)','bp_custorders_status(jsonb)',
                           'bp_sales_create(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_custorders_cfg()','bp_custorders_gate(text)','bp_custorder_see(jsonb)','bp_custorder_json(customer_orders, boolean)',
                           'bp_custorder_money(customer_orders, bigint, text, text)','bp_custorder_on_void()','bp_custorder_on_purchase()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
