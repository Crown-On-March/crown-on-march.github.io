const e=`-- 2.6 internal sale notes (shared/salenotes.mjs, PC migrateSaleNotes). Apply after 0058, and after 0059 / 0060 when
-- they ship in the same batch (contact card, repair save fix): this one patches bp_sync_cols / bp_me in place.
--   * sale_items.line_note: an optional note on a sale line (for services first: the device, its state, the deal).
--     INTERNAL ONLY: shown in the app (sale details, sales history and its search, exports), never printed. The public
--     invoice link (bp_invoice_public) lists fixed item fields and never had it; the service's note no longer goes into
--     sales.note either.
--   * Settings › Products › Sale notes in sales_rules.salenotes {on, scope, cats, method, req, dev, ticket, max, presets}
--     (checked by checkSaleNotes on the screens and the PC). The server keeps on / req / max (bp_salenotes_cfg).
--   * bp_sales_create: items[].lineNote (or the older svcNote) -> sale_items.line_note; req 'all' / 'open' on services.
--   * bp_sales_rows: line_notes for the history list, the search looks in the notes too.
--   * sync: sale_items.line_note (bp_sync_cols), bp_me sync_rules 27.

alter table sale_items add column if not exists line_note text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sale_items_line_note_ok') then
    alter table sale_items add constraint sale_items_line_note_ok check (line_note is null or length(line_note) <= 500);
  end if;
end $$;

-- ============================================================================ settings (saleNotesSettings)
create or replace function bp_salenotes_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := case when jsonb_typeof(bp_sale_rules()->'salenotes') = 'object' then bp_sale_rules()->'salenotes' else '{}' end;
  legacy text := case when coalesce((bp_sale_rules()->'services'->>'note_req')::boolean, false) then 'open' else 'none' end;
begin
  return jsonb_build_object(
    'on', coalesce((o->>'on')::boolean, true),
    'req', case when o->>'req' in ('none','open','all') then o->>'req' else legacy end,
    'max', case when jsonb_typeof(o->'max') = 'number' and (o->>'max')::numeric between 50 and 500 and (o->>'max')::numeric = trunc((o->>'max')::numeric) then (o->>'max')::int else 200 end);
exception when others then
  return jsonb_build_object('on', true, 'req', 'none', 'max', 200);
end $$;

-- an item as sent -> its note as kept (cleanNote): one line, trimmed, capped; null when notes are off or empty
create or replace function bp_note_clean(it jsonb, nc jsonb) returns text language sql immutable set search_path = public as $$
  select case when coalesce((nc->>'on')::boolean, true) then
    left(nullif(trim(regexp_replace(coalesce(it->>'lineNote', it->>'svcNote', ''), '\\s+', ' ', 'g')), ''), least(coalesce((nc->>'max')::int, 200), 500)) end
$$;

-- ============================================================================ sales:create (0057 + line notes)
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
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    if not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm, 'grp', pg, 'note', bp_note_clean(it, nc));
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
          left(nullif(concat_ws(' · ', tnote, nullif(trim(coalesce(a->>'note', '')), '')), ''), 1000), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, coalesce(cn.id, case when camt > 0 and co.id is not null then co.id end),
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at, svc_grp, svc_tech, line_note)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts, it->>'grp', it->>'tech', it->>'note');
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


-- ============================================================================ sales history rows (0010 + line notes, search in notes)
create or replace function bp_sales_rows(f text, t text, q text, st text, seller uuid, own uuid, show_cost boolean, lim int) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'sold_at' desc, x->>'id'), '[]') from (
    select (to_jsonb(s) - 'sync_xid' - 'customer_phone' - case when show_cost then 'x' else 'cost_total' end)
      || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
        'summary', (select string_agg(i.name, '، ' order by i.created_at, i.id) from sale_items i where i.sale_id = s.id),
        'item_count', (select sum(i.qty) from sale_items i where i.sale_id = s.id),
        'line_notes', (select string_agg(i.name || ': ' || i.line_note, ' | ' order by i.created_at, i.id) from sale_items i
                        where i.sale_id = s.id and i.line_note is not null and i.deleted_at is null),
        'seller_name', (select display_name from profiles where user_id = s.created_by),
        'edited', exists (select 1 from sale_edits e where e.sale_id = s.id and e.deleted_at is null),
        'returned_total', adj.cn, 'net_total', s.total - adj.cn + adj.dn) as x
    from sales s
    cross join lateral (select coalesce(sum(total) filter (where doc_type = 'CN' and purpose in ('return','edit')), 0)::bigint cn,
                               coalesce(sum(total) filter (where doc_type = 'DN'), 0)::bigint dn
                          from adjustments d where d.sale_id = s.id and d.deleted_at is null) adj
    where s.deleted_at is null
      and (f = '' or s.sold_at >= f) and (t = '' or s.sold_at < bp_add_days(t, 1))
      and (st = '' or s.status = st)
      and (seller is null or s.created_by = seller)
      and (own is null or s.created_by = own)
      and (q = '' or (s.device_code || '-' || s.invoice_no) ilike '%' || q || '%' or s.invoice_no::text like '%' || q || '%'
           or s.customer_name ilike '%' || q || '%'
           or exists (select 1 from sale_items i where i.sale_id = s.id and (i.name ilike '%' || q || '%' or i.line_note ilike '%' || q || '%')))
    order by s.sold_at desc limit lim) z
$$;


-- ============================================================================ sync: sale_items.line_note, sync_rules 27
-- Patched in place (not copied) so this file keeps whatever 0059 / 0060 (other 2.6 items of the same batch) added to
-- bp_sync_cols and bp_me: line_note joins the sale_items columns, bp_me reports sync_rules 27.
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''line_note''' in d) = 0 then
    d := regexp_replace(d, '(when ''sale_items''\\s+then array\\[[^\\]]*)\\]', '\\1,''line_note'']');
    if position('''line_note''' in d) = 0 then raise exception 'bp_sync_cols: the sale_items list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 27');
  execute d;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_sales_create(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_salenotes_cfg()', 'bp_note_clean(jsonb, jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
