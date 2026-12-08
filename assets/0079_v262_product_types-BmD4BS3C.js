const e=`-- 2.6.2 product types (approved previews product-types 1-6, 2026-12-08). Mirror of shared/ptypes.mjs and the PC
-- (electron/repo.js saveProduct / createSale, electron/vaults.js topup / ptSummary / profitAside). Safe to run twice.
--   * products.kind 'demand' «حسب الطلب» (a fixed price, no count; linked parts such as a blank SIM sold at 0.00 in the
--     same group; the customer's mobile / SIM number as the line's internal note) and 'credit' «من رصيد» (recharge
--     vouchers whose cost comes off a credit balance). Their settings in products.xcfg (JSON text).
--   * vaults.kind 'credit' «رصيد شحن»: a credit balance (voucher device / dealer account). A sale takes the cost of its
--     lines (sale_items.bal_id), returns give it back; «⬆ شحن رصيد» = a transfer from a cash vault (+ the provider's
--     commission / fee as an adjust move). vaults.low_at = its own «low» line. sale_items.xk = the line's type.
--   * the top-up profit (price - cost of those lines) moves to «أرباح الشحن» when the day is closed (or is only shown).
--   * permissions: limits.bal_topup (top up balances), limits.bal_see (see the balances; missing = allowed).
--   * Settings: sales_rules.ptypes (Settings › Products › «أنواع المنتجات والأرصدة»).
--   * sync: products.xcfg, sale_items.bal_id / xk, vaults.low_at; sync_rules 31.
-- Paste after 0077.

-- ============================================================================ columns
alter table products add column if not exists xcfg text;
alter table sale_items add column if not exists bal_id uuid;
alter table sale_items add column if not exists xk text;
alter table vaults add column if not exists low_at bigint;
create index if not exists sale_items_bal on sale_items(bal_id) where bal_id is not null;
alter table products drop constraint if exists products_kind_ok;
alter table products add constraint products_kind_ok check (kind is null or kind in ('service','demand','credit'));
alter table vaults drop constraint if exists vaults_kind_ok;
alter table vaults add constraint vaults_kind_ok check (kind in ('cash','bank','wallet','credit'));
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sale_items_xk_ok') then
    alter table sale_items add constraint sale_items_xk_ok check (xk is null or xk in ('demand','credit','dpart'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'vaults_low_at_ok') then
    alter table vaults add constraint vaults_low_at_ok check (low_at is null or low_at between 0 and 100000000);
  end if;
end $$;

-- ============================================================================ settings (shared/ptypes.mjs ptypesSettings)
create or replace function bp_ptypes_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := bp_sale_rules()->'ptypes';
begin
  if o is null or jsonb_typeof(o) <> 'object' then o := '{}'; end if;
  return jsonb_build_object(
    'demand', coalesce(o->'demand', 'true') <> 'false'::jsonb,
    'credit', coalesce(o->'credit', 'true') <> 'false'::jsonb,
    'part_out', case when o->>'part_out' in ('block','warn','allow') then o->>'part_out' else 'warn' end,
    'ask_phone', case when o->>'ask_phone' in ('no','opt','req') then o->>'ask_phone' else 'opt' end,
    'short', case when o->>'short' in ('block','warn','pin') then o->>'short' else 'pin' end,
    'low_at', case when jsonb_typeof(o->'low_at') = 'number' and (o->>'low_at')::numeric between 0 and 100000000
                    and (o->>'low_at')::numeric = trunc((o->>'low_at')::numeric) then (o->>'low_at')::bigint else 20000 end,
    'notify', coalesce(o->'notify', 'true') <> 'false'::jsonb,
    'profit', case when o->>'profit' = 'show' then 'show' else 'vault' end,
    'profit_vault', case when o->>'profit_vault' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then lower(o->>'profit_vault') end,
    'card', coalesce(o->'card', 'true') <> 'false'::jsonb);
exception when others then
  return '{"demand":true,"credit":true,"part_out":"warn","ask_phone":"opt","short":"pin","low_at":20000,"notify":true,"profit":"vault","profit_vault":null,"card":true}';
end $$;

-- a product's xcfg (text) -> jsonb object or null
create or replace function bp_ptypes_x(v text) returns jsonb language plpgsql immutable set search_path = public as $$
declare o jsonb;
begin
  if v is null or v !~ '^\\s*\\{' then return null; end if;
  o := v::jsonb;
  return case when jsonb_typeof(o) = 'object' then o end;
exception when others then return null;
end $$;

-- shared/ptypes.mjs cleanX: what a screen sent -> the clean object kept in products.xcfg (raises)
create or replace function bp_ptypes_clean(k text, x jsonb, self uuid) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s jsonb := case when jsonb_typeof(x) = 'object' then x when jsonb_typeof(x) = 'string' then bp_ptypes_x(x #>> '{}') end;
  parts jsonb := '[]'; p jsonb; pid uuid; q numeric; seen uuid[] := '{}'; b uuid; o jsonb; n int := 0;
begin
  s := coalesce(s, '{}');
  if k = 'credit' then
    b := bp_uuid_or_null(s->>'bal');
    if b is null or not exists (select 1 from vaults where id = b and kind = 'credit' and deleted_at is null) then perform bp_raise('BAL_REQUIRED'); end if;
    return jsonb_build_object('bal', b);
  end if;
  if k <> 'demand' then perform bp_raise('INVALID_INPUT'); end if;
  for p in select value from jsonb_array_elements(case when jsonb_typeof(s->'parts') = 'array' then s->'parts' else '[]' end) loop
    n := n + 1;
    exit when n > 10;
    pid := case when jsonb_typeof(p) = 'object' then bp_uuid_or_null(p->>'id') end;
    if pid is null or pid = self or pid = any (seen) then perform bp_raise('PART_INVALID'); end if;
    q := case when p->'qty' is null or jsonb_typeof(p->'qty') = 'null' then 1 when jsonb_typeof(p->'qty') = 'number' then (p->>'qty')::numeric end;
    if q is null or q <> trunc(q) or q < 1 or q > 100 then perform bp_raise('PART_INVALID'); end if;
    if not exists (select 1 from products where id = pid and deleted_at is null and kind is null and coalesce(is_parent, 0) = 0) then perform bp_raise('PART_INVALID'); end if;
    seen := seen || pid;
    parts := parts || jsonb_build_object('id', pid, 'qty', q::int, 'req', coalesce(p->'req', 'true') <> 'false'::jsonb);
  end loop;
  o := jsonb_build_object('parts', parts, 'ask', case when s->>'ask' in ('no','opt','req') then s->>'ask' else 'opt' end,
                          'sim', case when s->>'sim' in ('no','opt','req') then s->>'sim' else 'no' end);
  if nullif(s->>'bal', '') is not null then
    b := bp_uuid_or_null(s->>'bal');
    if b is null or not exists (select 1 from vaults where id = b and kind = 'credit' and deleted_at is null) then perform bp_raise('BAL_REQUIRED'); end if;
    o := o || jsonb_build_object('bal', b);
  end if;
  return o;
end $$;

-- ============================================================================ permissions: bal_topup, bal_see (shared/perms.json)
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_perms_normalize(jsonb)'::regprocedure);
  if position('''bal_topup''' in d) = 0 then
    d := regexp_replace(d, '''disc_to_cost''\\]', '''disc_to_cost'',''bal_topup'']');
    d := regexp_replace(d, '''var_hide''\\]', '''var_hide'',''bal_see'']');
    if position('''bal_topup''' in d) = 0 or position('''bal_see''' in d) = 0 then raise exception 'bp_perms_normalize: the lists were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_perm_preset(text)'::regprocedure);
  if position('bal_see' in d) = 0 then
    d := replace(d, '"var_convert":false,"var_custom":true,"var_hide":true}', '"var_convert":false,"var_custom":true,"var_hide":true,"bal_see":true}');
    d := replace(d, '"var_convert":true,"var_custom":true,"var_hide":true}', '"var_convert":true,"var_custom":true,"var_hide":true,"bal_topup":true,"bal_see":true}');
    d := replace(d, '"var_custom":false,"var_hide":false}', '"var_custom":false,"var_hide":false,"bal_see":true}');
    if (length(d) - length(replace(d, 'bal_see', ''))) / 7 <> 3 then raise exception 'bp_perm_preset: the presets were not found'; end if;
    execute d;
  end if;
end $$;
-- a PIN approval may name «bal_short» (sell over a balance)
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_auth_approve(jsonb)'::regprocedure);
  if position('''bal_short''' in d) = 0 then
    d := replace(d, '''var_many'')', '''var_many'',''bal_short'')');
    if position('''bal_short''' in d) = 0 then raise exception 'bp_auth_approve: the actions list was not found'; end if;
    execute d;
  end if;
end $$;
create or replace function bp_bal_see() returns boolean language sql stable set search_path = public as $$
  select bp_role() = 'owner' or bp_can('vaults', 'view') or coalesce((bp_limit('bal_see') #>> '{}')::boolean, true)
$$;
create or replace function bp_bal_profit() returns boolean language sql stable set search_path = public as $$
  select bp_role() = 'owner' or bp_lim_bool('see_cost') or bp_can('vaults', 'view')
$$;

-- ============================================================================ products:save + kind demand / credit, xcfg
do $$ begin
  if to_regprocedure('bp_products_save_v262(jsonb)') is null then
    alter function public.bp_products_save(jsonb) rename to bp_products_save_v262;
  end if;
end $$;
create or replace function bp_products_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'id'); old products; k text; res jsonb; nid uuid; x jsonb := null; a2 jsonb := a; cfg jsonb := bp_ptypes_cfg();
begin
  if pid is not null then select * into old from products where id = pid; end if;
  k := case when a ? 'kind' then case when a->>'kind' in ('service','demand','credit') then a->>'kind' end else old.kind end;
  if k in ('demand','credit') then
    if old.id is null or old.kind is distinct from k then
      if not coalesce((cfg->>k)::boolean, true) then perform bp_raise('PTYPE_OFF'); end if;
    end if;
    if coalesce(old.is_parent, 0) = 1 then perform bp_raise('INVALID_INPUT'); end if;
    if a ? 'xcfg' or old.id is null or old.kind is distinct from k then x := bp_ptypes_clean(k, a->'xcfg', pid);
    else x := bp_ptypes_x(old.xcfg); end if;
    -- the saves underneath know only «service»: they keep the product's kind, no count
    a2 := (a - 'kind' - 'xcfg') || '{"track_stock":false}';
  end if;
  res := bp_products_save_v262(a2);
  if jsonb_typeof(res) <> 'string' then return res; end if;
  nid := bp_uuid_or_null(res #>> '{}');
  if nid is null then return res; end if;
  -- staff: a changed type / its settings is a «details» change (prod_details), unless the save above used one already
  if old.id is not null and bp_role() <> 'owner' and k in ('demand','credit')
     and (old.kind is distinct from k or bp_ptypes_x(old.xcfg) is distinct from x)
     and not exists (select 1 from approvals where id = bp_uuid_or_null(a->>'approvalId') and status = 'used' and used_ref = pid
                     and coalesce(details->'actions', '[]'::jsonb) @> '["prod_details"]'::jsonb) then
    perform bp_sw_rep(array['prod_details'], '{}', bp_uuid_or_null(a->>'approvalId'), pid);
  end if;
  update products set kind = case when k in ('demand','credit') then k else kind end,
                      xcfg = case when k in ('demand','credit') then x::text end,
                      track_stock = case when k in ('demand','credit') then 0 else track_stock end,
                      updated_at = greatest(now(), updated_at + interval '1 millisecond')
   where id = nid and (kind is distinct from (case when k in ('demand','credit') then k else kind end)
                       or bp_ptypes_x(xcfg) is distinct from (case when k in ('demand','credit') then x end)
                       or (k in ('demand','credit') and track_stock <> 0));
  return res;
end $$;

-- ============================================================================ sales:create + on-demand groups, balances
create or replace function public.bp_sales_create(a jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $fn$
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
  scfg jsonb := bp_svc_cfg(); g text; pg text; grps text[] := '{}'; short bigint := 0; chk jsonb;
  nc jsonb := bp_salenotes_cfg(); ln text;
  sappr uuid := bp_uuid_or_null(a->>'svcApprovalId');
  -- 2.5 customer special orders (shared/custorders.mjs)
  co customer_orders; co_used boolean := false; co_held bigint;
  -- 2.8 line discounts (F4 › selected items): the catalogue price kept in list_price, the total under the same limit
  lp bigint; ldisc bigint := 0;
  -- 2.6.2 product types (shared/ptypes.mjs): on-demand groups, their linked parts, the balances a sale takes from
  pcfg jsonb := bp_ptypes_cfg(); bappr uuid := bp_uuid_or_null(a->>'balApprovalId'); dg jsonb := '{}'; px jsonb; dn text;
  bid uuid; bneed jsonb := '{}'; bals jsonb; bshort jsonb := '[]'; dl jsonb; pt jsonb; got bigint; xk text;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  if nullif(a->>'svcApprovalId', '') is not null and (sappr is null or sappr = appr) then perform bp_raise('APPROVAL_INVALID'); end if;
  if nullif(a->>'balApprovalId', '') is not null and (bappr is null or bappr = appr or bappr = sappr) then perform bp_raise('APPROVAL_INVALID'); end if;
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
      ln := bp_note_clean(it, nc);
      chk := bp_svc_price_check(p, price, scfg, r = 'owner', can_price, ln);
      if not (chk->>'ok')::boolean then perform bp_raise(chk->>'code'); end if;
      short := short + coalesce((chk->>'short')::bigint, 0) * qty;
      grps := grps || g;
      -- 2.6: a note required by Settings › Products › Sale notes (all services, or those priced at sale)
      if ln is null and (nc->>'on')::boolean and (nc->>'req' = 'all' or (nc->>'req' = 'open' and (case when p.svc ~ '^\\s*\\{' then p.svc::jsonb->>'mode' end) = 'open')) then
        perform bp_raise('SVC_NOTE_REQUIRED');
      end if;
      sub := sub + price * qty; ctot := ctot + cost * qty;
      lines := lines || jsonb_build_object('pid', p.id, 'track', 0, 'qty', qty, 'price', price, 'cost', cost, 'name', nm,
                                           'grp', g, 'tech', left(nullif(trim(coalesce(it->>'svcTech', '')), ''), 60), 'note', ln);
      continue;
    end if;
    -- 2.6.2: an on-demand line (a SIM package) heads a group of linked parts (a blank SIM) sold at 0.00
    xk := case when p.kind in ('demand','credit') then p.kind end;
    px := case when xk is not null then coalesce(bp_ptypes_x(p.xcfg), '{}') end;
    g := null;
    if xk = 'demand' and nullif(it->>'svcGrp', '') is not null then
      g := it->>'svcGrp';
      if g !~ '^[a-z0-9]{1,16}$' or g = any (grps) then perform bp_raise('INVALID_INPUT'); end if;
      grps := grps || g;
      dg := dg || jsonb_build_object(g, jsonb_build_object('x', px, 'qty', qty, 'name', p.name));
    end if;
    pg := null;
    if jsonb_typeof(it->'svcOf') is not null and jsonb_typeof(it->'svcOf') <> 'null' then
      if p.id is null or p.kind is not null or coalesce(p.is_parent, 0) = 1 then perform bp_raise('SVC_PART_INVALID'); end if;
      pg := it->>'svcOf';
      if price = 0 and dg ? pg then
        ctot := ctot + cost * qty;
        lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', 0, 'cost', cost, 'name', nm, 'grp', pg,
                                             'xk', 'dpart', 'stock', p.stock);
        continue;
      end if;
    end if;
    -- the customer's mobile / SIM number of an on-demand line: its internal note (whatever Settings › Sale notes say)
    dn := null;
    if xk = 'demand' then
      dn := left(nullif(trim(regexp_replace(coalesce(it->>'lineNote', ''), '\\s+', ' ', 'g')), ''), 200);
      if px->>'ask' = 'req' and coalesce(dn, '') !~ '📱 \\+?[0-9]{9,}' then perform bp_raise('PHONE_REQUIRED'); end if;
      if px->>'sim' = 'req' and coalesce(dn, '') !~ 'SIM [0-9A-Za-z]{4,}' then perform bp_raise('SIM_REQUIRED'); end if;
    end if;
    -- the balance a «من رصيد» line (or an on-demand one with a balance) takes its cost from
    bid := null;
    if xk is not null then
      bid := bp_uuid_or_null(px->>'bal');
      if xk = 'credit' and bid is null then perform bp_raise('BAL_REQUIRED'); end if;
      if bid is not null then
        if not exists (select 1 from vaults where id = bid and kind = 'credit' and active and deleted_at is null) then perform bp_raise('BAL_REQUIRED'); end if;
        bneed := bneed || jsonb_build_object(bid::text, coalesce((bneed->>(bid::text))::bigint, 0) + cost * qty);
      end if;
    end if;
    -- 2.8: a line discount: listPrice = the catalogue price, price = what the customer pays for one (under it). It needs
    -- the discount right (pos.edit), not edit_price, and counts in max_discount_pct with the invoice discount
    lp := null;
    if p.id is not null and nullif(it->>'listPrice', '') is not null and round((it->>'listPrice')::numeric) = p.price
       and price is not null and price >= 0 and price < p.price then
      if r <> 'owner' and not bp_can('pos', 'edit') then
        price := p.price; -- no discount right: ignored, like the invoice discount
      else
        lp := p.price; ldisc := ldisc + (p.price - price) * qty;
      end if;
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    elsif not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', case when xk is not null then 0 else p.track_stock end, 'qty', qty, 'price', price, 'cost', cost, 'name', nm,
                                         'grp', coalesce(g, pg), 'note', coalesce(dn, bp_note_clean(it, nc)), 'lp', lp, 'xk', xk, 'bal', bid);
  end loop;
  if co.id is not null and not co_used then perform bp_raise('CUSTORDER_LINE'); end if;
  if exists (select 1 from jsonb_array_elements(lines) l where l->>'grp' is not null and not ((l->>'grp') = any (grps))) then
    perform bp_raise('SVC_PART_INVALID');
  end if;
  -- 2.6.2: the linked parts of each on-demand group: listed in it, the required ones all there, out of stock as set
  for dl in select value from jsonb_array_elements(lines) loop
    if dl->>'xk' is distinct from 'dpart' then continue; end if;
    if not exists (select 1 from jsonb_array_elements(coalesce(dg->(dl->>'grp')->'x'->'parts', '[]')) q where q.value->>'id' = dl->>'pid') then
      perform bp_raise('PART_INVALID');
    end if;
    if pcfg->>'part_out' = 'block' and (dl->>'track')::int = 1 and (dl->>'stock')::bigint < (dl->>'qty')::bigint then perform bp_raise('PART_OUT'); end if;
  end loop;
  for g in select jsonb_object_keys(dg) loop
    for pt in select value from jsonb_array_elements(coalesce(dg->g->'x'->'parts', '[]')) loop
      if not coalesce((pt->>'req')::boolean, true) then continue; end if;
      select coalesce(sum((q.value->>'qty')::bigint), 0) into got from jsonb_array_elements(lines) q
       where q.value->>'xk' = 'dpart' and q.value->>'grp' = g and q.value->>'pid' = pt->>'id';
      if got < coalesce((pt->>'qty')::bigint, 1) * (dg->g->>'qty')::bigint then perform bp_raise('PART_REQUIRED'); end if;
    end loop;
  end loop;
  -- 2.6.2: a balance that does not cover the sale: blocked, allowed, or allowed once with a supervisor's / the owner's
  -- PIN (approvals kind 'repair', details.actions ['bal_short'])
  if bneed <> '{}' then
    bals := bp_vault_balances(null);
    select coalesce(jsonb_agg(jsonb_build_object('id', k.key, 'need', k.value::bigint, 'have', coalesce((bals->>k.key)::bigint, 0),
                                                 'name', (select name from vaults where id = k.key::uuid))), '[]')
      into bshort from jsonb_each_text(bneed) k where k.value::bigint > coalesce((bals->>k.key)::bigint, 0);
    if jsonb_array_length(bshort) > 0 and pcfg->>'short' = 'block' then return bp_fail('BAL_SHORT', jsonb_build_object('balances', bshort)); end if;
    if jsonb_array_length(bshort) > 0 and pcfg->>'short' = 'pin' and r <> 'owner' then
      if bappr is null then return bp_fail('BAL_SHORT_PIN', jsonb_build_object('balances', bshort)); end if;
      perform bp_sw_rep('{}', array['bal_short'], bappr, sid);
    end if;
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
  -- 2.8: the limit is on every discount of the sale (invoice + lines) against the catalogue prices
  if r <> 'owner' and (disc > 0 or ldisc > 0) then
    if not bp_can('pos', 'edit') then
      disc := 0; -- no discount right: ignored, as 1.2 did for staff
    else
      pct := bp_lim_int('max_discount_pct');
      -- 2.4.1 (0070): a repair's delivery invoice may go up to the maintenance discount limit
      if rp.id is not null then pct := greatest(pct, bp_lim_int('rep_discount_pct')); end if;
      if (disc + ldisc) * 100 > (sub + ldisc) * pct and not (bp_lim_bool('disc_to_cost') and (sub - disc) * 100 >= ctot * (100 + bp_lim_int('disc_margin_pct'))) then
        if appr is null then
          return bp_need_approval('discount', disc + ldisc, ((sub + ldisc) * pct) / 100,
                                  jsonb_build_object('subtotal', sub + ldisc, 'discount', disc, 'line_discount', nullif(ldisc, 0)));
        end if;
        perform bp_approval_use(appr, 'discount', disc + ldisc, sid);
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
  -- 2.6 (0062): the deposit held on a repair ticket is taken off its delivery invoice (credit_ref = the ticket)
  if co.id is null and rp.id is not null and bp_repair_held(rp.history) > 0 then
    if camt > 0 then perform bp_raise('CREDIT_INSUFFICIENT'); end if; -- one credit per sale
    camt := least(bp_repair_held(rp.history), tot);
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
          left(nullif(concat_ws(' · ', tnote, nullif(trim(coalesce(a->>'note', '')), '')), ''), 1000), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, coalesce(cn.id, case when camt > 0 and co.id is not null then co.id end, case when camt > 0 and rp.id is not null then rp.id end),
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at, svc_grp, svc_tech, line_note, list_price, bal_id, xk)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts, it->>'grp', it->>'tech', it->>'note', nullif(it->>'lp', '')::bigint,
            nullif(it->>'bal', '')::uuid, it->>'xk');
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc, 'line_discount', nullif(ldisc, 0),
                                                      'card_last4', card->>'last4', 'credit', nullif(camt, 0),
                                                      'cash_received', crec, 'change', cchg, 'card_part', nullif(cpart, 0),
                                                      'credit_label', case when cn.id is not null then bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no) end,
                                                      'approval_id', appr, 'svc_approval_id', sappr, 'bal_approval_id', case when bappr is not null and jsonb_array_length(bshort) > 0 then bappr end,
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
    perform bp_repair_after_sale(rp.id, sid);
  end if;
  -- 1.9.8 (b5): a new customer joins the contacts book (a known number gets the client category, nothing doubled)
  if coalesce((sr->>'save_contact')::boolean, false) and (cname is not null or cphone is not null) then
    perform bp_contact_ensure(cname, cphone, 'client');
  end if;
  return bp_sale_json(sid, bp_see_cost());
end $fn$;

-- ============================================================================ vault balances: a credit balance's sales
-- A credit balance gives the cost of each line sold from it (sale_items.bal_id) and takes back what a return / an edit
-- gives back (a debit note's added quantity takes again); counted from the start, like moves (in «moves»).
create or replace function bp_vault_flows(p_from text, p_to text)
returns table(vault_id uuid, sales bigint, refunds bigint, expenses bigint, moves bigint)
language plpgsql stable security definer set search_path = public as $fn$
declare c jsonb := bp_vault_cfg(); st text := coalesce(c->>'start_at', ''); f text; t text := coalesce(nullif(p_to, ''), '9999');
  mf text := coalesce(p_from, '');
begin
  f := case when coalesce(p_from, '') > st then p_from else st end;
  return query
  with ps as (select s.* from sales s where s.status = 'paid' and s.deleted_at is null and (f = '' or s.sold_at >= f) and s.sold_at < t),
  x(vid, k, a) as (
    select sv.vault_id, 'sales'::text, sv.amount from sale_vaults sv join ps on ps.id = sv.sale_id where sv.deleted_at is null
    union all
    select bp_vault_default(c, m.m), 'sales', sum(
             case m.m when 'cash' then case when ps.payment_method = 'cash' then ps.total - coalesce(ps.credit_applied, 0) - coalesce(ps.card_part, 0) else 0 end
                      when 'card' then case when ps.payment_method = 'card' then ps.total - coalesce(ps.credit_applied, 0) else coalesce(ps.card_part, 0) end
                      else case when ps.payment_method = 'transfer' then ps.total - coalesce(ps.credit_applied, 0) else 0 end end
             - coalesce((select sum(sv.amount) from sale_vaults sv where sv.sale_id = ps.id and sv.method = m.m and sv.deleted_at is null), 0))::bigint
      from ps cross join (values ('cash'), ('card'), ('transfer')) m(m) group by m.m
    union all
    select coalesce(r.vid, bp_vault_default(c, r.method)), 'refunds', r.a
      from (select ad.method, sum(case when ad.doc_type = 'CN' then -ad.paid else ad.paid end)::bigint a,
                   (select sv.vault_id from sale_vaults sv where sv.sale_id = ad.sale_id and sv.method = ad.method and sv.deleted_at is null
                     order by sv.amount desc limit 1) vid
              from adjustments ad join sales s on s.id = ad.sale_id
             where ad.deleted_at is null and ad.purpose in ('return','edit') and ad.method in ('cash','card','transfer') and s.status = 'paid'
               and (f = '' or ad.issued_at >= f) and ad.issued_at < t
             group by ad.method, vid) r
    union all
    select bp_vault_default(c, e.payment_method), 'expenses', -sum(e.amount)::bigint from expenses e
     where e.deleted_at is null and (f = '' or e.spent_at >= f) and e.spent_at < t group by e.payment_method
    union all
    select vm.vault_id, 'moves', sum(vm.amount)::bigint from vault_moves vm
     where vm.deleted_at is null and (mf = '' or vm.moved_at >= mf) and vm.moved_at < t group by vm.vault_id
    union all
    select i.bal_id, 'moves', -sum(i.cost * i.qty)::bigint from sale_items i join sales s on s.id = i.sale_id
     where i.bal_id is not null and i.deleted_at is null and s.status = 'paid' and s.deleted_at is null
       and (mf = '' or s.sold_at >= mf) and s.sold_at < t group by i.bal_id
    union all
    select i.bal_id, 'moves', sum(case when ad.doc_type = 'CN' then ai.cost * ai.qty else -ai.cost * ai.qty end)::bigint
      from adjustment_items ai join adjustments ad on ad.id = ai.adjustment_id join sale_items i on i.id = ai.ref_item_id join sales s on s.id = ad.sale_id
     where i.bal_id is not null and ai.deleted_at is null and ad.deleted_at is null and ad.purpose in ('return','edit') and s.status = 'paid'
       and (mf = '' or ad.issued_at >= mf) and ad.issued_at < t group by i.bal_id)
  select x.vid, coalesce(sum(x.a) filter (where x.k = 'sales'), 0)::bigint, coalesce(sum(x.a) filter (where x.k = 'refunds'), 0)::bigint,
         coalesce(sum(x.a) filter (where x.k = 'expenses'), 0)::bigint, coalesce(sum(x.a) filter (where x.k = 'moves'), 0)::bigint
    from x where x.a is not null and x.a <> 0 group by x.vid;
end $fn$;

-- what a credit balance gave to sales in [from, to) (net of returns)
create or replace function bp_ptypes_used(vid uuid, p_from text, p_to text) returns bigint language sql stable security definer set search_path = public as $fn$
  select coalesce((select sum(i.cost * i.qty) from sale_items i join sales s on s.id = i.sale_id
                    where i.bal_id = vid and i.deleted_at is null and s.status = 'paid' and s.deleted_at is null and s.sold_at >= p_from and s.sold_at < p_to), 0)::bigint
       - coalesce((select sum(case when ad.doc_type = 'CN' then ai.cost * ai.qty else -ai.cost * ai.qty end)
                     from adjustment_items ai join adjustments ad on ad.id = ai.adjustment_id join sale_items i on i.id = ai.ref_item_id join sales s on s.id = ad.sale_id
                    where i.bal_id = vid and ai.deleted_at is null and ad.deleted_at is null and ad.purpose in ('return','edit') and s.status = 'paid'
                      and ad.issued_at >= p_from and ad.issued_at < p_to), 0)::bigint
$fn$;

-- ============================================================================ vaults:save + kind credit, low_at
create or replace function bp_vaults_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $fn$
declare nm text := nullif(trim(coalesce(a->>'name', '')), ''); k text := coalesce(nullif(a->>'kind', ''), 'cash'); old vaults; vid uuid;
  act boolean; op bigint; lo bigint; has_lo boolean := a ? 'low_at';
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('vaults', case when coalesce(a->>'id', '') = '' then 'add' else 'edit' end);
  if nm is null or length(nm) > 60 then perform bp_raise('NAME_REQUIRED'); end if;
  if k not in ('cash','bank','wallet','credit') then perform bp_raise('INVALID_INPUT'); end if;
  -- product types: a credit balance's own «low» line (null = the shop's default, Settings › Products)
  if has_lo and jsonb_typeof(a->'low_at') not in ('null') and coalesce(a->>'low_at', '') <> '' then
    lo := round(bp_num_or(a->>'low_at', 'INVALID_AMOUNT'));
    if lo < 0 or lo > 100000000 then perform bp_raise('INVALID_AMOUNT'); end if;
  end if;
  if exists (select 1 from vaults where deleted_at is null and name = nm and id::text <> coalesce(a->>'id', '')) then perform bp_raise('DUPLICATE'); end if;
  if coalesce(a->>'id', '') <> '' then
    old := bp_vault_get(a->>'id');
    act := case when a ? 'active' and jsonb_typeof(a->'active') <> 'null' then (a->>'active')::boolean else old.active end;
    if not act and old.is_default then perform bp_raise('VAULT_DEFAULT'); end if;
    if not act and old.active and coalesce((bp_vault_balances(null)->>(old.id::text))::bigint, 0) <> 0 then perform bp_raise('VAULT_NOT_EMPTY'); end if;
    if old.kind <> k and (old.kind = 'credit' or k = 'credit') and exists (select 1 from sale_items where bal_id = old.id) then perform bp_raise('VAULT_KIND_LOCKED'); end if;
    if k = 'credit' and old.is_default then perform bp_raise('VAULT_DEFAULT'); end if;
    update vaults set name = nm, kind = k, ref_no = nullif(trim(coalesce(a->>'ref_no', '')), ''),
        counted = case when a ? 'counted' and jsonb_typeof(a->'counted') <> 'null' then (a->>'counted')::boolean else counted end,
        staff_visible = case when a ? 'staff_visible' and jsonb_typeof(a->'staff_visible') <> 'null' then (a->>'staff_visible')::boolean else staff_visible end,
        color = coalesce(nullif(a->>'color', ''), color), active = act, low_at = case when has_lo then lo else low_at end,
        updated_by = auth.uid(), updated_at = now()
      where id = old.id;
    perform bp_log('vault.update', 'vault', 'vault', old.id::text, nm, jsonb_build_object('kind', k, 'active', act));
    return bp_vault_json((select v from vaults v where v.id = old.id), bp_vault_balances(null));
  end if;
  vid := coalesce(bp_uuid_or_null(a->>'client_id'), gen_random_uuid());
  insert into vaults(id, name, kind, ref_no, counted, staff_visible, is_default, sort, active, color, created_by, updated_by, low_at)
  values (vid, nm, k, nullif(trim(coalesce(a->>'ref_no', '')), ''),
          case when a ? 'counted' and jsonb_typeof(a->'counted') <> 'null' then (a->>'counted')::boolean else k = 'cash' end,
          coalesce((a->>'staff_visible')::boolean, true), false, (select coalesce(max(sort), 0) + 1 from vaults), true,
          nullif(a->>'color', ''), auth.uid(), auth.uid(), lo);
  op := coalesce(round(nullif(a->>'opening', '')::numeric), 0)::bigint;
  if op <> 0 then perform bp_vault_move(null, vid, op, 'opening', null, null, null, null); end if;
  perform bp_log('vault.create', 'vault', 'vault', vid::text, nm, jsonb_build_object('kind', k, 'opening', op));
  return bp_vault_json((select v from vaults v where v.id = vid), bp_vault_balances(null));
end $fn$;

-- the payment rules never send the shop's money to a credit balance
create or replace function bp_vault_cfg_money() returns jsonb language sql stable security definer set search_path = public as $fn$
  select jsonb_set(c, '{active}', coalesce((select jsonb_agg(x) from jsonb_array_elements_text(c->'active') x
                                            where not exists (select 1 from vaults v where v.id::text = x and v.kind = 'credit')), '[]'))
    from (select bp_vault_cfg() c) q
$fn$;
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_vaults_save_rules(jsonb)'::regprocedure);
  if position('bp_vault_cfg_money()' in d) = 0 then
    d := replace(d, 'declare c jsonb := bp_vault_cfg();', 'declare c jsonb := bp_vault_cfg_money();');
    if position('bp_vault_cfg_money()' in d) = 0 then raise exception 'bp_vaults_save_rules: declare not found'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ vaults:topup «⬆ شحن رصيد»
-- {vault_id (a credit balance), from (the vault that paid), paid, received, reason}: the money paid is a transfer
-- (not an expense); credit received over / under it (the provider's commission / fee) is an adjust move, same TP-####.
create or replace function bp_vaults_topup(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $fn$
declare paid bigint; recv bigint; v vaults; f vaults; ref uuid := gen_random_uuid(); lbl text; rsn text := nullif(left(trim(coalesce(a->>'reason', '')), 200), '');
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('vaults', 'add') or bp_lim_bool('vault_transfer') or bp_lim_bool('bal_topup')) then perform bp_raise('FORBIDDEN'); end if;
  paid := coalesce(round(bp_num_or(nullif(a->>'paid', ''), 'INVALID_AMOUNT')), 0);
  recv := coalesce(round(bp_num_or(nullif(a->>'received', ''), 'INVALID_AMOUNT')), paid);
  if paid < 0 or recv <= 0 or paid > 100000000 or recv > 100000000 then perform bp_raise('INVALID_AMOUNT'); end if;
  v := bp_vault_get(a->>'vault_id');
  if v.kind <> 'credit' or not v.active then perform bp_raise('BAL_REQUIRED'); end if;
  if paid > 0 then
    f := bp_vault_get(coalesce(nullif(a->>'from', ''), bp_vault_cfg()->>'main'));
    if not f.active then perform bp_raise('VAULT_INACTIVE'); end if;
    if f.kind = 'credit' or f.id = v.id then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  perform pg_advisory_xact_lock(hashtext('bp_vault_topup'));
  lbl := 'TP-' || lpad(((select count(distinct ref_id) from vault_moves where ref_label like 'TP-%') + 1)::text, 4, '0');
  if f.id is not null then
    perform bp_vault_move(null, f.id, -paid, 'transfer', ref, lbl, coalesce(rsn, '⬆ ' || v.name), null);
    perform bp_vault_move(null, v.id, paid, 'transfer', ref, lbl, coalesce(rsn, '← ' || f.name), null);
  end if;
  if recv <> paid then
    perform bp_vault_move(null, v.id, recv - paid, 'adjust', ref, lbl, case when recv > paid then 'عمولة الشحن' else 'رسوم الشحن' end, null);
  end if;
  perform bp_log('vault.transfer', 'vault', 'vault', v.id::text, lbl,
                 jsonb_build_object('topup', true, 'balance', v.name, 'from', f.name, 'paid', paid, 'received', recv, 'reason', rsn));
  return jsonb_build_object('ref_id', ref, 'label', lbl, 'balance', coalesce((bp_vault_balances(null)->>(v.id::text))::bigint, 0));
end $fn$;

-- ============================================================================ the top-up profit
-- per day, payment method and type: the profit (price - cost) of the product-type lines net of returns, and how many
create or replace function bp_ptypes_profit_rows(p_from text, p_to text) returns table(pday text, pmeth text, pkind text, profit bigint, cnt bigint)
language sql stable security definer set search_path = public as $fn$
  select z.d, z.m, z.k, sum(z.p)::bigint, sum(z.n)::bigint from (
    select left(s.sold_at, 10) d, s.payment_method m, i.xk k, (i.price - i.cost) * i.qty p,
           case when i.xk in ('credit','demand') then i.qty else 0 end n
      from sale_items i join sales s on s.id = i.sale_id
     where i.xk is not null and i.deleted_at is null and s.status = 'paid' and s.deleted_at is null and s.sold_at >= p_from and s.sold_at < p_to
    union all
    select left(ad.issued_at, 10), s.payment_method, i.xk,
           -(case when ad.doc_type = 'CN' then 1 else -1 end) * (ai.price - ai.cost) * ai.qty,
           -(case when ad.doc_type = 'CN' then 1 else -1 end) * case when i.xk in ('credit','demand') then ai.qty else 0 end
      from adjustment_items ai join adjustments ad on ad.id = ai.adjustment_id join sale_items i on i.id = ai.ref_item_id join sales s on s.id = ad.sale_id
     where i.xk is not null and ai.deleted_at is null and ad.deleted_at is null and ad.purpose in ('return','edit') and s.status = 'paid'
       and ad.issued_at >= p_from and ad.issued_at < p_to) z
  group by z.d, z.m, z.k
$fn$;

-- the «أرباح الشحن» vault (Settings › Products › profit vault, else the shop's own one, made when first needed)
create or replace function bp_ptypes_profit_vault(cfg jsonb) returns vaults language plpgsql security definer set search_path = public as $fn$
declare v vaults; pid uuid := bp_uuid5('vault:topup-profit'); nm text := 'أرباح الشحن';
begin
  if cfg->>'profit_vault' is not null then
    select * into v from vaults where id = (cfg->>'profit_vault')::uuid and deleted_at is null and active and kind <> 'credit';
    if v.id is not null then return v; end if;
  end if;
  select * into v from vaults where id = pid;
  if v.id is null then
    if exists (select 1 from vaults where name = nm and deleted_at is null) then nm := nm || ' ·'; end if;
    insert into vaults(id, name, kind, counted, staff_visible, is_default, sort, active, color, created_by, updated_by)
    values (pid, nm, 'cash', false, false, false, (select coalesce(max(sort), 0) + 1 from vaults), true, '#1FA068', auth.uid(), auth.uid())
    returning * into v;
  elsif v.deleted_at is not null or not v.active then return null;
  end if;
  return v;
end $fn$;

-- when a day is closed (approved): the day's top-up profit leaves the vault its money went to (by payment method) for
-- the profit vault, as transfers PR-YYMMDD (ids from the date: never moved twice). Returns the amount (null = none).
create or replace function bp_ptypes_aside(d text, at text) returns bigint language plpgsql security definer set search_path = public as $fn$
declare cfg jsonb := bp_ptypes_cfg(); c jsonb := bp_vault_cfg(); pv vaults; r record; fv vaults; fid uuid; tot bigint := 0; lbl text;
begin
  if cfg->>'profit' <> 'vault' then return null; end if;
  if not exists (select 1 from (select pmeth, sum(profit) s from bp_ptypes_profit_rows(d, bp_day_after(d)) group by pmeth) q where q.s > 0) then return null; end if;
  pv := bp_ptypes_profit_vault(cfg);
  if pv.id is null then return null; end if;
  lbl := 'PR-' || right(replace(d, '-', ''), 6);
  for r in select pmeth m, sum(profit)::bigint s from bp_ptypes_profit_rows(d, bp_day_after(d)) group by pmeth loop
    fid := bp_vault_default(c, r.m);
    if r.s <= 0 or fid is null or fid = pv.id then continue; end if;
    select * into fv from vaults where id = fid;
    if fv.id is null or fv.kind = 'credit' then continue; end if;
    if exists (select 1 from vault_moves where id = bp_uuid5('close:' || d || ':profit:' || r.m || ':out')) then continue; end if;
    perform bp_vault_move(bp_uuid5('close:' || d || ':profit:' || r.m || ':out'), fid, -r.s, 'transfer', bp_uuid5('close:' || d || ':profit:' || r.m), lbl, '→ ' || pv.name, at);
    perform bp_vault_move(bp_uuid5('close:' || d || ':profit:' || r.m || ':in'), pv.id, r.s, 'transfer', bp_uuid5('close:' || d || ':profit:' || r.m), lbl, '← ' || fv.name, at);
    tot := tot + r.s;
  end loop;
  return nullif(tot, 0);
end $fn$;

do $$ declare d text;
begin
  d := pg_get_functiondef('bp_close_write(jsonb,boolean)'::regprocedure);
  if position('bp_ptypes_aside' in d) = 0 then
    d := replace(d, '''deposit'', dep->''amount'')', '''deposit'', dep->''amount'', ''profit_aside'', bp_ptypes_aside(d, at))');
    if position('bp_ptypes_aside' in d) = 0 then raise exception 'bp_close_write: the log line was not found'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ ptypes:summary (main page / day close / sale)
create or replace function bp_ptypes_summary(a jsonb default '{}') returns jsonb language plpgsql stable security definer set search_path = public as $fn$
declare cfg jsonb := bp_ptypes_cfg(); d text := coalesce(nullif(a->>'date', ''), bp_today()); nx text; bal jsonb; bl jsonb := '[]'; out jsonb;
  td jsonb; wk jsonb := '[]'; mon bigint := 0; r record; i int; k text; f0 text; pv vaults; pvid uuid;
  cp bigint := 0; cn bigint := 0; dp bigint := 0; dn_ bigint := 0; wv bigint;
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('pos', 'view') or bp_can('vaults', 'view') or bp_can('close', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  if d !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  nx := bp_day_after(d);
  bal := bp_vault_balances(nx);
  if bp_bal_see() then
    select coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'color', v.color, 'balance', coalesce((bal->>(v.id::text))::bigint, 0),
             'low_at', coalesce(v.low_at, (cfg->>'low_at')::bigint),
             'low', coalesce((bal->>(v.id::text))::bigint, 0) < coalesce(v.low_at, (cfg->>'low_at')::bigint),
             'today_use', bp_ptypes_used(v.id, d, nx)) order by v.sort, v.created_at), '[]')
      into bl from vaults v where v.deleted_at is null and v.active and v.kind = 'credit';
  end if;
  out := jsonb_build_object('cfg', cfg, 'date', d, 'balances', bl,
                            'low', (select count(*) from jsonb_array_elements(bl) x where (x->>'low')::boolean));
  if not bp_bal_profit() then return out; end if;
  f0 := least(left(d, 7) || '-01', to_char(d::date - 6, 'YYYY-MM-DD'));
  for r in select * from bp_ptypes_profit_rows(f0, nx) loop
    if r.pday = d then
      if r.pkind = 'credit' then cp := cp + r.profit; cn := cn + r.cnt; else dp := dp + r.profit; dn_ := dn_ + r.cnt; end if;
    end if;
    if left(r.pday, 7) = left(d, 7) and r.pday <= d then mon := mon + r.profit; end if;
  end loop;
  for i in 0 .. 6 loop
    k := to_char(d::date - 6 + i, 'YYYY-MM-DD');
    select coalesce(sum(x.profit), 0) into wv from bp_ptypes_profit_rows(f0, nx) x where x.pday = k;
    wk := wk || jsonb_build_object('date', k, 'profit', wv);
  end loop;
  td := jsonb_build_object('credit', jsonb_build_object('profit', cp, 'n', cn), 'demand', jsonb_build_object('profit', dp, 'n', dn_), 'profit', cp + dp,
          'bonus', coalesce((select sum(m.amount) from vault_moves m join vaults v on v.id = m.vault_id
                              where v.kind = 'credit' and m.kind = 'adjust' and m.ref_label like 'TP-%' and m.deleted_at is null and m.moved_at >= d and m.moved_at < nx), 0)::bigint);
  pvid := coalesce((cfg->>'profit_vault')::uuid, bp_uuid5('vault:topup-profit'));
  select * into pv from vaults where id = pvid and deleted_at is null;
  return out || jsonb_build_object('today', td, 'week', wk, 'month', mon,
    'aside', case when pv.id is not null then jsonb_build_object('vault_id', pv.id, 'name', pv.name, 'balance', coalesce((bal->>(pv.id::text))::bigint, 0),
             'month', coalesce((select sum(amount) from vault_moves where vault_id = pv.id and kind = 'transfer' and ref_label like 'PR-%' and deleted_at is null
                                 and moved_at >= left(d, 7) || '-01' and moved_at < nx), 0)::bigint) end);
end $fn$;

-- ============================================================================ vaults:ledger + a credit balance's sales
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_vaults_ledger(jsonb)'::regprocedure);
  if position('credit_use' in d) = 0 then
    d := regexp_replace(d, '(\\n\\s*union all\\n\\s*select vm\\.moved_at, 4,)', '
      union all
      select s.sold_at, 5, s.sold_at, ''credit_use'', null, coalesce(s.device_code, ''A'') || ''-'' || s.invoice_no, s.id::text,
             (select display_name from staff_access where id = s.created_by), -sum(i.cost * i.qty)::bigint,
             min(i.name) || case when sum(i.qty) > 1 then '' ×'' || sum(i.qty) else '''' end, null
        from sale_items i join sales s on s.id = i.sale_id
       where v.kind = ''credit'' and i.bal_id = v.id and i.deleted_at is null and s.status = ''paid'' and s.deleted_at is null
         and s.sold_at >= f and s.sold_at < t
       group by s.id having sum(i.cost * i.qty) <> 0
      union all
      select ad.issued_at, 5, ad.issued_at, ''credit_back'', null, ad.doc_type || ''-'' || ad.device_code || ''-'' || lpad(ad.doc_no::text, 4, ''0''), ad.id::text,
             ad.created_by_name, sum(case when ad.doc_type = ''CN'' then ai.cost * ai.qty else -ai.cost * ai.qty end)::bigint, ad.sale_label, null
        from adjustment_items ai join adjustments ad on ad.id = ai.adjustment_id join sale_items i on i.id = ai.ref_item_id join sales s on s.id = ad.sale_id
       where v.kind = ''credit'' and i.bal_id = v.id and ai.deleted_at is null and ad.deleted_at is null and ad.purpose in (''return'',''edit'')
         and s.status = ''paid'' and ad.issued_at >= f and ad.issued_at < t
       group by ad.id having sum(ai.cost * ai.qty) <> 0\\1');
    d := replace(d, 'when ''sale'' then ts := ts + (e->>''amount'')::bigint;',
                    'when ''sale'' then ts := ts + (e->>''amount'')::bigint;
      when ''credit_use'' then ts := ts + (e->>''amount'')::bigint;
      when ''credit_back'' then ts := ts + (e->>''amount'')::bigint;');
    if position('credit_use'' then' in d) = 0 or position('''credit_back'', null' in d) = 0 then raise exception 'bp_vaults_ledger: not patched'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ sync: the new columns, sync_rules 31
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''xcfg''' in d) = 0 then
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''xcfg'']');
    d := regexp_replace(d, '(when ''sale_items''\\s+then array\\[[^\\]]*)\\]', '\\1,''bal_id'',''xk'']');
    d := regexp_replace(d, '(when ''vaults''\\s+then array\\[[^\\]]*)\\]', '\\1,''low_at'']');
    if position('''xcfg''' in d) = 0 or position('''bal_id'',''xk''' in d) = 0 or position('''low_at''' in d) = 0 then raise exception 'bp_sync_cols: lists not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 31');
  execute d;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_save(jsonb)', 'bp_sales_create(jsonb)', 'bp_vaults_save(jsonb)', 'bp_vaults_save_rules(jsonb)',
                           'bp_vaults_topup(jsonb)', 'bp_ptypes_summary(jsonb)', 'bp_vaults_ledger(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- inside only (they move money / read without a permission check)
  foreach f in array array['bp_ptypes_clean(text,jsonb,uuid)', 'bp_ptypes_aside(text,text)', 'bp_ptypes_profit_vault(jsonb)', 'bp_ptypes_profit_rows(text,text)',
                           'bp_ptypes_used(uuid,text,text)', 'bp_vault_cfg_money()', 'bp_vault_flows(text,text)', 'bp_close_write(jsonb,boolean)',
                           'bp_ptypes_cfg()', 'bp_ptypes_x(text)', 'bp_bal_see()', 'bp_bal_profit()', 'bp_products_save_v262(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
