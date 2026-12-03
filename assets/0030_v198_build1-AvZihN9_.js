const e=`-- 0030: Board Phone POS 1.9.8 "Build 1" — the sale rules (previews b5, b6, b8; mirror of shared/sale-rules.mjs and
-- electron/repo.js createSale):
--   * sales.review_ask: whether the "rate your experience" request was included (b6); null on older sales.
--   * bp_sale_rules(): the synced setting sales_rules. A missing key keeps the 1.9.7 behaviour; this migration writes
--     the approved values once in 0038_v198_rules_on.sql (applied with the release, not by the tests).
--   * bp_sales_create: customer name / mobile required (b5), the review answer (b6), Tamara as a transfer with a fee
--     line priced from the rules (b8), the customer's mobile kept on the sale and the customer saved to contacts.
--   * bp_contact_ensure / bp_contacts_by_phone: one contact per number (b4, b5); a supplier who buys gets the client
--     category, a client who supplies gets the supplier category.
--   * bp_purchases_create: supplier name / mobile required (b4), the mobile kept, a new supplier saved to contacts.
--   * bp_dupes_merge_contacts / bp_dupes_merge_products: merging duplicates (b3).
--   * bp_setting_check: sales_rules values checked.
alter table sales add column if not exists review_ask int;
alter table purchases add column if not exists supplier_phone text;

create or replace function bp_sale_rules() returns jsonb language sql stable set search_path = public as $$
  select coalesce((select case when value ~ '^\\s*\\{' then value::jsonb end from settings where key = 'sales_rules'), '{}'::jsonb)
$$;

-- one contact per mobile: a known number gets the category; a new one is added. sys: 'client' | 'supplier'
create or replace function bp_contact_ensure(nm text, ph text, sys_ text) returns uuid
language plpgsql security definer set search_path = public as $$
declare c contacts; cat uuid := (select id from contact_cats where sys = sys_ and deleted_at is null limit 1); k text := bp_phone_key(ph); nid uuid;
begin
  if ph is not null and length(k) >= 3 then
    select * into c from contacts where deleted_at is null and (bp_phone_key(phone) = k or bp_phone_key(phone2) = k) order by created_at limit 1 for update;
    if c.id is not null then
      if cat is not null and not (bp_json_arr(c.cats) ? cat::text) then
        update contacts set cats = (bp_json_arr(cats) || to_jsonb(cat::text))::text, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = c.id;
      end if;
      return c.id;
    end if;
  end if;
  if nullif(trim(coalesce(nm, '')), '') is null then return null; end if;
  nid := gen_random_uuid();
  insert into contacts(id, name, phone, cats, created_by, created_at, updated_at)
  values (nid, left(trim(nm), 80), ph, coalesce(jsonb_build_array(cat::text), bp_contact_cats_check('[]'))::text, auth.uid(), now(), now());
  return nid;
end $$;

-- the cart and the purchase form fill the name from the mobile number
create or replace function bp_contacts_by_phone(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k text := bp_phone_key(a->>'phone'); c contacts; n int; la text;
begin
  if not (bp_can('customers', 'view') or bp_can('pos', 'add') or bp_can('purchases', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  if length(k) < 9 then return null; end if;
  select * into c from contacts where deleted_at is null and (bp_phone_key(phone) = k or bp_phone_key(phone2) = k) order by created_at limit 1;
  if c.id is null then return null; end if;
  select count(*), max(sold_at)::text into n, la from sales
   where deleted_at is null and status <> 'void' and (customer_name = c.name or bp_phone_key(customer_phone) = k);
  return jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'cats', bp_json_arr(c.cats), 'visits', n, 'last_at', la);
end $$;


-- sales_rules joins the checked settings (the same rules as shared/sale-rules.mjs checkSaleRules)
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
end $$;

create or replace function bp_setting_check(k text, v text) returns text language plpgsql immutable set search_path = public as $$
declare j jsonb; m record;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules', 'device_types', 'vault_rules', 'invoice_send', 'repair_settings') then
    if v is null or length(v) > 8000 then perform bp_raise('TEMPLATE_INVALID'); end if;
    begin j := v::jsonb; exception when others then perform bp_raise('TEMPLATE_INVALID'); end;
    if jsonb_typeof(j) <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_template' then -- ZATCA: the QR code is always printed
      j := j || jsonb_build_object('show', (case when jsonb_typeof(j->'show') = 'object' then j->'show' else '{}' end) || '{"qr":true}');
    end if;
    if k = 'attendance_settings' then
      if (j ? 'auto_out_after_min' and (jsonb_typeof(j->'auto_out_after_min') <> 'number' or (j->>'auto_out_after_min')::numeric not between 0 and 720))
         or (j ? 'geofence_radius_m' and (jsonb_typeof(j->'geofence_radius_m') <> 'number' or (j->>'geofence_radius_m')::numeric not between 10 and 5000))
         or (j ? 'auto_out_time' and coalesce(j->>'auto_out_time', '') not in ('shift_end', 'last_activity'))
         or (j ? 'web_limit' and coalesce(j->>'web_limit', '') not in ('location', 'none', 'wifi'))
         or (j ? 'edit_roles' and jsonb_typeof(j->'edit_roles') <> 'array') then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'device_types' and jsonb_typeof(j->'types') <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'sales_rules' then perform bp_sales_rules_check(j); end if; -- 1.9.8
    if k = 'vault_rules' and jsonb_typeof(coalesce(j->'rules', '[]')) <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_send' then
      -- links are https only; the link validity is 1 day to 5 years
      if coalesce(j->>'maps_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'maps_url', '')) > 400
         or coalesce(j->>'review_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'review_url', '')) > 400
         or coalesce(j->>'base_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'base_url', '')) > 200
         or (j ? 'link_days' and (jsonb_typeof(j->'link_days') <> 'number' or (j->>'link_days')::numeric not between 1 and 1825)) then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'repair_settings' then
      -- 1.9.7: the same rules as shared/repairs.mjs checkRepairSettings
      if (j ? 'warranty_days' and (jsonb_typeof(j->'warranty_days') <> 'number' or (j->>'warranty_days')::numeric not between 0 and 730
                                    or (j->>'warranty_days')::numeric <> round((j->>'warranty_days')::numeric)))
         or (j ? 'old_days' and (jsonb_typeof(j->'old_days') <> 'number' or (j->>'old_days')::numeric not between 1 and 60
                                 or (j->>'old_days')::numeric <> round((j->>'old_days')::numeric)))
         or (j ? 'terms' and (jsonb_typeof(j->'terms') <> 'string' or length(j->>'terms') > 1500))
         or exists (select 1 from unnest(array['track_link','ask_whatsapp','require_phone','ask_passcode','ask_serial','ask_condition','show_receipt','show_tech']) x
                     where j ? x and jsonb_typeof(j->x) <> 'boolean')
         or (j ? 'notify' and jsonb_typeof(j->'notify') <> 'object')
         or (j ? 'messages' and jsonb_typeof(j->'messages') <> 'object') then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
      if jsonb_typeof(j->'messages') = 'object' then
        for m in select key, value from jsonb_each(j->'messages') loop
          if m.key not in ('booked','received','waiting','repairing','ready','delivered','cancelled')
             or jsonb_typeof(m.value) <> 'string' or length(m.value #>> '{}') > 600 then
            perform bp_raise('TEMPLATE_INVALID');
          end if;
        end loop;
      end if;
    end if;
    return j::text;
  elsif k = 'invoice_logo' then
    v := coalesce(v, '');
    if v = '' then return ''; end if;
    if length(v) > 120000 then perform bp_raise('LOGO_TOO_LARGE'); end if;
    if v !~ '^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$' then perform bp_raise('TEMPLATE_INVALID'); end if;
    return v;
  end if;
  return v;
end $$;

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
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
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
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    if not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm);
  end loop;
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
          nullif(concat_ws(' · ', tnote, nullif(trim(coalesce(a->>'note', '')), '')), ''), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, cn.id,
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc,
                                                      'card_last4', card->>'last4', 'credit', nullif(camt, 0),
                                                      'cash_received', crec, 'change', cchg, 'card_part', nullif(cpart, 0),
                                                      'credit_label', case when cn.id is not null then bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no) end,
                                                      'approval_id', appr,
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

-- 1.9.8 (b4): purchase invoices with the supplier's mobile
create or replace function bp_purchases_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_can_purchase();
  pid uuid := coalesce(nullif(a->>'id','')::uuid, gen_random_uuid());
  it jsonb; p products; prod uuid; iid uuid; q int; uc bigint; sp bigint; nm text; bc text; isnew int;
  tot bigint := 0; cnt int := 0; qt int := 0; no int; cat uuid; eid uuid; pm text := coalesce(nullif(a->>'paymentMethod',''), 'cash');
  dt text; ph jsonb; n int := 0; ts timestamptz; prices jsonb := '[]';
  sr jsonb := bp_sale_rules(); sname text := nullif(trim(coalesce(a->>'supplier', '')), ''); sphone text; -- 1.9.8 (b4)
begin
  if exists (select 1 from purchases where id = pid) then -- idempotent retry
    if r <> 'owner' and not exists (select 1 from purchases where id = pid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
    return bp_purchase_json(pid);
  end if;
  if jsonb_typeof(a->'items') is distinct from 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_PURCHASE'); end if;
  if pm not in ('cash','card','transfer','credit') then perform bp_raise('INVALID_PAYMENT'); end if;
  if a ? 'photos' and jsonb_typeof(a->'photos') not in ('array', 'null') then perform bp_raise('INVALID_PHOTO'); end if;
  ph := coalesce((select jsonb_agg(distinct x) from jsonb_array_elements_text(case when jsonb_typeof(a->'photos') = 'array' then a->'photos' else '[]' end) x), '[]');
  if exists (select 1 from jsonb_array_elements_text(ph) x where x !~ ('^sb:purchases/' || pid::text || '/[^/]+$')) then
    perform bp_raise('INVALID_PHOTO');
  end if;
  -- 1.9.8 (b4): the supplier's name and mobile, and the contacts book
  sphone := bp_phone_clean(a->>'supplierPhone');
  if coalesce((sr->>'sup_name_req')::boolean, false) and sname is null then perform bp_raise('SUPPLIER_REQUIRED'); end if;
  if coalesce((sr->>'sup_phone_req')::boolean, false) and sphone is null then perform bp_raise('SUPPLIER_PHONE_REQUIRED'); end if;
  if sphone is not null and length(regexp_replace(sphone, '\\D', '', 'g')) < 9 then perform bp_raise('INVALID_PHONE'); end if;
  if coalesce((sr->>'save_supplier')::boolean, false) and (sname is not null or sphone is not null) then
    perform bp_contact_ensure(sname, sphone, 'supplier');
  end if;
  dt := case when coalesce(a->>'date','') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (a->>'date') || ' ' || substr(bp_now_local(), 12) else bp_now_local() end;
  update invoice_counters set next_no = next_no + 1 where device_code = 'PW' returning next_no - 1 into no;
  insert into purchases(id, device_code, purchase_no, supplier, supplier_phone, supplier_invoice, purchased_at, payment_method, photos, note, created_by)
  values (pid, 'W', no, sname, sphone, nullif(trim(a->>'supplierInvoice'),''), dt, pm, ph,
          nullif(trim(a->>'note'),''), auth.uid());

  for it in select value from jsonb_array_elements(a->'items') with ordinality order by ordinality loop
    q := round((it->>'qty')::numeric); uc := round(nullif(it->>'unitCost','')::numeric); sp := round(nullif(it->>'salePrice','')::numeric);
    if q is null or q <= 0 then perform bp_raise('INVALID_QTY'); end if;
    if uc is null or uc < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if sp is not null and sp < 0 then perform bp_raise('INVALID_PRICE'); end if;
    bc := nullif(trim(coalesce(it->>'barcode','')),''); nm := trim(coalesce(it->>'name','')); isnew := 0; p := null;
    if nullif(it->>'productId','') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
    elsif bc is not null then
      select * into p from products where barcode = bc and deleted_at is null order by active desc limit 1;
    end if;
    if p.id is null then
      if nm = '' then perform bp_raise('NAME_REQUIRED'); end if;
      prod := gen_random_uuid(); isnew := 1;
      insert into products(id, name, category_id, barcode, price, cost, track_stock, stock, low_stock, active)
      values (prod, nm, nullif(it->>'categoryId','')::uuid, bc, coalesce(sp, uc), uc, 1, 0, 3, 1);
      prices := prices || jsonb_build_object('product', prod, 'new', true, 'cost', uc, 'price', coalesce(sp, uc));
    else
      prod := p.id; nm := p.name;
      if r = 'staff' then sp := null; end if; -- staff never change a catalogue product's sale price
      update products set cost = uc, price = coalesce(sp, price), track_stock = 1,
             barcode = coalesce(barcode, bc), active = 1, updated_at = now()
       where id = prod;
      if uc is distinct from p.cost or coalesce(sp, p.price) is distinct from p.price then
        prices := prices || jsonb_build_object('product', prod, 'old_cost', p.cost, 'cost', uc, 'old_price', p.price, 'price', coalesce(sp, p.price));
      end if;
    end if;
    -- entry order: line n is stamped now() + n ms (bp_purchase_json orders by created_at, id)
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    iid := gen_random_uuid();
    insert into purchase_items(id, purchase_id, product_id, name, barcode, qty, unit_cost, sale_price, line_total, is_new, created_at, updated_at)
    values (iid, pid, prod, nm, bc, q, uc, sp, q * uc, isnew, ts, ts);
    insert into stock_moves(id, product_id, change, reason, ref_id) values (bp_uuid5(iid::text || ':in'), prod, q, 'purchase', pid);
    tot := tot + q * uc; cnt := cnt + 1; qt := qt + q;
  end loop;

  if coalesce((a->>'recordExpense')::boolean, true) and tot > 0 then
    select id into cat from expense_categories where kind = 'stock' and deleted_at is null order by created_at limit 1;
    if cat is null then
      cat := gen_random_uuid();
      insert into expense_categories(id, name_ar, name_en, kind, color) values (cat, 'شراء بضاعة', 'Stock purchases', 'stock', '#5B3CC4');
    end if;
    eid := bp_uuid5(pid::text || ':expense');
    insert into expenses(id, category_id, amount, description, payment_method, attachment, spent_at, created_by)
    values (eid, cat, tot,
            bp_purchase_label('W', no) || coalesce(' · ' || nullif(trim(a->>'supplier'),''), '') || coalesce(' · #' || nullif(trim(a->>'supplierInvoice'),''), ''),
            case when pm = 'credit' then 'transfer' else pm end,
            (select x from jsonb_array_elements_text(a->'photos') x where ph ? x limit 1), dt, auth.uid());
  end if;
  update purchases set total = tot, item_count = cnt, qty_total = qt, expense_id = eid where id = pid;
  insert into audit_log(user_id, action, detail) values (auth.uid(), 'purchase_create', jsonb_build_object('id', pid, 'total', tot, 'prices', prices));
  return bp_purchase_json(pid);
end $$;

-- 1.9.8 (b5): the customer's mobile is shown to staff who see customers and to the seller
create or replace function bp_sale_json(sid uuid, show_cost boolean) returns jsonb
language sql stable security definer set search_path = public as $$
  select (to_jsonb(s) - 'sync_xid' - case when show_cost then 'x' else 'cost_total' end
          -- 1.9.8 (b5): the mobile for those who see customers, and for the seller of the invoice (to send it)
          - case when bp_can('customers', 'view') or s.created_by = auth.uid() then 'x' else 'customer_phone' end)
    || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
       'items', coalesce((select jsonb_agg((to_jsonb(i) - 'sync_xid' - case when show_cost then 'x' else 'cost' end) order by i.created_at, i.id)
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

-- ============================================================================ 1.9.8 (b3): merging duplicates
-- (the screens find them with shared/dupes.mjs; mirror of electron/dupes.js). Invoices keep what they were issued with.
create or replace function bp_dupes_merge_contacts(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare keep_ uuid := bp_uuid_or_null(a->>'keep'); drop_ uuid[]; k contacts; n int; f jsonb := coalesce(a->'fields', '{}'); nm text; cats_ jsonb; names text;
begin
  perform bp_need('customers', 'delete');
  select array_agg(distinct x) into drop_ from (select bp_uuid_or_null(e) x from jsonb_array_elements_text(case when jsonb_typeof(a->'drop') = 'array' then a->'drop' else '[]' end) e) q where x is distinct from keep_;
  if keep_ is null or drop_ is null or array_position(drop_, null) is not null or cardinality(drop_) > 20 then perform bp_raise('INVALID_INPUT'); end if;
  select * into k from contacts where id = keep_ and deleted_at is null for update;
  select count(*) into n from contacts where id = any (drop_) and deleted_at is null;
  if k.id is null or n <> cardinality(drop_) then perform bp_raise('NOT_FOUND'); end if;
  nm := case when f ? 'name' then nullif(trim(f->>'name'), '') else k.name end;
  nm := coalesce(nm, k.name);
  if length(nm) > 80 then perform bp_raise('NAME_TOO_LONG'); end if;
  select coalesce(jsonb_agg(distinct c), '[]') into cats_ from contacts x, jsonb_array_elements_text(bp_json_arr(x.cats)) c where x.id = keep_ or x.id = any (drop_);
  select string_agg(name, '، ' order by created_at) into names from contacts where id = any (drop_);
  update contacts set name = nm,
    phone = case when f ? 'phone' then bp_phone_clean(f->>'phone') else phone end,
    phone2 = case when f ? 'phone2' then bp_phone_clean(f->>'phone2') else phone2 end,
    company = case when f ? 'company' then nullif(trim(f->>'company'), '') else company end,
    note = left(concat_ws(E'\\n', case when f ? 'note' then nullif(trim(f->>'note'), '') else note end, 'دُمج معه: ' || names), 500),
    cats = cats_::text, updated_at = greatest(now(), updated_at + interval '1 millisecond')
  where id = keep_;
  update contacts set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = any (drop_);
  update repairs set contact_id = keep_, updated_at = greatest(now(), updated_at + interval '1 millisecond') where contact_id = any (drop_);
  perform bp_log('contact.merge', 'merge', 'contact', keep_::text, nm, jsonb_build_object('merged', names, 'count', cardinality(drop_)));
  return jsonb_build_object('id', keep_, 'merged', cardinality(drop_));
end $$;

create or replace function bp_dupes_merge_products(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare keep_ uuid := bp_uuid_or_null(a->>'keep'); drop_ uuid[]; k products; p products; n int; moved int := 0; bc text; names text;
begin
  perform bp_need('products', 'delete');
  select array_agg(distinct x) into drop_ from (select bp_uuid_or_null(e) x from jsonb_array_elements_text(case when jsonb_typeof(a->'drop') = 'array' then a->'drop' else '[]' end) e) q where x is distinct from keep_;
  if keep_ is null or drop_ is null or array_position(drop_, null) is not null or cardinality(drop_) > 20 then perform bp_raise('INVALID_INPUT'); end if;
  select * into k from products where id = keep_ and deleted_at is null for update;
  select count(*) into n from products where id = any (drop_) and deleted_at is null;
  if k.id is null or n <> cardinality(drop_) then perform bp_raise('NOT_FOUND'); end if;
  bc := k.barcode;
  for p in select * from products where id = any (drop_) order by created_at for update loop
    if p.track_stock = 1 and coalesce(p.stock, 0) <> 0 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), p.id, -p.stock, 'merge', keep_);
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), keep_, p.stock, 'merge', p.id);
      moved := moved + p.stock;
    end if;
    if bc is null and p.barcode is not null then bc := p.barcode; end if;
    update products set deleted_at = now(), barcode = null, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
  end loop;
  select string_agg(name, '، ' order by created_at) into names from products where id = any (drop_);
  update products set barcode = bc, track_stock = case when moved <> 0 then 1 else track_stock end, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = keep_;
  perform bp_log('product.merge', 'merge', 'product', keep_::text, k.name, jsonb_build_object('merged', names, 'stock', moved));
  return jsonb_build_object('id', keep_, 'merged', cardinality(drop_), 'stock', moved);
end $$;


do $$ declare f text; begin
  foreach f in array array['bp_sale_rules()','bp_contact_ensure(text,text,text)','bp_sales_rules_check(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_sales_create(jsonb)','bp_contacts_by_phone(jsonb)','bp_purchases_create(jsonb)','bp_dupes_merge_contacts(jsonb)','bp_dupes_merge_products(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
