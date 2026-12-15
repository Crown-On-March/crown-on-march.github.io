const e=`-- 3.3 (Crown On March POS): retail / wholesale «قطاعي / جملة» (approved previews wholesale-previews 1-4, 2026-12-10;
-- shared/wholesale.mjs).
--   * products.wholesale / ws_min: a product's wholesale price (halalas, under its price) and its minimum quantity; a sub
--     product without its own takes its main product's.
--   * sales.price_mode ('wholesale' or null = retail), sales.buyer_vat (the buyer's VAT no from the contact card, kept
--     for the tax invoice), sale_items.ws_price: the wholesale price of a line sold at it
--     (list_price keeps the catalogue price, like the 2.9 offers): never counted as a discount.
--   * bp_ws_cfg / bp_ws_price / bp_ws_min / bp_ws_line: the shop's choices (sales_rules.wholesale) and the price of a line.
--   * bp_products_set_wholesale: set the wholesale price + minimum of one or many products (products › edit; staff the
--     prod_price switch or a PIN; under the cost: warn | pin (actions ws_below_cost) | block) -> {changed, before}.
--   * bp_sales_create: priceMode 'wholesale' sells each line at its wholesale price without edit_price or the discount
--     right; staff without limits.ws_sell need a PIN (WS_PIN / wsApprovalId); an F4 discount on top follows
--     wholesale.stack; a wholesale invoice earns no loyalty points unless wholesale.loyalty.
--   * permissions: limits.ws_sell (missing = no), presets supervisor true; PIN actions ws_sell, ws_below_cost (and
--     offer_below_cost, which 0084 left out of the approvals list).
--   * contacts: the ready category «عميل جملة» (sys 'wholesale').
--   * sync: products.wholesale / ws_min, sales.price_mode, sale_items.ws_price (bp_sync_cols), bp_me sync_rules 34.
-- Paste in the Supabase SQL Editor after 0092 (and 0093 / 0094 when they ship); it is safe to run twice.

alter table products add column if not exists wholesale bigint;
alter table products add column if not exists ws_min integer;
alter table sales add column if not exists price_mode text;
alter table sales add column if not exists buyer_vat text;
alter table sale_items add column if not exists ws_price bigint;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_wholesale_ok') then
    alter table products add constraint products_wholesale_ok check ((wholesale is null or wholesale > 0) and (ws_min is null or (ws_min > 0 and ws_min <= 100000)));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sales_price_mode_ok') then
    alter table sales add constraint sales_price_mode_ok check (price_mode is null or price_mode = 'wholesale');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sale_items_ws_price_ok') then
    alter table sale_items add constraint sale_items_ws_price_ok check (ws_price is null or ws_price >= 0);
  end if;
end $$;

-- the ready contact category «عميل جملة» (same id and date as the PCs' migration: nothing to sync)
insert into contact_cats(id, sys, name_ar, name_en, color, sort, is_default, created_at, updated_at)
values ('c0a70001-0000-4000-8000-000000000006', 'wholesale', 'عميل جملة', 'Wholesale customer', '#2446C7', 5, false, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z')
on conflict (id) do nothing;

-- the shop's choices (sales_rules.wholesale) with the defaults of shared/wholesale.mjs
-- the buyer's VAT number for a wholesale invoice: the contact card's «الرقم الضريبي» (contacts.extra.vat_no) by mobile
create or replace function bp_ws_buyer_vat(ph text) returns text language plpgsql stable security definer set search_path = public as $$
declare k text := bp_phone_key(ph); v text;
begin
  if ph is null or length(k) < 9 then return null; end if;
  select nullif(trim(case when c.extra ~ '^\\s*\\{' then c.extra::jsonb->>'vat_no' end), '') into v from contacts c
   where c.deleted_at is null and (bp_phone_key(c.phone) = k or bp_phone_key(c.phone2) = k) order by c.created_at limit 1;
  return left(v, 20);
end $$;

-- the cart's look-up by mobile also gives the VAT number (the wholesale banner and the F3 switch use the categories)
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
  return jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'cats', bp_json_arr(c.cats), 'visits', n, 'last_at', la,
    'vat_no', nullif(trim(case when c.extra ~ '^\\s*\\{' then c.extra::jsonb->>'vat_no' end), ''));
end $$;

create or replace function bp_ws_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := bp_sale_rules()->'wholesale';
begin
  if o is null or jsonb_typeof(o) <> 'object' then o := '{}'; end if;
  return jsonb_build_object(
    'on', coalesce(case when jsonb_typeof(o->'on') = 'boolean' then (o->>'on')::boolean end, true),
    'no_price', case when o->>'no_price' in ('retail','ask','block') then o->>'no_price' else 'retail' end,
    'below_min', case when o->>'below_min' in ('warn','retail','block') then o->>'below_min' else 'warn' end,
    'qty_auto', coalesce(case when jsonb_typeof(o->'qty_auto') = 'boolean' then (o->>'qty_auto')::boolean end, false),
    'below_cost', case when o->>'below_cost' in ('warn','pin','block') then o->>'below_cost' else 'pin' end,
    'offer', case when o->>'offer' in ('lower','ws') then o->>'offer' else 'lower' end,
    'stack', case when o->>'stack' in ('allow','pin','block') then o->>'stack' else 'pin' end,
    'loyalty', coalesce(case when jsonb_typeof(o->'loyalty') = 'boolean' then (o->>'loyalty')::boolean end, false));
end $$;

-- a product's wholesale price (its own, else its main product's), never at or over its own price (wsPrice())
create or replace function bp_ws_price(p products) returns bigint language plpgsql stable set search_path = public as $$
declare w bigint := case when coalesce(p.wholesale, 0) > 0 then p.wholesale end;
begin
  if p.id is null or coalesce(p.is_parent, 0) = 1 or p.kind = 'service' then return null; end if;
  if w is null and p.parent_id is not null then
    select case when coalesce(x.wholesale, 0) > 0 then x.wholesale end into w from products x where x.id = p.parent_id;
  end if;
  if w is null or w >= p.price then return null; end if;
  return w;
end $$;

-- its minimum quantity (its own, else its main product's), 0 = any (wsMin())
create or replace function bp_ws_min(p products) returns integer language plpgsql stable set search_path = public as $$
declare m integer := case when coalesce(p.ws_min, 0) > 0 then p.ws_min end;
begin
  if m is null and p.parent_id is not null then
    select case when coalesce(x.ws_min, 0) > 0 then x.ws_min end into m from products x where x.id = p.parent_id;
  end if;
  return coalesce(m, 0);
end $$;

-- what one line sells at (wsLine()): {} (the normal / offer price) | {wp} | {none: true} | {err: CODE}
create or replace function bp_ws_line(p products, qty integer, mode text, cfg jsonb, op bigint) returns jsonb
language plpgsql stable set search_path = public as $$
declare wp bigint; mn integer;
begin
  if not coalesce((cfg->>'on')::boolean, true) or p.id is null or coalesce(p.is_parent, 0) = 1 or p.kind = 'service' then return '{}'; end if;
  wp := bp_ws_price(p); mn := bp_ws_min(p);
  if mode is distinct from 'wholesale' then
    if not coalesce((cfg->>'qty_auto')::boolean, false) or wp is null or mn = 0 or qty < mn then return '{}'; end if;
    if op is not null and op <= wp then return '{}'; end if;
    return jsonb_build_object('wp', wp);
  end if;
  if wp is null then
    if cfg->>'no_price' = 'block' then return jsonb_build_object('err', 'WS_NO_PRICE'); end if;
    return jsonb_build_object('none', true);
  end if;
  if mn > 0 and qty < mn then
    if cfg->>'below_min' = 'block' then return jsonb_build_object('err', 'WS_MIN'); end if;
    if cfg->>'below_min' = 'retail' then return '{}'; end if;
  end if;
  if op is not null and cfg->>'offer' = 'lower' and op <= wp then return '{}'; end if;
  return jsonb_build_object('wp', wp);
end $$;

-- ============================================================================ products:setWholesale
-- items: [{id, wholesale: halalas | null, ws_min: n | null}] (a key not sent stays); approvalId; undo; reason
--   -> {changed, before: [{id, wholesale, ws_min}]}
create or replace function bp_products_set_wholesale(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare it jsonb; p products; w bigint; m integer; rows jsonb := '[]'; before_ jsonb := '[]'; n int := 0;
  cfg jsonb := bp_ws_cfg(); below boolean := false; undo_ boolean := coalesce((a->>'undo')::boolean, false); first_id uuid;
begin
  perform bp_need('products', 'edit');
  for it in select * from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) limit 5000 loop
    if jsonb_typeof(it) <> 'object' then continue; end if;
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null;
    if p.id is null then continue; end if;
    w := p.wholesale; m := p.ws_min;
    if it ? 'wholesale' then
      if jsonb_typeof(it->'wholesale') = 'null' or coalesce(it->>'wholesale', '') = '' then w := null;
      elsif jsonb_typeof(it->'wholesale') <> 'number' or (it->>'wholesale')::numeric < 0 or (it->>'wholesale')::numeric <> round((it->>'wholesale')::numeric) then perform bp_raise('WS_PRICE_INVALID');
      else w := nullif((it->>'wholesale')::bigint, 0); end if;
    end if;
    if it ? 'ws_min' then
      if jsonb_typeof(it->'ws_min') = 'null' or coalesce(it->>'ws_min', '') = '' then m := null;
      elsif jsonb_typeof(it->'ws_min') <> 'number' or (it->>'ws_min')::numeric < 0 or (it->>'ws_min')::numeric > 100000 or (it->>'ws_min')::numeric <> round((it->>'ws_min')::numeric) then perform bp_raise('INVALID_INPUT');
      else m := nullif((it->>'ws_min')::integer, 0); end if;
    end if;
    if w is not null and p.kind = 'service' then perform bp_raise('WS_NOT_ALLOWED'); end if;
    if w is not null and coalesce(p.is_parent, 0) = 0 and w >= p.price then perform bp_raise('WS_NOT_LOWER'); end if;
    if w is not null and not (cfg->>'on')::boolean and not undo_ then perform bp_raise('WS_OFF'); end if;
    if p.wholesale is not distinct from w and p.ws_min is not distinct from m then continue; end if;
    if w is not null and w is distinct from p.wholesale and coalesce(p.is_parent, 0) = 0 and w < coalesce(p.cost, 0) then
      if cfg->>'below_cost' = 'block' and not undo_ then perform bp_raise('WS_BELOW_COST'); end if;
      below := true;
    end if;
    rows := rows || jsonb_build_array(jsonb_build_object('id', p.id, 'w', w, 'm', m, 'ow', p.wholesale, 'om', p.ws_min, 'name', p.name, 'price', p.price));
  end loop;
  if jsonb_array_length(rows) = 0 then return jsonb_build_object('changed', 0, 'before', '[]'::jsonb); end if;
  first_id := (rows->0->>'id')::uuid;
  perform bp_sw_rep(array['prod_price'], case when below and cfg->>'below_cost' = 'pin' and not undo_ then array['ws_below_cost'] else '{}' end,
                    bp_uuid_or_null(a->>'approvalId'), first_id);
  for it in select * from jsonb_array_elements(rows) loop
    before_ := before_ || jsonb_build_array(jsonb_build_object('id', it->>'id', 'wholesale', it->'ow', 'ws_min', it->'om'));
    update products set wholesale = nullif(it->>'w', '')::bigint, ws_min = nullif(it->>'m', '')::integer,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = (it->>'id')::uuid;
    n := n + 1;
  end loop;
  if n = 1 then
    perform bp_log('product.wholesale', 'edit', 'product', rows->0->>'id', rows->0->>'name',
      jsonb_strip_nulls(jsonb_build_object('price', (rows->0->>'price')::bigint, 'wholesale', nullif(rows->0->>'w', '')::bigint, 'was', nullif(rows->0->>'ow', '')::bigint,
        'ws_min', nullif(rows->0->>'m', '')::integer, 'undo', undo_, 'reason', nullif(a->>'reason', ''))));
  else
    perform bp_log('product.wholesale', 'edit', 'product', null, n::text, jsonb_build_object('changed', n, 'undo', undo_));
  end if;
  return jsonb_build_object('changed', n, 'before', before_);
end $$;

-- ============================================================================ sales:create: wholesale lines
do $$ declare d text; n text; ok_ boolean;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('bp_ws_line(p' in d) = 0 then
    n := replace(d, chr(13), '');
    -- the variables
    n := replace(n, 'lp bigint; ldisc bigint := 0; op_ bigint; ofx bigint := 0; ocfg jsonb := bp_offers_cfg();',
      'lp bigint; ldisc bigint := 0; op_ bigint; ofx bigint := 0; ocfg jsonb := bp_offers_cfg();' || chr(10) ||
      '  wcfg jsonb := bp_ws_cfg(); wmode text := case when a->>''priceMode'' = ''wholesale'' then ''wholesale'' end; wsp bigint; wsx bigint := 0; wsc boolean := false; wl jsonb; wlisted boolean; wany boolean := false;');
    n := replace(n, '  rate := bp_vat_rate();',
      '  if wmode is not null and not (wcfg->>''on'')::boolean then perform bp_raise(''WS_OFF''); end if;' || chr(10) || '  rate := bp_vat_rate();');
    -- the wholesale price of the line (a repair / customer order line keeps its own price); then no offer
    n := replace(n, 'lp := null; op_ := case when p.id is not null then bp_offer_price(p) end;' || chr(10) || '    if p.id is not null and nullif(it->>''listPrice'', '''') is not null',
      'lp := null; wsp := null;' || chr(10) ||
      '    if p.id is not null and (wcfg->>''on'')::boolean and not coalesce((it->>''loyGift'')::boolean, false) then' || chr(10) ||
      '      wl := bp_ws_line(p, qty, wmode, wcfg, bp_offer_price(p));' || chr(10) ||
      '      if wl ? ''err'' then perform bp_raise(wl->>''err''); end if;' || chr(10) ||
      '      wlisted := nullif(it->>''listPrice'', '''') is not null and round((it->>''listPrice'')::numeric) = p.price;' || chr(10) ||
      '      if wl ? ''wp'' then wsp := (wl->>''wp'')::bigint;' || chr(10) ||
      '      elsif wl ? ''none'' and wcfg->>''no_price'' = ''ask'' and wlisted and price > 0 and price < p.price then wsp := price; end if;' || chr(10) ||
      '      if wsp is not null and not (case when wlisted then price <= wsp else price = wsp end) then wsp := null; end if;' || chr(10) ||
      '    end if;' || chr(10) ||
      '    op_ := case when p.id is not null and wsp is null then bp_offer_price(p) end;' || chr(10) ||
      '    if wsp is not null then' || chr(10) ||
      '      lp := p.price; wany := true;' || chr(10) ||
      '      if price < wsp then' || chr(10) ||
      '        if r <> ''owner'' and not bp_can(''pos'', ''edit'') then price := wsp; else wsx := wsx + (wsp - price) * qty; ldisc := ldisc + (wsp - price) * qty; end if;' || chr(10) ||
      '      end if;' || chr(10) ||
      '      if wsp < coalesce(p.cost, 0) then' || chr(10) ||
      '        if wcfg->>''below_cost'' = ''block'' and r <> ''owner'' then perform bp_raise(''WS_BELOW_COST''); end if;' || chr(10) ||
      '        if wcfg->>''below_cost'' = ''pin'' then wsc := true; end if;' || chr(10) ||
      '      end if;' || chr(10) ||
      '    elsif p.id is not null and nullif(it->>''listPrice'', '''') is not null');
    n := replace(n, '''xk'', xk, ''bal'', bid);', '''xk'', xk, ''bal'', bid, ''ws'', wsp);');
    -- staff: a wholesale invoice needs limits.ws_sell (or a PIN), a wholesale price under the cost a PIN (pin); an F4
    -- discount on top of wholesale prices: blocked, always approved (pin) or under the usual limit (allow)
    n := replace(n, '  if r <> ''owner'' and ofx > 0 and ocfg->>''stack'' = ''block'' then',
      '  if r <> ''owner'' and (wsx > 0 or (disc > 0 and wany)) and wcfg->>''stack'' = ''block'' then perform bp_raise(''WS_EXTRA_BLOCKED''); end if;' || chr(10) ||
      '  if r <> ''owner'' and wmode is not null and not bp_lim_bool(''ws_sell'') then' || chr(10) ||
      '    if nullif(a->>''wsApprovalId'', '''') is null then return bp_fail(''WS_PIN'', jsonb_build_object(''actions'', jsonb_build_array(''ws_sell''))); end if;' || chr(10) ||
      '    perform bp_sw_rep(''{}'', array[''ws_sell''], bp_uuid_or_null(a->>''wsApprovalId''), sid);' || chr(10) ||
      '  end if;' || chr(10) ||
      '  if r <> ''owner'' and wsc then' || chr(10) ||
      '    if nullif(a->>''wsCostApprovalId'', '''') is null then return bp_fail(''WS_COST_PIN'', jsonb_build_object(''actions'', jsonb_build_array(''ws_below_cost''))); end if;' || chr(10) ||
      '    perform bp_sw_rep(''{}'', array[''ws_below_cost''], bp_uuid_or_null(a->>''wsCostApprovalId''), sid);' || chr(10) ||
      '  end if;' || chr(10) ||
      '  if r <> ''owner'' and ofx > 0 and ocfg->>''stack'' = ''block'' then');
    n := replace(n, 'if (ofx > 0 and ocfg->>''stack'' = ''pin'') or',
      'if (ofx > 0 and ocfg->>''stack'' = ''pin'') or ((wsx > 0 or (disc > 0 and wany)) and wcfg->>''stack'' = ''pin'') or');
    -- loyalty points: none on a wholesale invoice unless the shop says so
    n := replace(n, 'loyp := bp_loy_pre(a, sub - coalesce(fee_price, 0) - disc, disc);',
      'loyp := case when wmode is not null and not coalesce((wcfg->>''loyalty'')::boolean, false) then null else bp_loy_pre(a, sub - coalesce(fee_price, 0) - disc, disc) end;');
    n := replace(n, 'cash_received, cash_change, card_part)', 'cash_received, cash_change, card_part, price_mode, buyer_vat)');
    n := replace(n, 'crec, cchg, cpart);', 'crec, cchg, cpart, wmode, case when wmode is not null then bp_ws_buyer_vat(cphone) end);');
    n := replace(n, 'list_price, bal_id, xk, offer_price)', 'list_price, bal_id, xk, offer_price, ws_price)');
    n := replace(n, 'nullif(it->>''of'', '''')::bigint);', 'nullif(it->>''of'', '''')::bigint, nullif(it->>''ws'', '''')::bigint);');
    n := replace(n, '''custorder'', co.id,', '''custorder'', co.id, ''wholesale'', case when wmode is not null then true end,');
    ok_ := position('wcfg jsonb := bp_ws_cfg()' in n) > 0 and position('perform bp_raise(''WS_OFF'')' in n) > 0
      and position('wl := bp_ws_line(p, qty, wmode, wcfg, bp_offer_price(p));' in n) > 0 and position('elsif p.id is not null and nullif(it->>''listPrice''' in n) > 0
      and position('''bal'', bid, ''ws'', wsp)' in n) > 0 and position('WS_EXTRA_BLOCKED' in n) > 0 and position('wcfg->>''stack'' = ''pin'') or' in n) > 0
      and position('else bp_loy_pre(' in n) > 0 and position('card_part, price_mode, buyer_vat)' in n) > 0 and position('cpart, wmode, case when wmode' in n) > 0
      and position('offer_price, ws_price)' in n) > 0 and position('nullif(it->>''ws'', '''')::bigint)' in n) > 0 and position('''wholesale'', case when wmode' in n) > 0;
    if not ok_ then raise exception 'bp_sales_create: a wholesale step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ permissions: ws_sell (shared/perms.json), PIN actions
do $$ declare d text;
begin
  d := replace(pg_get_functiondef('bp_perms_normalize(jsonb)'::regprocedure), chr(13), '');
  if position('''ws_sell''' in d) = 0 then
    d := replace(d, '''bal_topup'',''loy_adjust'',', '''bal_topup'',''loy_adjust'',''ws_sell'',');
    if position('''ws_sell''' in d) = 0 then raise exception 'bp_perms_normalize: the bools list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_perm_preset(text)'::regprocedure);
  if position('ws_sell' in d) = 0 then
    -- the supervisor preset (anchored loosely: the branches file adds keys after "loy_redeem":true)
    d := regexp_replace(d, '("bal_topup":true,"bal_see":true,"loy_redeem":true[^}]*"prod_photo_replace":true)\\}', '\\1,"ws_sell":true}');
    if position('ws_sell' in d) = 0 then raise exception 'bp_perm_preset: the supervisor preset was not found'; end if;
    execute d;
  end if;
  d := replace(pg_get_functiondef('bp_auth_approve(jsonb)'::regprocedure), chr(13), '');
  if position('''ws_sell''' in d) = 0 then
    d := replace(d, '''bal_short'',''loy_redeem''', '''bal_short'',''ws_sell'',''ws_below_cost'',''offer_below_cost'',''loy_redeem''');
    if position('''ws_sell''' in d) = 0 then raise exception 'bp_auth_approve: the actions list was not found'; end if;
    execute d;
  end if;
end $$;
-- supervisors saved before this file get ws_sell from their preset
update staff_access sa set perms = jsonb_set(sa.perms, '{limits,ws_sell}', 'true'::jsonb)
 where sa.preset = 'supervisor' and sa.perms is not null and jsonb_typeof(sa.perms->'limits') = 'object' and not (sa.perms->'limits' ? 'ws_sell');

-- ============================================================================ sync: the new columns, sync_rules 34
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''ws_price''' in d) = 0 then
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''wholesale'',''ws_min'']');
    d := regexp_replace(d, '(when ''sales''\\s+then array\\[[^\\]]*)\\]', '\\1,''price_mode'',''buyer_vat'']');
    d := regexp_replace(d, '(when ''sale_items''\\s+then array\\[[^\\]]*)\\]', '\\1,''ws_price'']');
    if position('''ws_price''' in d) = 0 or position('''ws_min'']' in d) = 0 or position('''buyer_vat'']' in d) = 0 then
      raise exception 'bp_sync_cols: the products / sales / sale_items lists were not found';
    end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  -- never lowers it (the branches file 0094 sets 35)
  if d !~ '''sync_rules'', (3[4-9]|[4-9][0-9])' then
    d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 34');
    execute d;
  end if;
end $$;

-- ============================================================================ Reports: retail vs wholesale (preview 3)
create or replace function bp_reports_wholesale(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost(); f text := a->>'from'; t text := a->>'to'; t2 text; res jsonb := '{}'; m text;
begin
  if f is null or t is null then perform bp_raise('RANGE_REQUIRED'); end if;
  t2 := bp_add_days(t, 1);
  foreach m in array array['retail', 'wholesale'] loop
    res := res || jsonb_build_object(m, (select jsonb_build_object('count', count(*), 'sales', coalesce(sum(total), 0),
        'profit', case when sc then coalesce(sum(total - vat - cost_total), 0) end)
      from sales where status = 'paid' and deleted_at is null and sold_at >= f and sold_at < t2
        and (case when price_mode = 'wholesale' then 'wholesale' else 'retail' end) = m));
  end loop;
  return res || jsonb_build_object('top', coalesce((select jsonb_agg(x order by x.sales desc) from (
      select coalesce(nullif(customer_name, ''), customer_phone, '—') as name, count(*) as count, sum(total) as sales from sales
       where status = 'paid' and deleted_at is null and price_mode = 'wholesale' and sold_at >= f and sold_at < t2
       group by 1 order by 3 desc limit 5) x), '[]'));
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_set_wholesale(jsonb)', 'bp_ws_cfg()', 'bp_ws_price(products)', 'bp_ws_min(products)', 'bp_ws_line(products,integer,text,jsonb,bigint)', 'bp_ws_buyer_vat(text)', 'bp_reports_wholesale(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ============================================================================ shortcuts: Alt+J «قطاعي / جملة» (priceMode)
-- >>> GENERATED by scripts/gen-shortcuts-sql.mjs from shared/shortcuts.mjs (do not edit by hand)
create or replace function bp_shortcut_defaults() returns jsonb language sql immutable set search_path = public as $$
  select '{"help":{"combo":"F1","scope":"global"},"shortcuts":{"combo":"?","scope":"global"},"search":{"combo":"Ctrl+K","scope":"global"},"switchUser":{"combo":"Ctrl+Shift+L","scope":"global"},"close":{"combo":"Esc","scope":"global"},"clockIn":{"combo":"Ctrl+Shift+I","scope":"global"},"clockOut":{"combo":"Ctrl+Shift+O","scope":"global"},"newPurchase":{"combo":"Ctrl+Shift+P","scope":"global"},"newExpense":{"combo":"Ctrl+Shift+E","scope":"global"},"newInvoice":{"combo":"F7","scope":"pos"},"productSearch":{"combo":"F2","scope":"pos"},"customer":{"combo":"F3","scope":"pos"},"discount":{"combo":"F4","scope":"pos"},"holdInvoice":{"combo":"F8","scope":"pos"},"quickReturn":{"combo":"F6","scope":"pos"},"checkout":{"combo":"F9","scope":"pos"},"cardPay":{"combo":"F10","scope":"pos"},"printLast":{"combo":"F12","scope":"pos"},"sendWhatsapp":{"combo":"Alt+W","scope":"pos"},"clearItems":{"combo":"Ctrl+Delete","scope":"pos"},"clearInvoice":{"combo":"Alt+Delete","scope":"pos"},"removeLast":{"combo":"Ctrl+Backspace","scope":"pos"},"undoClear":{"combo":"Alt+Z","scope":"pos"},"signOutAll":{"combo":"Ctrl+Shift+Q","scope":"global"},"priceMode":{"combo":"Alt+J","scope":"pos"}}'::jsonb
$$;
create or replace function bp_shortcut_fixed() returns text[] language sql immutable set search_path = public as $$
  select array['Alt','Ctrl+F1','Ctrl+Shift+A','Ctrl+S','Ctrl+Shift+S','Alt+1','Alt+2','Alt+3','Alt+4','Ctrl+Enter','Ctrl+1','Ctrl+2','Ctrl+3','Ctrl+4','Ctrl+5','Ctrl+6','Ctrl+7','Ctrl+8','Ctrl+9','Alt+Y','Alt+N','Alt+P','Ctrl+Tab','Ctrl+Shift+Tab','Alt+PageDown','Alt+PageUp','Ctrl+F4']::text[]
$$;
create or replace function bp_shortcut_reserved() returns text[] language sql immutable set search_path = public as $$
  select array['Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+Y','Ctrl+A','Ctrl+P','Ctrl+R','F5','F11','Alt+F4','Ctrl+W','Tab','Enter','Ctrl+Shift+W','Ctrl+Shift+Z']::text[]
$$;
-- <<< GENERATED
`;export{e as default};
