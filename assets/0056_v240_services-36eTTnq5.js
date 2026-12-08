const e=`-- 2.4 service products (shared/services.mjs, electron/services.js, PC migrateV30). Apply after 0054.
--   * products.kind = 'service': labour with no stock (track_stock 0), its settings in products.svc (JSON text):
--     {mode: range | open | tiers | fixed, min, max, tiers: [{n, price}], minutes, warranty, ticket, swap, parts: [{id, qty, req}]}
--     products.price is the suggested (range) / fixed / middle tier labour price.
--   * sale_items.svc_grp: the labour line of a sold service and the parts sold with it share it; svc_tech: the technician.
--   * Settings › Products › Services in sales_rules.services: on, mode, below_min (approval | block | allow),
--     who (all | price | owner), split, ticket, note_req, commission, warranty, btn.
--   * bp_products_save: kind / svc. bp_sales_create: the service price rules (a price under the minimum needs an approval,
--     svcApprovalId, kind discount with details.svc), the parts of a service, the deal's note on the sale.
--   * bp_reports_services: labour vs parts, agreed vs suggested, per service and per technician (commission).
--   * sync: the new columns (bp_sync_cols), bp_me sync_rules 23.

alter table products add column if not exists kind text;
alter table products add column if not exists svc text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_kind_ok') then
    alter table products add constraint products_kind_ok check (kind is null or kind = 'service');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_svc_ok') then
    alter table products add constraint products_svc_ok check (svc is null or length(svc) <= 4000);
  end if;
end $$;
alter table sale_items add column if not exists svc_grp text;
alter table sale_items add column if not exists svc_tech text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sale_items_svc_ok') then
    alter table sale_items add constraint sale_items_svc_ok check ((svc_grp is null or length(svc_grp) <= 16) and (svc_tech is null or length(svc_tech) <= 60));
  end if;
end $$;
create index if not exists sale_items_svc_idx on sale_items(sale_id, svc_grp) where svc_grp is not null;

-- ============================================================================ rules (shared/services.mjs)
create or replace function bp_svc_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := case when jsonb_typeof(bp_sale_rules()->'services') = 'object' then bp_sale_rules()->'services' else '{}' end;
begin
  return jsonb_build_object(
    'on', coalesce((o->>'on')::boolean, true),
    'mode', case when o->>'mode' in ('range','open','tiers','fixed') then o->>'mode' else 'range' end,
    'below_min', case when o->>'below_min' in ('approval','block','allow') then o->>'below_min' else 'approval' end,
    'who', case when o->>'who' in ('all','price','owner') then o->>'who' else 'all' end,
    'note_req', coalesce((o->>'note_req')::boolean, false),
    'commission', case when jsonb_typeof(o->'commission') = 'number' and (o->>'commission')::numeric between 0 and 100 then (o->>'commission')::numeric else 0 end);
exception when others then
  return jsonb_build_object('on', true, 'mode', 'range', 'below_min', 'approval', 'who', 'all', 'note_req', false, 'commission', 0);
end $$;

-- a service's settings as sent -> the clean object kept in products.svc (same as cleanSvc)
create or replace function bp_svc_clean(s jsonb, price bigint, self uuid) returns jsonb language plpgsql stable set search_path = public as $$
declare m text; o jsonb; t jsonb; tiers jsonb := '[]'; parts jsonb := '[]'; pt jsonb; pid uuid; q int; ids uuid[] := '{}'; n text; pr products;
  mn numeric; mx numeric; v numeric;
begin
  if jsonb_typeof(s) = 'string' then s := (s #>> '{}')::jsonb; end if;
  if jsonb_typeof(s) is distinct from 'object' then perform bp_raise('INVALID_INPUT'); end if;
  m := s->>'mode';
  if m is null or m not in ('range','open','tiers','fixed') then perform bp_raise('INVALID_INPUT'); end if;
  o := jsonb_build_object('mode', m);
  if m = 'range' then
    mn := bp_num_or(s->>'min', 'SVC_RANGE_INVALID'); mx := bp_num_or(s->>'max', 'SVC_RANGE_INVALID');
    if mn is null or mx is null or mn <> trunc(mn) or mx <> trunc(mx) or mn < 0 or mx > 100000000 or mn > mx or price < mn or price > mx then
      perform bp_raise('SVC_RANGE_INVALID');
    end if;
    o := o || jsonb_build_object('min', mn::bigint, 'max', mx::bigint);
  end if;
  if m = 'tiers' then
    if jsonb_typeof(s->'tiers') is distinct from 'array' or jsonb_array_length(s->'tiers') not between 2 and 5 then perform bp_raise('SVC_TIERS_INVALID'); end if;
    for t in select value from jsonb_array_elements(s->'tiers') with ordinality order by ordinality loop
      n := left(trim(coalesce(t->>'n', '')), 30);
      v := bp_num_or(t->>'price', 'SVC_TIERS_INVALID');
      if n = '' or v is null or v <> trunc(v) or v < 0 or v > 100000000 then perform bp_raise('SVC_TIERS_INVALID'); end if;
      tiers := tiers || jsonb_build_object('n', n, 'price', v::bigint);
    end loop;
    o := o || jsonb_build_object('tiers', tiers);
  end if;
  v := case when jsonb_typeof(s->'minutes') = 'number' then (s->>'minutes')::numeric end;
  o := o || jsonb_build_object('minutes', case when v = trunc(v) and v between 0 and 100000 then v::int end);
  v := case when jsonb_typeof(s->'warranty') = 'number' then (s->>'warranty')::numeric end;
  o := o || jsonb_build_object('warranty', case when v = trunc(v) and v between 0 and 3650 then v::int end,
                               'ticket', coalesce((s->>'ticket')::boolean, false), 'swap', coalesce((s->>'swap')::boolean, true));
  if jsonb_typeof(s->'parts') = 'array' then
    if jsonb_array_length(s->'parts') > 20 then perform bp_raise('INVALID_INPUT'); end if;
    for pt in select value from jsonb_array_elements(s->'parts') with ordinality order by ordinality loop
      pid := bp_uuid_or_null(pt->>'id');
      v := bp_num_or(pt->>'qty', 'INVALID_INPUT');
      if pid is null or v is null or v <> trunc(v) or v < 1 or v > 999 or pid = any (ids) then perform bp_raise('INVALID_INPUT'); end if;
      select * into pr from products where id = pid and deleted_at is null;
      if pr.id is null or pr.kind = 'service' or coalesce(pr.is_parent, 0) = 1 or pr.id = self then perform bp_raise('SVC_PART_INVALID'); end if;
      ids := ids || pid;
      parts := parts || jsonb_build_object('id', pid, 'qty', v::int, 'req', coalesce((pt->>'req')::boolean, true));
    end loop;
  end if;
  return o || jsonb_build_object('parts', parts);
end $$;

-- is this labour price allowed? (same as svcPriceCheck) -> {ok} | {ok, short} | {ok: false, code}
create or replace function bp_svc_price_check(p products, price bigint, cfg jsonb, own boolean, editp boolean, note text)
returns jsonb language plpgsql stable set search_path = public as $$
declare s jsonb; m text; base bigint := coalesce(p.price, 0); may boolean;
begin
  begin s := p.svc::jsonb; exception when others then s := null; end;
  m := coalesce(s->>'mode', 'fixed');
  if price is null or price < 0 or price > 100000000 then return jsonb_build_object('ok', false, 'code', 'INVALID_PRICE'); end if;
  if own then return jsonb_build_object('ok', true); end if;
  may := cfg->>'who' = 'all' or (cfg->>'who' = 'price' and editp);
  if price <> base and not may then return jsonb_build_object('ok', false, 'code', 'SVC_PRICE_FORBIDDEN'); end if;
  if m = 'fixed' then
    return case when price = base or editp then jsonb_build_object('ok', true) else jsonb_build_object('ok', false, 'code', 'SVC_PRICE_FORBIDDEN') end;
  end if;
  if m = 'tiers' then
    return case when editp or exists (select 1 from jsonb_array_elements(coalesce(s->'tiers', '[]')) t where (t->>'price')::bigint = price)
                then jsonb_build_object('ok', true) else jsonb_build_object('ok', false, 'code', 'SVC_PRICE_INVALID') end;
  end if;
  if m = 'open' then
    if coalesce((cfg->>'note_req')::boolean, false) and nullif(trim(coalesce(note, '')), '') is null then
      return jsonb_build_object('ok', false, 'code', 'SVC_NOTE_REQUIRED');
    end if;
    return jsonb_build_object('ok', true);
  end if;
  if price > (s->>'max')::bigint then
    return case when editp then jsonb_build_object('ok', true) else jsonb_build_object('ok', false, 'code', 'SVC_ABOVE_MAX') end;
  end if;
  if price < (s->>'min')::bigint then
    if cfg->>'below_min' = 'allow' then return jsonb_build_object('ok', true); end if;
    if cfg->>'below_min' = 'block' then return jsonb_build_object('ok', false, 'code', 'SVC_BELOW_MIN'); end if;
    return jsonb_build_object('ok', true, 'short', (s->>'min')::bigint - price);
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ products:save (0042 + kind / svc)
create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := nullif(a->>'id','')::uuid; bc text := nullif(trim(coalesce(a->>'barcode','')),'');
  v_price bigint := round((a->>'price')::numeric); stk int := coalesce(round((a->>'stock')::numeric),0)::int;
  op text := nullif(a->>'operator', ''); lt text := nullif(a->>'label_type', ''); old products;
  k text; sv text; trk int;
begin
  perform bp_need('products', case when pid is null then 'add' else 'edit' end);
  if nullif(trim(coalesce(a->>'reason', '')), '') is not null then perform set_config('bp.reason', left(trim(a->>'reason'), 300), true); end if;
  if trim(coalesce(a->>'name','')) = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if v_price is null or v_price < 0 then perform bp_raise('INVALID_PRICE'); end if;
  if op is not null and op not in ('stc','mobily','zain','salam','lebara','virgin','friendi','redbull','other') then perform bp_raise('INVALID_INPUT'); end if;
  if lt is not null and lt not in ('price','barcode_price','full','barcode') then perform bp_raise('INVALID_INPUT'); end if;
  if pid is not null then select * into old from products where id = pid; end if;
  -- a parent product has no barcode of its own (each variant has one)
  if coalesce(old.is_parent, 0) = 1 then bc := null; end if;
  if old.id is null or bc is distinct from old.barcode then
    perform bp_dup_barcode_guard(bc, pid, coalesce((a->>'force_dup')::boolean, false));
  end if;
  -- 2.4: a service (labour, no stock) with its pricing method and linked parts
  k := case when a ? 'kind' then case when a->>'kind' = 'service' then 'service' end else old.kind end;
  sv := old.svc;
  trk := case when (a->>'track_stock')::boolean then 1 else 0 end;
  if k = 'service' then
    if (old.id is null or old.kind is distinct from 'service') and not (bp_svc_cfg()->>'on')::boolean then perform bp_raise('SERVICES_OFF'); end if;
    if coalesce(old.is_parent, 0) = 1 then perform bp_raise('INVALID_INPUT'); end if;
    if a ? 'svc' or old.id is null then sv := bp_svc_clean(a->'svc', v_price, pid)::text; end if;
    trk := 0; stk := 0;
  else sv := null;
  end if;
  if pid is not null then
    update products set name = trim(a->>'name'), category_id = nullif(a->>'category_id','')::uuid, barcode = bc, price = v_price,
      cost = case when bp_see_cost() then coalesce(round((a->>'cost')::numeric),0) else cost end,
      track_stock = case when is_parent = 1 then 0 else trk end,
      low_stock = coalesce(round((a->>'low_stock')::numeric),3), active = case when (a->>'active') = 'false' then 0 else 1 end,
      operator = case when a ? 'operator' then op else operator end,
      label_type = case when a ? 'label_type' then lt else label_type end,
      kind = k, svc = sv,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
  else
    pid := gen_random_uuid();
    insert into products(id,name,category_id,barcode,price,cost,track_stock,stock,low_stock,active,operator,label_type,kind,svc)
    values (pid, trim(a->>'name'), nullif(a->>'category_id','')::uuid, bc, v_price, coalesce(round((a->>'cost')::numeric),0),
      trk, 0, coalesce(round((a->>'low_stock')::numeric),3),
      case when (a->>'active') = 'false' then 0 else 1 end, op, lt, k, sv);
    if stk <> 0 then insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, stk, 'opening'); end if;
  end if;
  perform set_config('bp.reason', '', true);
  return to_jsonb(pid);
end $$;

-- ============================================================================ sales:create (0030 + services)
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
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, cn.id,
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
                                                      'repair', case when rp.id is not null then bp_repair_label(rp.device_code, rp.repair_no) end)));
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

-- ============================================================================ the sale as JSON (0030 + each item's product kind,
-- so a receipt shows a service's parts under its labour)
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
       'current', bp_sale_current(s.id))
  from sales s where s.id = sid
$$;

-- ============================================================================ reports:services (electron/services.js)
create or replace function bp_reports_services(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost(); f text := a->>'from'; t text := a->>'to'; t2 text;
  cfg jsonb := bp_svc_cfg(); lab jsonb; pts jsonb; lab_rev bigint; lab_n bigint; v_base bigint; prev bigint; pprof bigint; below int; rows_ jsonb; techs jsonb;
begin
  if f is null or t is null then perform bp_raise('RANGE_REQUIRED'); end if;
  t2 := bp_add_days(t, 1);
  -- labour lines (service products) and the parts sold with them, per sale and group
  select coalesce(jsonb_agg(jsonb_build_object('sale_id', i.sale_id, 'grp', i.svc_grp, 'product_id', i.product_id, 'name', i.name, 'qty', i.qty,
           'line_total', i.line_total, 'tech', i.svc_tech, 'base', pr.price, 'svc', pr.svc)), '[]') into lab
    from sale_items i join sales s on s.id = i.sale_id join products pr on pr.id = i.product_id
    where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and pr.kind = 'service' and s.sold_at >= f and s.sold_at < t2;
  select coalesce(jsonb_agg(jsonb_build_object('sale_id', x.sale_id, 'grp', x.svc_grp, 'revenue', x.rev, 'profit', x.prof)), '[]') into pts from (
    select i.sale_id, i.svc_grp, sum(i.line_total) rev, sum(i.line_total - i.cost * i.qty) prof
    from sale_items i join sales s on s.id = i.sale_id left join products pr on pr.id = i.product_id
    where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.svc_grp is not null and coalesce(pr.kind, '') <> 'service'
      and s.sold_at >= f and s.sold_at < t2
    group by i.sale_id, i.svc_grp) x;
  with l as (select * from jsonb_to_recordset(lab) as l(sale_id uuid, grp text, product_id uuid, name text, qty int, line_total bigint, tech text, base bigint, svc text))
  select coalesce(sum(line_total), 0), coalesce(sum(qty), 0), coalesce(sum(base * qty), 0) into lab_rev, lab_n, v_base from l;
  with l as (select * from jsonb_to_recordset(lab) as l(sale_id uuid, grp text)),
       p as (select * from jsonb_to_recordset(pts) as p(sale_id uuid, grp text, revenue bigint, profit bigint))
  select coalesce(sum(p.revenue), 0), coalesce(sum(p.profit), 0) into prev, pprof
    from p where exists (select 1 from l where l.sale_id = p.sale_id and l.grp = p.grp);
  select count(*) into below from approvals
   where kind = 'discount' and status = 'used' and deleted_at is null and coalesce((details->>'svc')::boolean, false)
     and created_at >= f::date and created_at < t2::date;
  with l as (select * from jsonb_to_recordset(lab) as l(sale_id uuid, grp text, product_id uuid, name text, qty int, line_total bigint, tech text, base bigint, svc text)),
       p as (select * from jsonb_to_recordset(pts) as p(sale_id uuid, grp text, revenue bigint, profit bigint)),
       g as (select l.product_id, min(l.name) nm, sum(l.qty) cnt, sum(l.line_total) labour, min(l.base) base, min(l.svc)::jsonb sv,
                    coalesce(sum(p.revenue), 0) parts, coalesce(sum(p.profit), 0) pprofit
             from l left join p on p.sale_id = l.sale_id and p.grp = l.grp group by l.product_id)
  select coalesce(jsonb_agg(jsonb_build_object('id', g.product_id, 'name', g.nm, 'count', g.cnt, 'labour', g.labour,
      'avg_labour', round(g.labour::numeric / nullif(g.cnt, 0)), 'mode', coalesce(g.sv->>'mode', 'fixed'),
      'span', case coalesce(g.sv->>'mode', 'fixed')
                when 'range' then jsonb_build_object('lo', (g.sv->>'min')::bigint, 'hi', (g.sv->>'max')::bigint)
                when 'fixed' then jsonb_build_object('lo', g.base, 'hi', g.base)
                when 'tiers' then (select jsonb_build_object('lo', min((e->>'price')::bigint), 'hi', max((e->>'price')::bigint)) from jsonb_array_elements(g.sv->'tiers') e)
              end,
      'parts', g.parts, 'parts_profit', case when sc then g.pprofit end,
      'top_tech', (select l2.tech from l l2 where l2.product_id = g.product_id and l2.tech is not null group by l2.tech order by sum(l2.qty) desc, l2.tech limit 1))
      order by g.labour desc), '[]') into rows_ from g;
  with l as (select * from jsonb_to_recordset(lab) as l(qty int, line_total bigint, tech text))
  select coalesce(jsonb_agg(jsonb_build_object('name', tech, 'count', n, 'labour', lab_,
           'commission', round(lab_ * (cfg->>'commission')::numeric / 100)) order by lab_ desc), '[]') into techs
    from (select tech, sum(qty) n, sum(line_total) lab_ from l where tech is not null group by tech) q;
  return jsonb_build_object('labour', jsonb_build_object('revenue', lab_rev, 'count', lab_n),
    'parts', jsonb_build_object('revenue', prev, 'profit', case when sc then pprof end),
    'below_min', below, 'agreed_pct', case when v_base > 0 then round((lab_rev - v_base)::numeric * 1000 / v_base) / 10 else 0 end,
    'commission', (cfg->>'commission')::numeric, 'rows', rows_, 'techs', techs);
end $$;

-- ============================================================================ sync: the new columns, sync_rules 23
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

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_save(jsonb)','bp_sales_create(jsonb)','bp_reports_services(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_svc_cfg()','bp_svc_clean(jsonb, bigint, uuid)','bp_svc_price_check(products, bigint, jsonb, boolean, boolean, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
