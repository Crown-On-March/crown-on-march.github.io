const e=`-- 2.4.2 (Crown On March POS): the cashier may do more (cashier-access-2 previews 1-3). Run AFTER 0070 (2.4.1).
--   * permissions: switches limits.prod_details / prod_price / prod_stock (products), co_add / co_deposit / co_status /
--     co_price / co_cancel (customer orders) - a missing one means "allowed", as in 2.4.1 - plus limits.disc_to_cost
--     (discount down to cost + a margin), disc_margin_pct and stock_adj_max (a bigger stock change asks a PIN, 0 = none).
--     Mirror of shared/perms.json + electron/perms.js.
--   * staff on the cashier / supervisor preset get the new preset (cashier: add + edit products without the cost,
--     stock with a reason, customer orders without cancelling, discount down to cost + 5%).
--   * products / stock / customer orders check the switches (a switch that is off is allowed once with a supervisor's or
--     the owner's PIN, approvals kind 'repair' as in 2.4.1); the old functions are kept as *_v241 behind a wrapper.
--   * bp_products_costs: the cost of the cart lines for the discount window (F4) only.
--   * bp_sales_create (in place): a discount that keeps the sale at or above cost + margin needs no approval.
--   * sub products: staff may add variants with their own switches and per-variant fields; new values join the presets.
-- Paste in the Supabase SQL Editor of the «Board Phone POS» project (it is safe to run twice).

-- ============================================================================ permissions
create or replace function bp_perms_normalize(p jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare ar text; ac text; src jsonb; v jsonb; cell jsonb; areas jsonb := '{}'; lim jsonb; l jsonb := '{}'; any_w boolean; k text; n numeric;
  bools constant text[] := array['see_cost','edit_price','open_drawer','export','own_sales_only',
                                 'vault_match','vault_move_sale','vault_transfer','export_customers','disc_to_cost'];
  -- 2.4.1: missing = true (the area rights decide, as before)
  legacy constant text[] := array['rep_details','rep_parts','rep_price','rep_tech','rep_ready_edit','rep_status',
                                  'rep_dep_take','rep_dep_refund','rep_cancel','print_labels',
                                  'prod_details','prod_price','prod_stock','co_add','co_deposit','co_status','co_price','co_cancel',
                                  'var_add','var_values','var_convert','var_custom','var_hide'];
begin
  if p is null or jsonb_typeof(p) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
  if jsonb_typeof(p->'areas') not in ('object','null') or jsonb_typeof(p->'limits') not in ('object','null') then perform bp_raise('INVALID_PERMS'); end if;
  -- 2.4.1: an object without «الصيانة» keeps the customers rights for it
  if jsonb_typeof(p->'areas') = 'object' and not (p->'areas' ? 'repairs') and (p->'areas' ? 'customers') then
    p := jsonb_set(p, '{areas,repairs}', p->'areas'->'customers');
  end if;
  foreach ar in array bp_perm_areas() loop
    src := p->'areas'->ar;
    if src is null or jsonb_typeof(src) = 'null' then src := '{}'; end if;
    if jsonb_typeof(src) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
    cell := '{}'; any_w := false;
    foreach ac in array array['view','add','edit','delete'] loop
      v := src->ac;
      if v is not null and jsonb_typeof(v) = 'number' and v::text in ('0','1') then v := to_jsonb(v::text = '1'); end if;
      if v is not null and jsonb_typeof(v) not in ('boolean','null') then perform bp_raise('INVALID_PERMS'); end if;
      cell := cell || jsonb_build_object(ac, coalesce(v = 'true'::jsonb, false) and not bp_perm_unused(ar, ac));
      if ac <> 'view' and (cell->>ac)::boolean then any_w := true; end if;
    end loop;
    if any_w then cell := cell || '{"view":true}'; end if;
    areas := areas || jsonb_build_object(ar, cell);
  end loop;
  lim := coalesce(nullif(p->'limits', 'null'::jsonb), '{}');
  foreach k in array bools loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) = 'number' and v::text in ('0','1') then v := to_jsonb(v::text = '1'); end if;
    if v is not null and jsonb_typeof(v) not in ('boolean','null') then perform bp_raise('INVALID_PERMS'); end if;
    l := l || jsonb_build_object(k, coalesce(v = 'true'::jsonb, false));
  end loop;
  foreach k in array legacy loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) = 'number' and v::text in ('0','1') then v := to_jsonb(v::text = '1'); end if;
    if v is not null and jsonb_typeof(v) not in ('boolean','null') then perform bp_raise('INVALID_PERMS'); end if;
    l := l || jsonb_build_object(k, coalesce(v = 'true'::jsonb, v is null or jsonb_typeof(v) = 'null'));
  end loop;
  foreach k in array array['max_discount_pct','refund_limit','rep_discount_pct','disc_margin_pct','stock_adj_max'] loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) not in ('number','null') then perform bp_raise('INVALID_PERMS'); end if;
    n := coalesce(round((v #>> '{}')::numeric), 0);
    if k in ('max_discount_pct','rep_discount_pct','disc_margin_pct') then n := least(greatest(n, 0), 100);
    elsif k = 'stock_adj_max' then n := least(greatest(n, 0), 100000); else n := greatest(n, 0); end if;
    l := l || jsonb_build_object(k, n::bigint);
  end loop;
  l := l || jsonb_build_object('refunds', (areas->'sales'->>'add')::boolean, 'edit_invoices', (areas->'sales'->>'edit')::boolean,
                               'void', (areas->'sales'->>'delete')::boolean);
  return jsonb_build_object('v', 1, 'areas', areas, 'limits', l);
end $$;

create or replace function bp_perm_preset(name text) returns jsonb language plpgsql immutable set search_path = public as $$
begin
  return case name
    when 'cashier' then bp_perm_letters('{"pos":"vae","sales":"v","products":"vae","notes":"va","close":"va","customers":"va","repairs":"vae"}',
      '{"max_discount_pct":0,"see_cost":false,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":false,"own_sales_only":true,
        "rep_details":true,"rep_parts":true,"rep_price":true,"rep_tech":true,"rep_ready_edit":true,"rep_status":true,"rep_dep_take":true,
        "rep_dep_refund":false,"rep_cancel":false,"print_labels":true,"rep_discount_pct":0,
        "prod_details":true,"prod_price":true,"prod_stock":true,"co_add":true,"co_deposit":true,"co_status":true,"co_price":true,"co_cancel":false,
        "disc_to_cost":true,"disc_margin_pct":5,"stock_adj_max":10,
        "var_add":true,"var_values":true,"var_convert":false,"var_custom":true,"var_hide":true}')
    when 'supervisor' then bp_perm_letters('{"pos":"vae","sales":"vae","purchases":"va","expenses":"va","products":"vae","reports":"v","notes":"vaed","vaults":"va","close":"va","customers":"vae","roster":"ve","repairs":"vae"}',
      '{"max_discount_pct":10,"see_cost":false,"edit_price":false,"refund_limit":50000,"open_drawer":true,"export":false,"own_sales_only":false,
        "rep_details":true,"rep_parts":true,"rep_price":true,"rep_tech":true,"rep_ready_edit":true,"rep_status":true,"rep_dep_take":true,
        "rep_dep_refund":true,"rep_cancel":true,"print_labels":true,"rep_discount_pct":10,
        "prod_details":true,"prod_price":true,"prod_stock":true,"co_add":true,"co_deposit":true,"co_status":true,"co_price":true,"co_cancel":true,
        "disc_to_cost":false,"disc_margin_pct":5,"stock_adj_max":0,
        "var_add":true,"var_values":true,"var_convert":true,"var_custom":true,"var_hide":true}')
    when 'accountant' then bp_perm_letters('{"sales":"v","purchases":"vae","expenses":"vaed","products":"v","reports":"v","notes":"va","settings":"v","vaults":"v","close":"v","customers":"v","repairs":"v"}',
      '{"max_discount_pct":0,"see_cost":true,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":true,"own_sales_only":false,
        "rep_details":false,"rep_parts":false,"rep_price":false,"rep_tech":false,"rep_ready_edit":false,"rep_status":false,"rep_dep_take":false,
        "rep_dep_refund":false,"rep_cancel":false,"print_labels":true,"rep_discount_pct":0,
        "prod_details":false,"prod_price":false,"prod_stock":false,"co_add":false,"co_deposit":false,"co_status":false,"co_price":false,"co_cancel":false,
        "var_add":false,"var_values":false,"var_convert":false,"var_custom":false,"var_hide":false}')
    when 'owner' then bp_perm_letters('{"pos":"vaed","sales":"vaed","purchases":"vaed","expenses":"vaed","products":"vaed","reports":"vaed","notes":"vaed","settings":"vaed","vaults":"vaed","close":"vaed","customers":"vaed","roster":"vaed","repairs":"vaed"}',
      '{"max_discount_pct":100,"see_cost":true,"edit_price":true,"refund_limit":0,"open_drawer":true,"export":true,"own_sales_only":false,"vault_match":true,"vault_move_sale":true,"vault_transfer":true,"export_customers":true,"rep_discount_pct":100}')
    when 'none' then bp_perms_normalize('{}')
    else bp_raise_jsonb('INVALID_PERMS') end;
end $$;

-- staff on a preset: the cashier's products row, the new switches and limits of their preset
update staff_access sa set
  perms = bp_perms_normalize(jsonb_set(case when sa.preset = 'cashier' then jsonb_set(sa.perms, '{areas,products}', bp_perm_preset('cashier')->'areas'->'products') else sa.perms end,
            '{limits}', coalesce(sa.perms->'limits', '{}') || (select jsonb_object_agg(k, bp_perm_preset(sa.preset)->'limits'->k)
              from unnest(array['rep_ready_edit','prod_details','prod_price','prod_stock','co_add','co_deposit','co_status','co_price','co_cancel','disc_to_cost','disc_margin_pct','stock_adj_max','var_add','var_values','var_convert','var_custom','var_hide']) k
              where bp_perm_preset(sa.preset)->'limits' ? k))),
  updated_at = now()
where sa.role = 'staff' and sa.preset in ('cashier','supervisor','accountant') and sa.perms ? 'areas';

-- ============================================================================ the switches
-- like bp_repair_rep (2.4.1), plus switches that always need the PIN here (force), e.g. a stock change above the cap
create or replace function bp_sw_rep(keys text[], force text[], appr uuid, ref uuid) returns void
language plpgsql security definer set search_path = public as $$
declare off text[]; ap approvals;
begin
  if bp_role() = 'owner' then return; end if;
  select coalesce(array_agg(k), '{}') into off from unnest(keys) k where not bp_rep_ok(k);
  off := off || coalesce(force, '{}');
  if cardinality(off) = 0 then return; end if;
  if appr is null then
    perform bp_log('limit.exceeded', 'alert', 'approval', null, null, jsonb_build_object('kind', 'repair', 'actions', to_jsonb(off)), 'alert');
    perform bp_raise('APPROVAL_REQUIRED');
  end if;
  update approvals set status = 'used', used_ref = ref, updated_at = now()
   where id = appr and status = 'approved' and requested_by = auth.uid() and kind = 'repair' and expires_at > now() and deleted_at is null
     and coalesce(details->'actions', '[]'::jsonb) @> to_jsonb(off)
  returning * into ap;
  if ap.id is null then perform bp_raise('APPROVAL_INVALID'); end if;
end $$;

-- keep the 2.4.1 functions under *_v241, called by the wrappers below (only on the first run)
do $$ declare f text; begin
  foreach f in array array['bp_products_save','bp_products_adjust_stock','bp_custorders_save','bp_custorders_status','bp_products_variants_save'] loop
    if not exists (select 1 from pg_proc where proname = f || '_v241' and pronamespace = 'public'::regnamespace) then
      execute format('alter function public.%I(jsonb) rename to %I', f, f || '_v241');
    end if;
    execute format('revoke all on function public.%I(jsonb) from public, anon, authenticated', f || '_v241');
  end loop;
end $$;

-- products: a staff member editing a saved product needs prod_price (selling price) / prod_details (the rest)
create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := nullif(a->>'id','')::uuid; old products; keys text[] := '{}'; nk text;
begin
  if pid is not null and bp_role() <> 'owner' then
    select * into old from products where id = pid;
    if old.id is not null then
      if round((a->>'price')::numeric) is distinct from old.price then keys := keys || 'prod_price'::text; end if;
      nk := case when a ? 'kind' then case when a->>'kind' = 'service' then 'service' end else old.kind end;
      if trim(coalesce(a->>'name','')) is distinct from old.name
         or nullif(a->>'category_id','')::uuid is distinct from old.category_id
         or (coalesce(old.is_parent, 0) = 0 and nullif(trim(coalesce(a->>'barcode','')),'') is distinct from old.barcode)
         or coalesce(round((a->>'low_stock')::numeric),3) is distinct from old.low_stock::numeric
         or (case when (a->>'active') = 'false' then 0 else 1 end) is distinct from old.active
         or (coalesce(old.is_parent, 0) = 0 and nk is distinct from 'service' and (case when (a->>'track_stock')::boolean then 1 else 0 end) is distinct from old.track_stock)
         or (a ? 'operator' and nullif(a->>'operator','') is distinct from old.operator)
         or (a ? 'label_type' and nullif(a->>'label_type','') is distinct from old.label_type)
         or nk is distinct from old.kind
         or (a ? 'svc' and nk = 'service')
      then keys := keys || 'prod_details'::text; end if;
      perform bp_sw_rep(keys, '{}', bp_uuid_or_null(a->>'approvalId'), pid);
    end if;
  end if;
  return bp_products_save_v241(a);
end $$;

-- stock: prod_stock, a change above stock_adj_max asks the PIN; only the owner / «show cost» may set a cost here
create or replace function bp_products_adjust_stock(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare q bigint := round(nullif(a->>'change','')::numeric); cap bigint;
begin
  perform bp_need('products', 'edit');
  if bp_role() <> 'owner' then
    cap := bp_lim_int('stock_adj_max');
    perform bp_sw_rep(array['prod_stock'], case when cap > 0 and abs(coalesce(q, 0)) > cap then array['prod_stock_big'] else '{}'::text[] end,
                      bp_uuid_or_null(a->>'approvalId'), nullif(a->>'productId','')::uuid);
    if not bp_see_cost() then a := a - 'unitCost'; end if;
  end if;
  return bp_products_adjust_stock_v241(a);
end $$;

-- customer orders: co_add (add / change), co_price (a saved order's price), co_deposit (more deposit)
create or replace function bp_custorders_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare old customer_orders; keys text[] := array['co_add']; price numeric; dep numeric; oid uuid := bp_uuid_or_null(a->>'id');
begin
  if bp_role() <> 'owner' then
    if oid is not null then select * into old from customer_orders where id = oid; end if;
    price := round(nullif(a->>'unit_price','')::numeric);
    dep := coalesce(round(nullif(a->>'deposit','')::numeric), 0);
    if old.id is not null and price is distinct from old.unit_price::numeric then keys := keys || 'co_price'::text; end if;
    if dep > coalesce(old.deposit, 0) then keys := keys || 'co_deposit'::text; end if;
    perform bp_sw_rep(keys, '{}', bp_uuid_or_null(a->>'approvalId'), oid);
  end if;
  return bp_custorders_save_v241(a);
end $$;

-- cancelling needs co_cancel, the other steps co_status
create or replace function bp_custorders_status(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if bp_role() <> 'owner' then
    perform bp_sw_rep(array[case when a->>'status' = 'cancelled' then 'co_cancel' else 'co_status' end], '{}', bp_uuid_or_null(a->>'approvalId'), bp_uuid_or_null(a->>'id'));
  end if;
  return bp_custorders_status_v241(a);
end $$;

-- ============================================================================ sub products (sub-product previews 1-2)
-- the values / options a save used join the shop's presets (null when nothing is new); mirror of mergePresets()
create or replace function bp_presets_merge(pre jsonb, axes jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare out_ jsonb := case when jsonb_typeof(pre) = 'array' then pre else '[]' end; ax jsonb; idx int; vv text; ch boolean := false;
begin
  for ax in select * from jsonb_array_elements(case when jsonb_typeof(axes) = 'array' then axes else '[]' end) loop
    if jsonb_typeof(ax) <> 'object' or coalesce(ax->>'key', '') !~ '^[a-z0-9_]{1,20}$' then continue; end if;
    idx := null;
    select (o - 1)::int into idx from jsonb_array_elements(out_) with ordinality e(x, o) where x->>'key' = ax->>'key' limit 1;
    if idx is null then
      if jsonb_array_length(out_) >= 8 then continue; end if;
      out_ := out_ || jsonb_build_array(jsonb_build_object('key', ax->>'key', 'ar', left(coalesce(ax->>'ar', ax->>'key'), 30),
                                                           'en', left(coalesce(ax->>'en', ax->>'ar', ax->>'key'), 30), 'values', '[]'::jsonb));
      idx := jsonb_array_length(out_) - 1; ch := true;
    end if;
    for vv in select left(trim(x), 30) from jsonb_array_elements_text(case when jsonb_typeof(ax->'values') = 'array' then ax->'values' else '[]' end) x loop
      if vv = '' or (out_->idx->'values') ? vv or jsonb_array_length(out_->idx->'values') >= 30 then continue; end if;
      out_ := jsonb_set(out_, array[idx::text, 'values'], (out_->idx->'values') || to_jsonb(vv)); ch := true;
    end loop;
  end loop;
  return case when ch then out_ end;
end $$;

-- staff may add variants (Settings › Products › variant_staff); their switches: var_add, var_convert (a plain product
-- becomes a main one), var_custom (the «⚙ تخصيص» fields), var_hide, var_values (new values / options), prod_price,
-- prod_details; more new variants than variant_staff_max in one save asks the PIN (var_many). After the 2.4.1 save:
-- each variant's own name, shelf, label type and stock tracking, and the new values / options join the presets.
create or replace function bp_products_variants_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pa jsonb := a->'parent'; par products; ex products; v jsonb; o jsonb; keys text[] := '{}'; news int; mx int;
  vs jsonb := case when jsonb_typeof(a->'variants') = 'array' then a->'variants' else '[]' end; res jsonb; i int;
  pr jsonb := bp_sale_rules()->'products'; merged jsonb; sr jsonb;
begin
  merged := bp_presets_merge(case when jsonb_typeof(pr->'presets') = 'array' then pr->'presets' else '[{"key": "storage", "ar": "السعة", "en": "Storage", "values": ["64GB", "128GB", "256GB", "512GB", "1TB"]}, {"key": "color", "ar": "اللون", "en": "Colour", "values": ["أسود", "أبيض", "أزرق", "ذهبي", "فضي", "أحمر"]}, {"key": "condition", "ar": "الحالة", "en": "Condition", "values": ["جديد", "مستعمل"]}, {"key": "size", "ar": "المقاس", "en": "Size", "values": ["S", "M", "L", "XL"]}]'::jsonb end, a->'axes');
  if bp_role() <> 'owner' then
    if not coalesce((pr->>'variant_staff')::boolean, true) then perform bp_raise('FORBIDDEN'); end if;
    if bp_uuid_or_null(pa->>'id') is not null then select * into par from products where id = (pa->>'id')::uuid and deleted_at is null; end if;
    select count(*) into news from jsonb_array_elements(vs) x where bp_uuid_or_null(x->>'id') is null;
    if news > 0 then keys := keys || 'var_add'::text; end if;
    if par.id is not null and coalesce(par.is_parent, 0) = 0 then keys := keys || 'var_convert'::text; end if;
    if exists (select 1 from jsonb_array_elements(vs) x where nullif(trim(coalesce(x->>'name', '')), '') is not null or x ? 'loc_place' or x ? 'loc_shelf'
                 or x ? 'label_type' or x->>'track_stock' = 'false' or x ? 'low_stock') then keys := keys || 'var_custom'::text; end if;
    for v in select * from jsonb_array_elements(vs) loop
      if bp_uuid_or_null(v->>'id') is null then continue; end if;
      select * into ex from products where id = (v->>'id')::uuid;
      if ex.id is null then continue; end if;
      if round((v->>'price')::numeric) is distinct from ex.price::numeric and not ('prod_price' = any (keys)) then keys := keys || 'prod_price'::text; end if;
      if coalesce(nullif(trim(coalesce(v->>'barcode', '')), ''), ex.barcode) is distinct from ex.barcode and not ('prod_details' = any (keys)) then keys := keys || 'prod_details'::text; end if;
      if (case when v->>'active' = 'false' then 0 else 1 end) is distinct from ex.active and not ('var_hide' = any (keys)) then keys := keys || 'var_hide'::text; end if;
    end loop;
    if merged is not null then keys := keys || 'var_values'::text; end if;
    mx := coalesce(nullif(pr->>'variant_staff_max', '')::int, 20);
    perform bp_sw_rep(keys, case when mx > 0 and news > mx then array['var_many'] else '{}'::text[] end, bp_uuid_or_null(a->>'approvalId'), par.id);
  end if;
  res := bp_products_variants_save_v241(a);
  for i in 0 .. jsonb_array_length(vs) - 1 loop
    v := vs->i; o := res->'variants'->i;
    if o is null then continue; end if;
    update products set
      name = coalesce(left(nullif(trim(coalesce(v->>'name', '')), ''), 120), name),
      loc_place = case when v ? 'loc_place' then nullif(left(trim(coalesce(v->>'loc_place', '')), 40), '') else loc_place end,
      loc_shelf = case when v ? 'loc_shelf' then nullif(left(trim(coalesce(v->>'loc_shelf', '')), 40), '') else loc_shelf end,
      label_type = case when v ? 'label_type' then case when v->>'label_type' in ('price','barcode_price','full','barcode') then v->>'label_type' end else label_type end,
      track_stock = case when v->>'track_stock' = 'false' then 0 when v ? 'track_stock' then 1 else track_stock end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
    where id = (o->>'id')::uuid and (nullif(trim(coalesce(v->>'name', '')), '') is not null or v ? 'loc_place' or v ? 'loc_shelf' or v ? 'label_type' or v ? 'track_stock');
    if nullif(trim(coalesce(v->>'name', '')), '') is not null then res := jsonb_set(res, array['variants', i::text, 'name'], to_jsonb(left(trim(v->>'name'), 120))); end if;
    res := jsonb_set(res, array['variants', i::text, 'new'], to_jsonb(bp_uuid_or_null(v->>'id') is null));
  end loop;
  if merged is not null then
    select case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end into sr from settings where key = 'sales_rules';
    sr := coalesce(sr, '{}');
    sr := sr || jsonb_build_object('products', coalesce(case when jsonb_typeof(sr->'products') = 'object' then sr->'products' end, '{}') || jsonb_build_object('presets', merged));
    insert into settings(key, value) values ('sales_rules', sr::text)
    on conflict (key) do update set value = excluded.value, updated_at = greatest(now(), settings.updated_at + interval '1 millisecond');
  end if;
  return res;
end $$;

-- ============================================================================ the discount window
-- the discount window (F4): the cost of the cart lines, for the owner, «show cost» or «down to cost + margin» (with
-- the invoice discount right); nothing else shows the cost to them
create or replace function bp_products_costs(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare own boolean := bp_role() = 'owner'; tc boolean;
begin
  tc := not own and bp_lim_bool('disc_to_cost') and bp_can('pos', 'edit');
  if not (own or bp_lim_bool('see_cost') or tc) then perform bp_raise('FORBIDDEN'); end if;
  return jsonb_build_object(
    'costs', coalesce((select jsonb_object_agg(p.id::text, p.cost) from products p
                        where p.id::text in (select x from jsonb_array_elements_text(case when jsonb_typeof(a->'ids') = 'array' then a->'ids' else '[]' end) with ordinality e(x, o) where o <= 300)), '{}'),
    'margin', case when own then 0 else bp_lim_int('disc_margin_pct') end,
    'to_cost', tc);
end $$;

-- ============================================================================ sales: discount down to cost + margin (in place)
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('disc_to_cost' in d) = 0 then
    n := replace(d, 'if (disc + ldisc) * 100 > (sub + ldisc) * pct then',
                 'if (disc + ldisc) * 100 > (sub + ldisc) * pct and not (bp_lim_bool(''disc_to_cost'') and (sub - disc) * 100 >= ctot * (100 + bp_lim_int(''disc_margin_pct''))) then');
    if n = d then raise exception 'bp_sales_create: the discount check was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ PIN approvals may name the new switches (in place)
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_auth_approve(jsonb)'::regprocedure);
  if position('prod_stock_big' in d) = 0 then
    n := replace(d, '''rep_dep_refund'',''rep_cancel'',''print_labels''))',
                 '''rep_dep_refund'',''rep_cancel'',''print_labels'',''prod_details'',''prod_price'',''prod_stock'',''prod_stock_big'',''co_add'',''co_deposit'',''co_status'',''co_price'',''co_cancel'',''var_add'',''var_values'',''var_convert'',''var_custom'',''var_hide'',''var_many''))');
    if n = d then raise exception 'bp_auth_approve: the switch list was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_save(jsonb)','bp_products_adjust_stock(jsonb)','bp_custorders_save(jsonb)','bp_custorders_status(jsonb)',
                           'bp_products_costs(jsonb)','bp_sales_create(jsonb)','bp_auth_approve(jsonb)','bp_products_variants_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  execute 'revoke all on function bp_sw_rep(text[], text[], uuid, uuid) from public, anon, authenticated';
  execute 'revoke all on function bp_presets_merge(jsonb, jsonb) from public, anon, authenticated';
end $$;
`;export{e as default};
