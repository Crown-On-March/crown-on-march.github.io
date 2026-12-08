const e=`-- 2.8 (Crown On March POS): a discount per item, inside F4 (F4 asks: the whole invoice or selected items).
--   * sale_items.list_price: the catalogue price of a line sold under it (null = no line discount). price stays what the
--     customer paid for one, so returns, reports, vaults and the advisor need no change.
--   * bp_sales_create (0061 + items[].listPrice): a line discount needs pos.edit (not edit_price); max_discount_pct and the
--     owner's approval apply to the invoice discount + the line discounts against the catalogue total.
--   * sync: sale_items.list_price (bp_sync_cols), bp_me sync_rules 28.
-- Paste in the Supabase SQL Editor after 0061 and 0062 (it is safe to run twice). It keeps 0062's repair deposit.

alter table sale_items add column if not exists list_price bigint;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sale_items_list_price_ok') then
    alter table sale_items add constraint sale_items_list_price_ok check (list_price is null or list_price >= 0);
  end if;
end $$;

-- ============================================================================ sales:create (0061 + line discounts)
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
  scfg jsonb := bp_svc_cfg(); g text; pg text; grps text[] := '{}'; short bigint := 0; chk jsonb;
  nc jsonb := bp_salenotes_cfg(); ln text;
  sappr uuid := bp_uuid_or_null(a->>'svcApprovalId');
  -- 2.5 customer special orders (shared/custorders.mjs)
  co customer_orders; co_used boolean := false; co_held bigint;
  -- 2.8 line discounts (F4 › selected items): the catalogue price kept in list_price, the total under the same limit
  lp bigint; ldisc bigint := 0;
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
    pg := null;
    if jsonb_typeof(it->'svcOf') is not null and jsonb_typeof(it->'svcOf') <> 'null' then
      if p.id is null or p.kind = 'service' or coalesce(p.is_parent, 0) = 1 then perform bp_raise('SVC_PART_INVALID'); end if;
      pg := it->>'svcOf';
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
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm, 'grp', pg, 'note', bp_note_clean(it, nc), 'lp', lp);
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
  -- 2.8: the limit is on every discount of the sale (invoice + lines) against the catalogue prices
  if r <> 'owner' and (disc > 0 or ldisc > 0) then
    if not bp_can('pos', 'edit') then
      disc := 0; -- no discount right: ignored, as 1.2 did for staff
    else
      pct := bp_lim_int('max_discount_pct');
      if (disc + ldisc) * 100 > (sub + ldisc) * pct then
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
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, coalesce(cn.id, case when camt > 0 and co.id is not null then co.id end),
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at, svc_grp, svc_tech, line_note, list_price)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts, it->>'grp', it->>'tech', it->>'note', nullif(it->>'lp', '')::bigint);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc, 'line_discount', nullif(ldisc, 0),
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

-- ============================================================================ sync: sale_items.list_price, sync_rules 28
-- Patched in place (like 0061) so whatever other migrations of the batch added to bp_sync_cols / bp_me stays.
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''list_price''' in d) = 0 then
    d := regexp_replace(d, '(when ''sale_items''\\s+then array\\[[^\\]]*)\\]', '\\1,''list_price'']');
    if position('''list_price''' in d) = 0 then raise exception 'bp_sync_cols: the sale_items list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 28');
  execute d;
end $$;


-- ============================================================================ the repair deposit again (0062)
-- bp_sales_create above is a full copy of 0061's, so the repair deposit patch 0062 put in place is put back here
-- (same text, skipped when already there): a ticket's held deposit comes off its delivery invoice.
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('bp_repair_held' in d) = 0 then
    n := replace(d, '  -- 1.4 cash screen: the cash handed over',
      '  -- 2.6 (0062): the deposit held on a repair ticket is taken off its delivery invoice (credit_ref = the ticket)' || chr(10) ||
      '  if co.id is null and rp.id is not null and bp_repair_held(rp.history) > 0 then' || chr(10) ||
      '    if camt > 0 then perform bp_raise(''CREDIT_INSUFFICIENT''); end if; -- one credit per sale' || chr(10) ||
      '    camt := least(bp_repair_held(rp.history), tot);' || chr(10) ||
      '  end if;' || chr(10) ||
      '  -- 1.4 cash screen: the cash handed over');
    if n = d then raise exception 'bp_sales_create: the cash screen step was not found'; end if;
    d := n;
    n := replace(d, 'case when camt > 0 and co.id is not null then co.id end)',
                    'case when camt > 0 and co.id is not null then co.id end, case when camt > 0 and rp.id is not null then rp.id end)');
    if n = d then raise exception 'bp_sales_create: the credit_ref value was not found'; end if;
    d := n;
    n := replace(d, 'where id = rp.id;', 'where id = rp.id;' || chr(10) || '    perform bp_repair_after_sale(rp.id, sid);');
    if n = d then raise exception 'bp_sales_create: the delivered step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ grants
do $$ begin
  execute 'revoke all on function bp_sales_create(jsonb) from public, anon';
  execute 'grant execute on function bp_sales_create(jsonb) to authenticated';
end $$;
`;export{e as default};
