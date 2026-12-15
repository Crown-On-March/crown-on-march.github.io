const e=`-- 2.9 (Crown On March POS): offer prices «was 199, now 119» (approved previews offer-price 1-4, 2026-12-09; shared/offers.mjs).
--   * products.offer: the product's offer as JSON text {p, pct?, from?, end none|date|stock, to?, at?} (≤ 1000 chars).
--   * sale_items.offer_price: the offer price of a line sold under it (list_price keeps the catalogue price, 2.8).
--   * bp_offers_cfg / bp_offer_price: the shop's choices (sales_rules.offers) and a product's live offer price today.
--   * bp_products_set_offer: set / end the offer of one or many products (products › edit; staff the prod_price switch
--     or a PIN; an offer under the cost: warn | pin (actions offer_below_cost) | block) -> {changed, before} for the undo.
--   * bp_sales_create: a product with a live offer sells at it without edit_price or the discount right (not a
--     discount); an F4 discount under the offer counts as a discount and follows offers.stack (allow | pin | block).
--   * sync: products.offer, sale_items.offer_price (bp_sync_cols), bp_me sync_rules 32.
-- Paste in the Supabase SQL Editor after 0083 (it is safe to run twice).

alter table products add column if not exists offer text;
alter table sale_items add column if not exists offer_price bigint;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_offer_len') then
    alter table products add constraint products_offer_len check (offer is null or char_length(offer) <= 1000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sale_items_offer_price_ok') then
    alter table sale_items add constraint sale_items_offer_price_ok check (offer_price is null or offer_price >= 0);
  end if;
end $$;

-- the shop's choices (sales_rules.offers) with the defaults of shared/offers.mjs
create or replace function bp_offers_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := bp_sale_rules()->'offers';
begin
  if o is null or jsonb_typeof(o) <> 'object' then o := '{}'; end if;
  return jsonb_build_object(
    'on', coalesce(case when jsonb_typeof(o->'on') = 'boolean' then (o->>'on')::boolean end, true),
    'below_cost', case when o->>'below_cost' in ('warn','pin','block') then o->>'below_cost' else 'pin' end,
    'stack', case when o->>'stack' in ('allow','pin','block') then o->>'stack' else 'pin' end);
end $$;

-- a product's offer object (null when not valid)
create or replace function bp_offer_of(t text) returns jsonb language plpgsql immutable set search_path = public as $$
declare o jsonb;
begin
  if t is null or t !~ '^\\s*\\{' then return null; end if;
  begin o := t::jsonb; exception when others then return null; end;
  if jsonb_typeof(o->'p') <> 'number' or (o->>'p')::numeric < 0 or (o->>'p')::numeric <> round((o->>'p')::numeric) then return null; end if;
  return o;
end $$;

-- the offer price of a product today (Riyadh), or null when none is live (offerPrice() of shared/offers.mjs)
create or replace function bp_offer_price(p products) returns bigint language plpgsql stable set search_path = public as $$
declare o jsonb := bp_offer_of(p.offer); d text := bp_today(); op bigint;
begin
  if o is null or not coalesce((bp_offers_cfg()->>'on')::boolean, true) then return null; end if;
  op := (o->>'p')::bigint;
  if op >= p.price or coalesce(p.is_parent, 0) = 1 or p.kind = 'service' then return null; end if;
  if coalesce(o->>'from', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' and d < o->>'from' then return null; end if;
  if o->>'end' = 'date' and coalesce(o->>'to', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' and d > o->>'to' then return null; end if;
  if o->>'end' = 'stock' and p.track_stock = 1 and coalesce(p.stock, 0) <= 0 then return null; end if;
  return op;
end $$;

-- ============================================================================ products:setOffer
-- items: [{id, offer: {p, pct?, from?, end, to?} | null}]; approvalId; undo; reason -> {changed, before: [{id, offer}]}
create or replace function bp_products_set_offer(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare it jsonb; p products; o jsonb; nx jsonb; was jsonb; rows jsonb := '[]'; before_ jsonb := '[]'; n int := 0;
  cfg jsonb := bp_offers_cfg(); below boolean := false; endk text; fr text; tt text; pct numeric; first_id uuid; one_name text;
begin
  perform bp_need('products', 'edit');
  for it in select * from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) limit 5000 loop
    if jsonb_typeof(it) <> 'object' then continue; end if;
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null;
    if p.id is null then continue; end if;
    nx := null;
    if jsonb_typeof(it->'offer') = 'object' then
      if coalesce(p.is_parent, 0) = 1 or p.kind = 'service' then perform bp_raise('OFFER_NOT_ALLOWED'); end if;
      if not (cfg->>'on')::boolean then perform bp_raise('OFFER_OFF'); end if;
      o := it->'offer';
      if jsonb_typeof(o->'p') <> 'number' or (o->>'p')::numeric < 0 or (o->>'p')::numeric <> round((o->>'p')::numeric) then perform bp_raise('OFFER_PRICE_INVALID'); end if;
      if (o->>'p')::bigint >= p.price then perform bp_raise('OFFER_NOT_LOWER'); end if;
      endk := case when o->>'end' in ('none','date','stock') then o->>'end' else 'none' end;
      fr := nullif(o->>'from', ''); tt := nullif(o->>'to', '');
      if (fr is not null and fr !~ '^\\d{4}-\\d{2}-\\d{2}$') or (tt is not null and tt !~ '^\\d{4}-\\d{2}-\\d{2}$') then perform bp_raise('INVALID_DATE'); end if;
      if endk = 'date' and tt is null then perform bp_raise('OFFER_END_REQUIRED'); end if;
      if endk = 'date' and fr is not null and tt < fr then perform bp_raise('INVALID_DATE'); end if;
      pct := case when jsonb_typeof(o->'pct') = 'number' then (o->>'pct')::numeric end;
      if pct is not null and not (pct > 0 and pct < 100) then perform bp_raise('INVALID_INPUT'); end if;
      nx := jsonb_strip_nulls(jsonb_build_object('p', (o->>'p')::bigint, 'pct', pct, 'from', fr, 'end', endk,
              'to', case when endk = 'date' then tt end, 'at', coalesce(left(o->>'at', 30), to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
      if (nx->>'p')::bigint < coalesce(p.cost, 0) then
        if cfg->>'below_cost' = 'block' then perform bp_raise('OFFER_BELOW_COST'); end if;
        below := true;
      end if;
    end if;
    was := bp_offer_of(p.offer);
    if was is null and nx is null then continue; end if;
    if p.offer is not distinct from nx::text then continue; end if;
    rows := rows || jsonb_build_array(jsonb_build_object('id', p.id, 'nx', nx, 'was', was, 'name', p.name, 'price', p.price));
  end loop;
  if jsonb_array_length(rows) = 0 then return jsonb_build_object('changed', 0, 'before', '[]'::jsonb); end if;
  first_id := (rows->0->>'id')::uuid;
  perform bp_sw_rep(array['prod_price'], case when below and cfg->>'below_cost' = 'pin' and not coalesce((a->>'undo')::boolean, false) then array['offer_below_cost'] else '{}' end,
                    bp_uuid_or_null(a->>'approvalId'), first_id);
  for it in select * from jsonb_array_elements(rows) loop
    before_ := before_ || jsonb_build_array(jsonb_build_object('id', it->>'id', 'offer', it->'was'));
    update products set offer = case when jsonb_typeof(it->'nx') = 'object' then (it->'nx')::text end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = (it->>'id')::uuid;
    n := n + 1;
  end loop;
  if n = 1 then
    perform bp_log(case when jsonb_typeof(rows->0->'nx') = 'object' then 'product.offer' else 'product.offer_end' end, 'edit', 'product', rows->0->>'id', rows->0->>'name',
      jsonb_strip_nulls(jsonb_build_object('price', (rows->0->>'price')::bigint, 'offer', (rows->0->'nx'->>'p')::bigint, 'was', (rows->0->'was'->>'p')::bigint,
        'to', rows->0->'nx'->>'to', 'end', rows->0->'nx'->>'end', 'undo', coalesce((a->>'undo')::boolean, false), 'reason', nullif(a->>'reason', ''))));
  else
    perform bp_log(case when exists (select 1 from jsonb_array_elements(rows) r where jsonb_typeof(r->'nx') = 'object') then 'product.offer' else 'product.offer_end' end,
      'edit', 'product', null, n::text, jsonb_build_object('changed', n, 'undo', coalesce((a->>'undo')::boolean, false)));
  end if;
  return jsonb_build_object('changed', n, 'before', before_);
end $$;

-- ============================================================================ sales:create: offer lines
do $$ declare d text; n text;
  procedure_ok boolean;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('bp_offer_price(p)' in d) = 0 then
    n := d;
    -- the variables
    n := replace(n, 'lp bigint; ldisc bigint := 0;', 'lp bigint; ldisc bigint := 0; op_ bigint; ofx bigint := 0; ocfg jsonb := bp_offers_cfg();');
    -- the offer price of the line's product (a repair / customer order line keeps its own price)
    n := replace(n, 'lp := null;', 'lp := null; op_ := case when p.id is not null then bp_offer_price(p) end;');
    -- no discount right: a line under the price sells at the offer (when one is live), else at the price
    n := replace(n, 'price := p.price; -- no discount right: ignored, like the invoice discount',
                    'price := coalesce(op_, p.price); if op_ is not null then lp := p.price; end if; -- no discount right: ignored, like the invoice discount');
    -- with it: at the offer = not a discount; under the offer = only the part under it is a discount
    n := replace(n, 'lp := p.price; ldisc := ldisc + (p.price - price) * qty;',
                    'lp := p.price; if op_ is not null then price := least(price, op_); ofx := ofx + (op_ - price) * qty; ldisc := ldisc + (op_ - price) * qty; else ldisc := ldisc + (p.price - price) * qty; end if;');
    -- no listPrice sent: at the offer price (or without edit_price) the line is an offer line
    n := replace(n, 'elsif not can_price and p.id is not null then price := p.price; end if;',
                    'elsif p.id is not null and op_ is not null and (not can_price or price = op_) then price := op_; lp := p.price; elsif not can_price and p.id is not null then price := p.price; end if;');
    n := replace(n, '''lp'', lp, ''xk'', xk', '''lp'', lp, ''of'', case when lp is not null then op_ end, ''xk'', xk');
    -- an F4 discount on top of an offer: blocked, or always approved (pin), or under the usual limit (allow)
    n := replace(n, 'if r <> ''owner'' and (disc > 0 or ldisc > 0) then',
                    'if r <> ''owner'' and ofx > 0 and ocfg->>''stack'' = ''block'' then perform bp_raise(''OFFER_EXTRA_BLOCKED''); end if;' || chr(10) || '  if r <> ''owner'' and (disc > 0 or ldisc > 0) then');
    n := replace(n, 'if (disc + ldisc) * 100 > (sub + ldisc) * pct and not (',
                    'if (ofx > 0 and ocfg->>''stack'' = ''pin'') or (disc + ldisc) * 100 > (sub + ldisc) * pct and not (');
    n := replace(n, 'list_price, bal_id, xk)', 'list_price, bal_id, xk, offer_price)');
    n := replace(n, 'nullif(it->>''bal'', '''')::uuid, it->>''xk'');', 'nullif(it->>''bal'', '''')::uuid, it->>''xk'', nullif(it->>''of'', '''')::bigint);');
    -- every step must have been found
    procedure_ok := position('ocfg jsonb := bp_offers_cfg()' in n) > 0 and position('op_ := case when p.id is not null then bp_offer_price(p) end' in n) > 0
      and position('price := coalesce(op_, p.price); if op_ is not null' in n) > 0 and position('ofx := ofx + (op_ - price) * qty' in n) > 0
      and position('elsif p.id is not null and op_ is not null' in n) > 0 and position('''of'', case when lp is not null then op_ end' in n) > 0
      and position('OFFER_EXTRA_BLOCKED' in n) > 0 and position('(ofx > 0 and ocfg->>''stack'' = ''pin'')' in n) > 0
      and position('xk, offer_price)' in n) > 0 and position('nullif(it->>''of'', '''')::bigint)' in n) > 0;
    if not procedure_ok then raise exception 'bp_sales_create: an offer step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ sync: products.offer, sale_items.offer_price, sync_rules 32
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''offer_price''' in d) = 0 then
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''offer'']');
    d := regexp_replace(d, '(when ''sale_items''\\s+then array\\[[^\\]]*)\\]', '\\1,''offer_price'']');
    if position('''offer_price''' in d) = 0 or position(',''offer'']' in d) = 0 then raise exception 'bp_sync_cols: the products / sale_items lists were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 32');
  execute d;
end $$;

-- ============================================================================ label designer: offer layouts
-- '<type>_offer' layouts + the offer elements (old_price, offer_tag, offer_end) pass the labels check
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_labels_check(jsonb)'::regprocedure);
  if position('price_offer' in d) = 0 then
    n := replace(d, 'if k not in (''price'',''barcode_price'',''full'',''barcode'',''repair'') or jsonb_typeof(v) <> ''object'' then',
      'if k not in (''price'',''barcode_price'',''full'',''barcode'',''repair'',''price_offer'',''barcode_price_offer'',''full_offer'',''barcode_offer'') or jsonb_typeof(v) <> ''object'' then');
    n := replace(n, '''barcode'',''digits'',''date'',''dep''', '''barcode'',''digits'',''old_price'',''offer_tag'',''offer_end'',''date'',''dep''');
    if n = d or position('offer_tag' in n) = 0 or position('price_offer' in n) = 0 then raise exception 'bp_labels_check: the layout lists were not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_products_set_offer(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_offers_cfg()', 'bp_offer_of(text)', 'bp_offer_price(products)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
