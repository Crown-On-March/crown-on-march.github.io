const e=`-- 3.2: parts of a repair ordered from a spare-parts supplier + the customer page in 4 steps with one link
-- (shared/repair-parts.mjs; the PC twin is electron/repairs.js addEvent / partSuppliers).
-- No new table or column: the order lives on the ticket's parts (ord) and history (ev entries); the settings in
-- repair_settings.porder / .track. Delivery fee and a part bought without an invoice are expenses of the shop.

-- ============================================================================ a part's order details (cleanOrd)
create or replace function bp_repair_ord(o jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare out jsonb; c numeric;
begin
  if o is null or jsonb_typeof(o) <> 'object' then return null; end if;
  out := jsonb_build_object('st', case when o->>'st' in ('need','ordered','arrived') then o->>'st' else 'need' end);
  if nullif(trim(coalesce(o->>'q', '')), '') is not null then out := out || jsonb_build_object('q', left(trim(o->>'q'), 30)); end if;
  if nullif(trim(coalesce(o->>'col', '')), '') is not null then out := out || jsonb_build_object('col', left(trim(o->>'col'), 20)); end if;
  if coalesce(o->>'cost', '') ~ '^\\s*\\d+(\\.\\d+)?\\s*$' then
    c := round((o->>'cost')::numeric);
    if c between 0 and 100000000 then out := out || jsonb_build_object('cost', c::bigint); end if;
  end if;
  if coalesce(o->>'po', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then out := out || jsonb_build_object('po', lower(o->>'po')); end if;
  if o->'fee' = 'true'::jsonb then out := out || '{"fee": true}'::jsonb; end if;
  return out;
end $$;

-- ============================================================================ the ticket's parts (0020 + ord)
create or replace function bp_repair_parts(v jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare x jsonb; p products; out jsonb := '[]'; qty int; pr bigint; nm text; o jsonb; one jsonb;
begin
  if v is null or jsonb_typeof(v) = 'null' then return '[]'; end if;
  if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) > 30 then perform bp_raise('INVALID_INPUT'); end if;
  for x in select value from jsonb_array_elements(v) loop
    qty := round(bp_num_or(x->>'qty', 'INVALID_QTY'));
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    o := bp_repair_ord(x->'ord');
    if nullif(x->>'product_id', '') is not null then
      select * into p from products where id = bp_uuid_or_null(x->>'product_id') and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      one := jsonb_build_object('product_id', p.id, 'name', p.name, 'qty', qty, 'price', p.price);
    else
      nm := nullif(trim(coalesce(x->>'name', '')), '');
      if nm is null then perform bp_raise('NAME_REQUIRED'); end if;
      pr := round(bp_num_or(x->>'price', 'INVALID_PRICE'));
      if pr is null or pr < 0 then perform bp_raise('INVALID_PRICE'); end if;
      one := jsonb_build_object('product_id', null, 'name', left(nm, 80), 'qty', qty, 'price', pr);
    end if;
    out := out || jsonb_build_array(case when o is null then one else one || jsonb_build_object('ord', o) end);
  end loop;
  return out;
end $$;

-- ============================================================================ the order settings the server needs (porderConfig)
create or replace function bp_repair_porder() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'on', case when jsonb_typeof(o->'on') = 'boolean' then (o->>'on')::boolean else true end,
    'eta', case when coalesce(o->>'eta', '') ~ '^\\d{1,4}$' and (o->>'eta')::int between 5 and 1440 then (o->>'eta')::int else 30 end,
    'payer', case when o->>'payer' in ('shop','customer','half') then o->>'payer' else 'shop' end,
    'pay', case when o->>'pay' in ('cash','credit','transfer') then o->>'pay' else 'cash' end,
    'who', case when o->>'who' = 'owner' then 'owner' else 'perm' end,
    'exp_cat', bp_uuid_or_null(o->>'exp_cat'))
  from (select case when jsonb_typeof(bp_repair_cfg()->'porder') = 'object' then bp_repair_cfg()->'porder' else '{}'::jsonb end o) s
$$;

-- an expense of the shop for a ticket (the category is made once, with the same fixed id as on the PC)
create or replace function bp_repair_expense(r repairs, amt bigint, cat uuid, ar text, en text, descr text, pm text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(amt, 0) <= 0 then return; end if;
  insert into expense_categories(id, name_ar, name_en, kind, color) values (cat, ar, en, 'variable', '#E8A23A') on conflict (id) do nothing;
  insert into expenses(id, category_id, amount, description, payment_method, attachment, spent_at, created_by)
  values (gen_random_uuid(), cat, amt, left(descr || ' · ' || bp_repair_label(r.device_code, r.repair_no), 200),
          case when pm in ('cash','card','transfer') then pm else 'transfer' end, null, bp_now_local(), auth.uid());
end $$;

-- ============================================================================ repairs:event
-- {id, kind: 'diag' | 'order' | 'arrived' | 'return', key, …} (the same rules as electron/repairs.js addEvent)
create or replace function bp_repairs_event(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r repairs; kind text := coalesce(a->>'kind', ''); at text := bp_now_local(); po jsonb := bp_repair_porder();
  pts jsonb; h jsonb; entry jsonb; k text := lower(coalesce(a->>'key', '')); ordr jsonb; idx int[]; i int; p jsonb; g jsonb;
  fee bigint; eta int; payer text; pay text; poid text; sup text; cost bigint; pid uuid; items jsonb := '[]'; mins int; cat uuid;
  appr uuid := bp_uuid_or_null(a->>'approvalId');
begin
  perform bp_require(array['owner','staff']);
  select * into r from repairs where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  pts := bp_json_arr(r.parts); h := bp_json_arr(r.history);
  if kind = 'diag' then
    perform bp_need('repairs', 'add');
    perform bp_repair_rep(array['rep_status'], appr, r.id);
    if r.status not in ('received','waiting','repairing') then perform bp_raise('INVALID_STATUS'); end if;
    entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'diag');
  elsif kind in ('order','arrived','return') then
    perform bp_need('repairs', 'edit');
    if not (po->>'on')::boolean then perform bp_raise('FEATURE_OFF'); end if;
    if po->>'who' = 'owner' and bp_role() <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
    perform bp_repair_rep(array['rep_parts'] || case when r.status = 'ready' then array['rep_ready_edit'] else '{}'::text[] end, appr, r.id);
    if k !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then perform bp_raise('INVALID_ID'); end if;
    select x into ordr from jsonb_array_elements(h) x where x->>'ev' = 'order' and x->>'key' = k limit 1;
    if kind = 'order' then
      if ordr is not null then perform bp_raise('DUPLICATE'); end if;
      select coalesce(array_agg(distinct v::int), '{}') into idx from jsonb_array_elements_text(case when jsonb_typeof(a->'idx') = 'array' then a->'idx' else '[]' end) v
       where v ~ '^\\d{1,2}$' and v::int < jsonb_array_length(pts) and coalesce(pts->(v::int)->'ord'->'fee', 'false'::jsonb) <> 'true'::jsonb;
      if cardinality(idx) = 0 then perform bp_raise('EMPTY_ORDER'); end if;
      sup := left(nullif(trim(coalesce(a->>'sup', '')), ''), 80);
      if sup is null then perform bp_raise('SUPPLIER_REQUIRED'); end if;
      fee := round(bp_num_or(a->>'fee', 'INVALID_PRICE'));
      if fee is null or fee < 0 or fee > 1000000 then perform bp_raise('INVALID_PRICE'); end if;
      eta := case when coalesce(a->>'eta', '') ~ '^\\d{1,4}$' and (a->>'eta')::int <= 1440 then (a->>'eta')::int else (po->>'eta')::int end;
      payer := case when a->>'payer' in ('shop','customer','half') then a->>'payer' else po->>'payer' end;
      poid := case when coalesce(a->>'po', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then lower(a->>'po') end;
      foreach i in array idx loop
        pts := jsonb_set(pts, array[i::text], (pts->i) || jsonb_build_object('ord',
                   coalesce(pts->i->'ord', '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('st', 'ordered', 'po', poid,
                     'cost', case when coalesce(a->'costs'->>(i::text), '') ~ '^\\d{1,9}$' then (a->'costs'->>(i::text))::bigint end))));
      end loop;
      if fee > 0 and payer <> 'shop' then
        pts := pts || jsonb_build_array(jsonb_build_object('product_id', null, 'name', 'رسوم توصيل قطعة الغيار', 'qty', 1,
                   'price', case when payer = 'half' then round(fee / 200.0) * 100 else fee end,
                   'ord', jsonb_strip_nulls(jsonb_build_object('st', 'arrived', 'fee', true, 'po', poid))));
      end if;
      if jsonb_array_length(pts) > 30 then perform bp_raise('INVALID_INPUT'); end if;
      entry := jsonb_strip_nulls(jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'order', 'key', k, 'po', poid,
                 'pl', case when poid is not null then left(nullif(trim(coalesce(a->>'pl', '')), ''), 20) end, 'sup', sup,
                 'ph', left(nullif(trim(coalesce(a->>'ph', '')), ''), 20), 'fee', fee, 'eta', eta, 'payer', payer, 'idx', to_jsonb(idx)));
    else
      if ordr is null then perform bp_raise('NOT_FOUND'); end if;
      if exists (select 1 from jsonb_array_elements(h) x where x->>'ev' in ('arrived','return') and x->>'key' = k) then perform bp_raise('ORDER_LOCKED'); end if;
      select coalesce(array_agg(v::int), '{}') into idx from jsonb_array_elements_text(ordr->'idx') v where v ~ '^\\d{1,2}$';
      if kind = 'return' then
        foreach i in array idx loop
          if pts->i->'ord'->>'st' = 'ordered' then
            pts := jsonb_set(pts, array[i::text], (pts->i) || jsonb_build_object('ord', ((pts->i->'ord') - 'po') || '{"st": "need"}'::jsonb));
          end if;
        end loop;
        entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'return', 'key', k);
      else
        fee := round(bp_num_or(a->>'fee', 'INVALID_PRICE'));
        if fee is null or fee < 0 or fee > 1000000 then perform bp_raise('INVALID_PRICE'); end if;
        pay := case when a->>'pay' in ('cash','credit','transfer','card') then a->>'pay' else po->>'pay' end;
        foreach i in array idx loop
          p := pts->i;
          continue when p is null;
          select x into g from jsonb_array_elements(case when jsonb_typeof(a->'parts') = 'array' then a->'parts' else '[]' end) x where x->>'i' = i::text limit 1;
          if g is null or nullif(g->>'cost', '') is null then cost := coalesce((p->'ord'->>'cost')::bigint, 0);
          else
            cost := round(bp_num_or(g->>'cost', 'INVALID_PRICE'));
            if cost is null or cost < 0 or cost > 100000000 then perform bp_raise('INVALID_PRICE'); end if;
          end if;
          pid := bp_uuid_or_null(p->>'product_id');
          if nullif(g->>'product_id', '') is not null then
            select id into pid from products where id = bp_uuid_or_null(g->>'product_id') and deleted_at is null;
            if pid is null then perform bp_raise('NOT_FOUND'); end if;
          elsif pid is null and cost > 0 then
            perform bp_repair_expense(r, cost * greatest(coalesce((p->>'qty')::int, 1), 1), 'e0a70001-0000-4000-8000-0000000000d2', 'قطع صيانة', 'Repair parts', p->>'name', pay);
          end if;
          pts := jsonb_set(pts, array[i::text], p || jsonb_build_object('product_id', pid,
                     'ord', coalesce(p->'ord', '{}'::jsonb) || jsonb_build_object('st', 'arrived', 'cost', cost)));
          if jsonb_array_length(items) < 10 then items := items || jsonb_build_array(jsonb_build_object('n', p->>'name', 'c', cost)); end if;
        end loop;
        cat := case when exists (select 1 from expense_categories where id = (po->>'exp_cat')::uuid and deleted_at is null) then (po->>'exp_cat')::uuid
                    else 'e0a70001-0000-4000-8000-0000000000d1'::uuid end;
        perform bp_repair_expense(r, fee, cat, 'توصيل قطع الصيانة', 'Repair parts delivery', trim('توصيل ' || coalesce(ordr->>'sup', '')), pay);
        mins := case when coalesce(a->>'mins', '') ~ '^\\d{1,4}$' and (a->>'mins')::int between 1 and 9999 then (a->>'mins')::int end;
        entry := jsonb_strip_nulls(jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'arrived', 'key', k, 'sup', ordr->>'sup', 'fee', fee, 'pay', pay,
                   'mins', mins, 'items', items));
      end if;
    end if;
  else
    perform bp_raise('INVALID_INPUT');
  end if;
  update repairs set parts = pts::text, history = bp_repair_hist_cap(h || jsonb_build_array(entry))::text,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;

-- ============================================================================ repairs:suppliers (contacts in «مورد»)
create or replace function bp_repairs_suppliers(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('repairs', 'edit') or bp_can('purchases', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  return jsonb_build_object('suppliers', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'phone', phone) order by name)
    from (select name, phone from contacts where deleted_at is null and name is not null
            and case when cats ~ '^\\s*\\[' then cats::jsonb ? 'c0a70001-0000-4000-8000-000000000002' else false end order by name limit 300) s), '[]'::jsonb));
end $$;

-- ============================================================================ the tracking page (0060 + 4 steps, one link)
-- step: -1 booked, 0 received, 1 diagnosed (or waiting), 2 under repair, 3 ready (shared/repair-parts.mjs trackStep)
create or replace function bp_repair_track(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare tok text := coalesce(a->>'token', ''); r repairs; cfg jsonb := bp_repair_cfg(); res jsonb; dc jsonb := bp_repair_dep_cfg();
  tk jsonb; step int; rec bigint; hist jsonb;
begin
  if tok !~ '^[A-Za-z0-9_-]{16,32}$' then return null; end if;
  if coalesce((cfg->>'track_link')::boolean, true) = false then return null; end if;
  select * into r from repairs where track = tok and deleted_at is null;
  if r.id is null then return null; end if;
  tk := case when jsonb_typeof(cfg->'track') = 'object' then cfg->'track' else '{}'::jsonb end;
  hist := bp_json_arr(r.history);
  select coalesce(max(o), 0) into rec from jsonb_array_elements(hist) with ordinality e(x, o) where x->>'status' = 'received';
  step := case when r.status = 'booked' then -1 when r.status in ('ready','delivered') then 3 when r.status = 'repairing' then 2 when r.status = 'waiting' then 1
               when exists (select 1 from jsonb_array_elements(hist) with ordinality e(x, o) where o > rec and (x->>'ev' = 'diag' or x->'edit' ? 'rep_parts')) then 1
               else 0 end;
  if r.status = 'delivered' and tk->>'after' = 'close' then
    return jsonb_build_object('repair', jsonb_build_object('closed', true, 'label', bp_repair_label(r.device_code, r.repair_no), 'status', r.status),
      'shop', (select coalesce(jsonb_object_agg(key, value), '{}') from settings where key in ('shop_name_ar','shop_name_en','phone','address')));
  end if;
  select jsonb_build_object('label', bp_repair_label(r.device_code, r.repair_no), 'device', r.device, 'status', r.status, 'waiting_for', r.waiting_for,
           'step', step,
           'booked_at', r.booked_at, 'received_at', r.received_at, 'ready_at', r.ready_at, 'delivered_at', r.delivered_at,
           'total', case when r.status in ('ready','delivered') and coalesce((tk->>'money')::boolean, true) then (bp_repair_json(r)->>'total')::bigint end,
           -- status steps only (+ «تم الفحص» as status 'diag'); never the parts, suppliers or costs
           'history', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('at', x->>'at',
                                  'status', case when x ? 'status' then x->>'status' else 'diag' end, 'waiting_for', x->>'waiting_for')) order by o)
                                from jsonb_array_elements(hist) with ordinality e(x, o)
                                where x ? 'status' or x->>'ev' = 'diag' or (x->'edit' ? 'rep_parts')), '[]'::jsonb),
           'warranty_days', coalesce((cfg->>'warranty_days')::int, 30),
           'track', jsonb_strip_nulls(jsonb_build_object(
              'mode', case when tk->>'mode' = 'each' then 'each' else 'one' end,
              'refresh', case when tk->>'refresh' in ('30','60','300') then (tk->>'refresh')::int else 60 end,
              'times', coalesce((tk->>'times')::boolean, true),
              'steps', case when jsonb_typeof(tk->'steps') = 'array' and jsonb_array_length(tk->'steps') = 4 then tk->'steps' end)))
         || case when coalesce((tk->>'cost')::boolean, false) and step >= 1 and r.status <> 'cancelled'
              then jsonb_build_object('cost', (bp_repair_json(r)->>'total')::bigint) else '{}'::jsonb end
         || case when coalesce((tk->>'part')::boolean, false) and r.status = 'waiting' and r.waiting_for = 'part'
              then jsonb_build_object('part_wait', true) else '{}'::jsonb end
         || case when coalesce((dc->'show'->>'track')::boolean, true) and coalesce((tk->>'money')::boolean, true)
                   and r.status not in ('delivered','cancelled') and bp_repair_held(r.history) > 0
              then jsonb_build_object('deposit', bp_repair_held(r.history)) else '{}'::jsonb end
         -- the device receipt (Settings › Repairs show_receipt): what was handed over, never the passcode; IMEI masked
         || case when coalesce((cfg->>'show_receipt')::boolean, true) then jsonb_strip_nulls(jsonb_build_object(
              'receipt', true, 'issue', r.issue, 'accessories', r.accessories, 'device_condition', r.device_condition, 'estimate', r.estimate,
              'serial', case when length(r.serial) > 6 then left(r.serial, 5) || repeat('•', length(r.serial) - 9) || right(r.serial, 4) end,
              'tech_name', case when coalesce((cfg->>'show_tech')::boolean, false) then r.tech_name end,
              'terms', cfg->>'terms')) else '{}'::jsonb end
    into res;
  return jsonb_build_object('repair', res,
    'shop', (select coalesce(jsonb_object_agg(key, value), '{}') from settings where key in ('shop_name_ar','shop_name_en','phone','address')));
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_repairs_event(jsonb)','bp_repairs_suppliers(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_repair_porder()','bp_repair_expense(repairs, bigint, uuid, text, text, text, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
