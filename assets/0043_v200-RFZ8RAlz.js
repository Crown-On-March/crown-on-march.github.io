const e=`-- 2.0: view options (product sale stats), move under another product, manual order.
-- Apply at go-live, after 0042.

-- products:stats -> {product_id: {invoices, last_sale}} (variants add up into their parent)
create or replace function bp_products_stats(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need_catalogue();
begin
  return coalesce((select jsonb_object_agg(id, jsonb_build_object('invoices', n, 'last_sale', last_sale)) from (
    select coalesce(p.parent_id, p.id) id, count(distinct s.id) n, max(s.sold_at) last_sale
    from sale_items si join sales s on s.id = si.sale_id join products p on p.id = si.product_id
    where si.deleted_at is null and s.deleted_at is null and s.status <> 'void'
    group by coalesce(p.parent_id, p.id)
    union all
    select p.id, count(distinct s.id), max(s.sold_at)
    from sale_items si join sales s on s.id = si.sale_id join products p on p.id = si.product_id
    where si.deleted_at is null and s.deleted_at is null and s.status <> 'void' and p.parent_id is not null
    group by p.id) x), '{}'::jsonb);
end $$;

-- products:moveUnder {parent: {id} | {name, category_id}, items: [{id, attrs}], keep_names, move_category, order}
create or replace function bp_products_move_under(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pa jsonb := coalesce(a->'parent', '{}'); par products; pid uuid; created text := null; it jsonb; p products; at text; ak text;
  keys_ text[]; ord text[]; nm text; k text; undo jsonb := '[]'; lid uuid; n int := 0;
begin
  perform bp_need('products', 'edit');
  if jsonb_typeof(a->'items') <> 'array' or jsonb_array_length(a->'items') not between 1 and 100 then perform bp_raise('INVALID_INPUT'); end if;
  select array_agg(x) into ord from jsonb_array_elements_text(case when jsonb_typeof(a->'order') = 'array' then a->'order' else '[]' end) x;
  pid := bp_uuid_or_null(pa->>'id');
  if pid is not null then
    select * into par from products where id = pid and deleted_at is null for update;
    if par.id is null or par.parent_id is not null then perform bp_raise('NOT_FOUND'); end if;
    if par.is_parent = 0 then
      if (par.track_stock = 1 and coalesce(par.stock, 0) <> 0) or exists (select 1 from sale_items where product_id = pid) then perform bp_raise('PARENT_HAS_STOCK'); end if;
      update products set is_parent = 1, barcode = null, track_stock = 0, stock = 0, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
      created := 'converted';
    end if;
  else
    if trim(coalesce(pa->>'name', '')) = '' then perform bp_raise('NAME_REQUIRED'); end if;
    perform bp_need('products', 'add');
    pid := gen_random_uuid();
    insert into products(id, name, category_id, barcode, price, cost, track_stock, stock, low_stock, active, is_parent)
    values (pid, trim(pa->>'name'), nullif(pa->>'category_id', '')::uuid, null, 0, 0, 0, 0, 0, 1, 1);
    created := 'new';
  end if;
  select * into par from products where id = pid;
  select coalesce(array_agg((select string_agg(e.key || '=' || (e.value #>> '{}'), '|' order by e.key) from jsonb_each(x.attrs::jsonb) e)), '{}')
    into keys_ from products x where x.parent_id = pid and x.deleted_at is null and x.attrs is not null;
  for it in select * from jsonb_array_elements(a->'items') loop
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null for update;
    if p.id is null or p.parent_id is not null or p.is_parent = 1 or p.id = pid then perform bp_raise('NOT_FOUND'); end if;
    at := case when jsonb_typeof(it->'attrs') = 'object' then (it->'attrs')::text else it->>'attrs' end;
    if at is null or not bp_attrs_ok(at) then perform bp_raise('INVALID_INPUT'); end if;
    ak := (select string_agg(e.key || '=' || (e.value #>> '{}'), '|' order by e.key) from jsonb_each(at::jsonb) e);
    if ak = any (keys_) then perform bp_raise('VARIANT_DUP'); end if;
    keys_ := keys_ || ak;
    nm := trim(par.name);
    foreach k in array coalesce(ord, '{}'::text[]) || array(select key from jsonb_object_keys(at::jsonb) key where not (key = any (coalesce(ord, '{}'::text[])))) loop
      if at::jsonb ? k then nm := nm || ' ' || trim(at::jsonb->>k); end if;
    end loop;
    if coalesce((a->>'keep_names')::boolean, false) then nm := p.name; end if;
    update products set parent_id = pid, attrs = at, name = nm,
      category_id = case when coalesce((a->>'move_category')::boolean, false) then par.category_id else category_id end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
    undo := undo || jsonb_build_object('id', p.id, 'name', p.name, 'category_id', p.category_id);
    n := n + 1;
  end loop;
  lid := bp_log('product.move_under', 'edit', 'product', pid::text, par.name,
    jsonb_build_object('moved', n, 'created', created is not null, 'undo', jsonb_build_object('items', undo, 'created', created)));
  return jsonb_build_object('parent_id', pid, 'moved', n, 'log_id', lid);
end $$;

create or replace function bp_products_move_out(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare p products; nm text;
begin
  perform bp_need('products', 'edit');
  select * into p from products where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if p.id is null or p.parent_id is null then perform bp_raise('NOT_FOUND'); end if;
  nm := coalesce(nullif(trim(coalesce(a->>'name', '')), ''), p.name);
  update products set parent_id = null, attrs = null, name = nm, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
  perform bp_log('product.move_out', 'edit', 'product', p.id::text, nm, jsonb_build_object('from', p.parent_id));
  return jsonb_build_object('id', p.id);
end $$;

create or replace function bp_products_move_undo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l activity_log; u jsonb; it jsonb; n int := 0; pid uuid;
begin
  perform bp_need('products', 'edit');
  select * into l from activity_log where id = bp_uuid_or_null(a->>'log_id') and action = 'product.move_under';
  if l.id is null then perform bp_raise('NOT_FOUND'); end if;
  if l.at < now() - interval '7 days' then perform bp_raise('UNDO_EXPIRED'); end if;
  if exists (select 1 from activity_log x where x.action = 'product.move_undo' and x.ref_id = l.id) then perform bp_raise('UNDO_DONE'); end if;
  u := l.details->'undo'; pid := l.entity_id::uuid;
  for it in select * from jsonb_array_elements(coalesce(u->'items', '[]')) loop
    update products set parent_id = null, attrs = null, name = it->>'name', category_id = nullif(it->>'category_id', '')::uuid,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = (it->>'id')::uuid and parent_id = pid and deleted_at is null;
    if found then n := n + 1; end if;
  end loop;
  if not exists (select 1 from products where parent_id = pid and deleted_at is null) then
    if u->>'created' = 'converted' then
      update products set is_parent = 0, track_stock = 1, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
    elsif u->>'created' = 'new' then
      update products set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
    end if;
  end if;
  perform bp_log('product.move_undo', 'edit', 'product', pid::text, l.entity_label, jsonb_build_object('restored', n), 'info', l.id);
  return jsonb_build_object('restored', n);
end $$;

-- products:sort {ids: [...]} -> {changed}
create or replace function bp_products_sort(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare who text := coalesce(bp_sale_rules()->'order'->>'who', 'edit'); x text; i int := 0; n int := 0;
begin
  if who = 'owner' then perform bp_require(array['owner']); else perform bp_need('products', 'edit'); end if;
  if jsonb_typeof(a->'ids') <> 'array' or jsonb_array_length(a->'ids') not between 1 and 5000 then perform bp_raise('INVALID_INPUT'); end if;
  for x in select jsonb_array_elements_text(a->'ids') loop
    i := i + 1;
    update products set sort = i * 10, updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = bp_uuid_or_null(x) and deleted_at is null and sort is distinct from i * 10;
    if found then n := n + 1; end if;
  end loop;
  return jsonb_build_object('changed', n);
end $$;

-- category logos (2.0, previews c1/c2): a small picture per category / brand and its background, synced (sync_rules 22)
alter table categories add column if not exists logo text;
alter table categories add column if not exists logo_bg text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'categories_logo_ok') then
    alter table categories add constraint categories_logo_ok
      check (logo is null or (length(logo) <= 60000 and logo ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'));
  end if;
end $$;
-- {id?, name_ar, name_en?, color?, parent_id?, icon?, logo?, logo_bg?}: a parent must be a top-level category; one with brands stays on top
create or replace function bp_categories_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); pid uuid := bp_uuid_or_null(a->>'parent_id'); par categories;
  ic text := left(nullif(a->>'icon', ''), 16); lg text := nullif(a->>'logo', '');
  lb text := case when coalesce(a->>'logo_bg','') ~ '^(#[0-9a-fA-F]{6}|transparent)$' then a->>'logo_bg' end;
begin
  perform bp_need('products', 'edit');
  if coalesce(a->>'name_ar','') = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if lg is not null and (length(lg) > 60000 or lg !~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$') then perform bp_raise('PHOTO_INVALID'); end if;
  if pid is not null then
    select * into par from categories where id = pid and deleted_at is null;
    if par.id is null or par.parent_id is not null or par.id = cid then perform bp_raise('INVALID_INPUT'); end if;
    if cid is not null and exists (select 1 from categories where parent_id = cid and deleted_at is null) then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if cid is not null then
    update categories set name_ar = a->>'name_ar', name_en = coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      color = coalesce(nullif(a->>'color',''), '#2F55D4'), parent_id = pid, icon = ic, logo = lg, logo_bg = lb, updated_at = now() where id = cid;
  else
    cid := gen_random_uuid();
    insert into categories(id,name_ar,name_en,color,sort,parent_id,icon,logo,logo_bg) values (cid, a->>'name_ar', coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      coalesce(nullif(a->>'color',''), '#2F55D4'), (select coalesce(max(sort),0)+1 from categories), pid, ic, lg, lb);
  end if;
  perform bp_log('category.save', 'settings', 'category', cid::text, a->>'name_ar', jsonb_build_object('new', a->>'id' is null, 'parent_id', pid, 'logo', lg is not null));
  return to_jsonb(cid);
end $$;

-- ============================================================================ 2.0 barcode generator (previews b1/b2)
-- Settings in sales_rules.bcgen (shared/barcodegen.mjs). The web is series 9: prefix + 9 + running number (+ EAN check).
create or replace function bp_bc_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare o jsonb := coalesce(bp_sale_rules()->'bcgen', '{}'); f text; p text; sp text; ln int;
begin
  f := case when o->>'format' in ('ean13','code128','custom') then o->>'format' else 'ean13' end;
  p := upper(coalesce(o->>'prefix', case f when 'ean13' then '20' when 'code128' then 'BP' else '' end));
  if not (case f when 'ean13' then p ~ '^2[0-9]$' when 'code128' then p ~ '^[A-Z0-9-]{1,6}$' else p ~ '^[0-9]{0,6}$' end) then
    p := case f when 'ean13' then '20' when 'code128' then 'BP' else '' end;
  end if;
  sp := upper(coalesce(o->>'svc_prefix', ''));
  if sp <> '' and not (case f when 'ean13' then sp ~ '^2[0-9]$' when 'code128' then sp ~ '^[A-Z0-9-]{1,6}$' else sp ~ '^[0-9]{0,6}$' end) then sp := ''; end if;
  ln := least(14, greatest(8, coalesce(round((o->>'length')::numeric)::int, 12)));
  return jsonb_build_object('format', f, 'prefix', p, 'svc_prefix', sp, 'length', ln, 'services', coalesce((o->>'services')::boolean, true),
    'who', case when o->>'who' = 'owner' then 'owner' else 'edit' end);
end $$;
create or replace function bp_bc_width(c jsonb, pre text) returns int language sql immutable as $$
  select case c->>'format' when 'ean13' then 9 when 'code128' then 7 else greatest(2, (c->>'length')::int - length(pre) - 1) end
$$;
create or replace function bp_bc_make(c jsonb, n bigint, svc boolean) returns text language plpgsql immutable set search_path = public as $$
declare pre text := case when svc and c->>'svc_prefix' <> '' then c->>'svc_prefix' else c->>'prefix' end; w int; body text;
begin
  w := bp_bc_width(c, pre);
  body := pre || '9' || right(lpad(n::text, w, '0'), w);
  return case when c->>'format' = 'ean13' then body || bp_ean_check(body) else body end;
end $$;
-- the next free running number of the web series for this kind
create or replace function bp_bc_start(c jsonb, svc boolean) returns bigint language plpgsql stable set search_path = public as $$
declare pre text := case when svc and c->>'svc_prefix' <> '' then c->>'svc_prefix' else c->>'prefix' end; w int; head text; m bigint;
begin
  w := bp_bc_width(c, pre); head := pre || '9';
  select coalesce(max(substr(barcode, length(head) + 1, w)::bigint), 0) into m from products
   where left(barcode, length(head)) = head and length(barcode) = length(head) + w + case when c->>'format' = 'ean13' then 1 else 0 end
     and substr(barcode, length(head) + 1, w) ~ '^[0-9]+$';
  return m + 1;
end $$;
create or replace function bp_bc_may(c jsonb) returns void language plpgsql stable set search_path = public as $$
begin
  if c->>'who' = 'owner' then perform bp_require(array['owner']); else perform bp_need('products', 'edit'); end if;
end $$;
-- one free code of this kind (n moves past codes in use)
create or replace function bp_bc_take(c jsonb, svc boolean, inout n bigint, out code text) language plpgsql stable set search_path = public as $$
begin
  loop
    code := bp_bc_make(c, n, svc); n := n + 1;
    exit when not exists (select 1 from products where barcode = code and deleted_at is null);
  end loop;
end $$;

-- barcodes:preview {ids, keep} -> {items: [{id, name, service, old, code, skip}], next}
create or replace function bp_barcodes_preview(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_bc_cfg(); keep boolean := coalesce((a->>'keep')::boolean, true); p products; n0 bigint; n1 bigint; r record; out_ jsonb := '[]'; go boolean;
begin
  perform bp_bc_may(c);
  n0 := bp_bc_start(c, false); n1 := bp_bc_start(c, true);
  for p in select pr.* from jsonb_array_elements_text(case when jsonb_typeof(a->'ids') = 'array' then a->'ids' else '[]' end) with ordinality x(v, i)
            join products pr on pr.id = bp_uuid_or_null(x.v) and pr.deleted_at is null order by x.i loop
    go := p.is_parent = 0 and (p.track_stock = 1 or (c->>'services')::boolean) and (not keep or nullif(trim(coalesce(p.barcode, '')), '') is null);
    if go then
      if p.track_stock = 0 and c->>'svc_prefix' <> '' then select * into r from bp_bc_take(c, true, n1); n1 := r.n;
      else select * into r from bp_bc_take(c, false, n0); n0 := r.n; end if;
    end if;
    out_ := out_ || jsonb_build_object('id', p.id, 'name', p.name, 'service', p.track_stock = 0, 'old', p.barcode, 'code', case when go then r.code end,
      'skip', case when go then null when p.is_parent = 1 then 'parent' when p.track_stock = 0 and not (c->>'services')::boolean then 'service' else 'has' end);
  end loop;
  return jsonb_build_object('items', out_, 'next', (bp_bc_take(c, false, n0)).code);
end $$;

-- barcodes:generate {ids, keep} -> {items: [{id, code}], undo_until, log_id}
create or replace function bp_barcodes_generate(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_bc_cfg(); keep boolean := coalesce((a->>'keep')::boolean, true); p products; n0 bigint; n1 bigint; r record;
  items jsonb := '[]'; undo jsonb := '[]'; lid uuid; cnt int := 0;
begin
  perform bp_bc_may(c);
  if jsonb_typeof(a->'ids') <> 'array' or jsonb_array_length(a->'ids') not between 1 and 1000 then perform bp_raise('INVALID_INPUT'); end if;
  perform pg_advisory_xact_lock(hashtext('bp_internal_barcode'));
  n0 := bp_bc_start(c, false); n1 := bp_bc_start(c, true);
  for p in select pr.* from jsonb_array_elements_text(a->'ids') with ordinality x(v, i)
            join products pr on pr.id = bp_uuid_or_null(x.v) and pr.deleted_at is null order by x.i for update of pr loop
    continue when p.is_parent = 1 or (p.track_stock = 0 and not (c->>'services')::boolean) or (keep and nullif(trim(coalesce(p.barcode, '')), '') is not null);
    if p.track_stock = 0 and c->>'svc_prefix' <> '' then select * into r from bp_bc_take(c, true, n1); n1 := r.n;
    else select * into r from bp_bc_take(c, false, n0); n0 := r.n; end if;
    update products set barcode = r.code, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
    items := items || jsonb_build_object('id', p.id, 'code', r.code);
    undo := undo || jsonb_build_object('id', p.id, 'before', p.barcode, 'code', r.code);
    cnt := cnt + 1;
  end loop;
  if cnt = 0 then return jsonb_build_object('items', '[]'::jsonb, 'undo_until', null); end if;
  lid := bp_log('product.barcodes', 'edit', 'product', (items->0->>'id'), cnt::text, jsonb_build_object('count', cnt, 'format', c->>'format', 'undo', undo));
  return jsonb_build_object('items', items, 'undo_until', now() + interval '7 days', 'log_id', lid);
end $$;

-- barcodes:next {service} -> {code}
create or replace function bp_barcodes_next(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_bc_cfg(); svc boolean := coalesce((a->>'service')::boolean, false) and c->>'svc_prefix' <> '';
begin
  perform bp_bc_may(c);
  perform pg_advisory_xact_lock(hashtext('bp_internal_barcode'));
  return jsonb_build_object('code', (bp_bc_take(c, svc, bp_bc_start(c, svc))).code);
end $$;

-- barcodes:undo {log_id?} -> {restored}: this person's last batch, within 7 days; a code changed since is left alone
create or replace function bp_barcodes_undo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l activity_log; it jsonb; n int := 0;
begin
  perform bp_bc_may(bp_bc_cfg());
  select * into l from activity_log where action = 'product.barcodes' and actor_id = auth.uid()
     and (a->>'log_id' is null or id = bp_uuid_or_null(a->>'log_id'))
     and not exists (select 1 from activity_log x where x.action = 'product.barcodes_undo' and x.ref_id = activity_log.id)
   order by at desc limit 1;
  if l.id is null or l.at < now() - interval '7 days' then perform bp_raise('UNDO_EXPIRED'); end if;
  for it in select * from jsonb_array_elements(coalesce(l.details->'undo', '[]')) loop
    update products set barcode = nullif(it->>'before', ''), updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = (it->>'id')::uuid and barcode = it->>'code' and deleted_at is null;
    if found then n := n + 1; end if;
  end loop;
  perform bp_log('product.barcodes_undo', 'edit', 'product', l.entity_id, n::text, jsonb_build_object('restored', n), 'info', l.id);
  return jsonb_build_object('restored', n);
end $$;

-- barcodes:status -> {next, svc_next, range, undo}
create or replace function bp_barcodes_status(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_bc_cfg(); l activity_log; w int := bp_bc_width(c, c->>'prefix');
begin
  perform bp_require(array['owner','staff','device']);
  select * into l from activity_log where action = 'product.barcodes' and actor_id = auth.uid() and at > now() - interval '7 days'
     and not exists (select 1 from activity_log x where x.action = 'product.barcodes_undo' and x.ref_id = activity_log.id)
   order by at desc limit 1;
  return jsonb_build_object('next', (bp_bc_take(c, false, bp_bc_start(c, false))).code,
    'svc_next', case when c->>'svc_prefix' <> '' then (bp_bc_take(c, true, bp_bc_start(c, true))).code end,
    'range', jsonb_build_array(bp_bc_make(c, 1, false), bp_bc_make(c, (10::numeric ^ w)::bigint - 1, false)),
    'undo', case when l.id is not null then jsonb_build_object('count', (l.details->>'count')::int, 'until', l.at + interval '7 days', 'log_id', l.id) end);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_bc_cfg()','bp_bc_width(jsonb,text)','bp_bc_make(jsonb,bigint,boolean)','bp_bc_start(jsonb,boolean)','bp_bc_may(jsonb)','bp_bc_take(jsonb,boolean,bigint)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;

-- manual product order (2.0 reorder): products.sort, synced (bp_me sync_rules 22)
alter table products add column if not exists sort integer;
-- 2.0 item location (shared/location.mjs): place, shelf, row, box, synced
alter table products add column if not exists loc_place text, add column if not exists loc_shelf text,
  add column if not exists loc_row text, add column if not exists loc_box text;
create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon','logo','logo_bg']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator',
                                         'label_type','merged_into','parent_id','attrs','is_parent','sort','loc_place','loc_shelf','loc_row','loc_box']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part','customer_phone','review_ask']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at',
                                         'supplier_phone']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'staff_access'       then array['id','display_name','username','email','role','active','preset','perms','pin_hash','pin_set_at','phone','created_at','updated_at','deleted_at']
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
  select to_jsonb(p) || jsonb_build_object('sync_rules', 22,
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

-- 2.0 staff hub: leave for a person over a date range (added already approved; the person comes off the roster those
-- days), and the leave / swap list of a range. Same as electron/staff200.js.
create or replace function bp_staff_leave_add(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f text := bp_roster_date(a->>'from'); t text := bp_roster_date(coalesce(a->>'to', a->>'from'));
  ty text := case when coalesce(a->>'type','') ~ '^[a-z0-9_]{1,20}$' then a->>'type' else 'annual' end;
  uid uuid := bp_uuid_or_null(a->>'user_id'); nm text; d date; n int := 0; x roster;
  note text := left(nullif(trim(coalesce(a->>'note', '')), ''), 280);
begin
  if not bp_roster_edit() then perform bp_raise('FORBIDDEN'); end if;
  if t < f or (t::date - f::date) > 60 then perform bp_raise('INVALID_INPUT'); end if;
  select display_name into nm from staff_access where id = uid and deleted_at is null and role in ('owner','staff');
  if nm is null then perform bp_raise('NOT_FOUND'); end if;
  for d in select generate_series(f::date, t::date, interval '1 day')::date loop
    if exists (select 1 from roster_requests where deleted_at is null and kind = 'leave' and status = 'approved' and user_id = uid and work_date = d::text) then continue; end if;
    insert into roster_requests(id, kind, user_id, user_name, work_date, reason, status, decided_by, decided_by_name, decided_at)
    values (gen_random_uuid(), 'leave', uid, nm, d::text, '[' || ty || ']' || coalesce(' ' || note, ''), 'approved', auth.uid(), bp_actor_name(), bp_now_local());
    for x in select * from roster where deleted_at is null and user_id = uid and work_date = d::text loop
      perform bp_roster_clear(x.id, true);
    end loop;
    n := n + 1;
  end loop;
  perform bp_log('roster.leave_add', 'attendance', 'staff', uid::text, nm, jsonb_build_object('from', f, 'to', t, 'type', ty, 'days', n));
  return jsonb_build_object('added', n, 'days', (t::date - f::date) + 1);
end $$;

create or replace function bp_staff_leaves(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := coalesce(nullif(a->>'from', ''), '0000-01-01'); t text := coalesce(nullif(a->>'to', ''), '9999-12-31');
begin
  if not bp_roster_view() then perform bp_raise('FORBIDDEN'); end if;
  return coalesce((select jsonb_agg(to_jsonb(r) - 'sync_xid' order by r.work_date, r.created_at) from roster_requests r
    where r.deleted_at is null and r.work_date >= f and r.work_date <= t), '[]');
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_products_stats(jsonb)','bp_products_move_under(jsonb)','bp_products_move_out(jsonb)','bp_products_move_undo(jsonb)','bp_products_sort(jsonb)','bp_me(jsonb)','bp_staff_leave_add(jsonb)','bp_staff_leaves(jsonb)','bp_barcodes_preview(jsonb)','bp_barcodes_generate(jsonb)','bp_barcodes_next(jsonb)','bp_barcodes_undo(jsonb)','bp_barcodes_status(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ---------- 2.0 out-of-stock «Order» button (shared/orderbtn.mjs, electron/orders.js forProduct / quick) ----------
create or replace function bp_orderbtn_gate() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); c jsonb := bp_orders_cfg(); b jsonb := coalesce(bp_sale_rules()->'orderbtn', '{}');
  who text := coalesce(b->>'who', 'purchases'); ok boolean; send boolean;
begin
  if not (c->>'on')::boolean then perform bp_raise('ORDERS_OFF'); end if;
  if coalesce((b->>'on')::boolean, true) is not true then perform bp_raise('FORBIDDEN'); end if;
  send := r = 'owner' or (who <> 'owner' and c->>'who' = 'owner_purchases' and bp_can('purchases', 'add'));
  ok := r = 'owner' or who = 'all' or (who = 'purchases' and send);
  if not ok then perform bp_raise('FORBIDDEN'); end if;
  return c || jsonb_build_object('can_send', send, 'merge', coalesce((b->>'merge')::boolean, true), 'after', coalesce(b->>'after', 'ask'));
end $$;

create or replace function bp_orders_for_product(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_orderbtn_gate(); p products; see boolean := bp_see_cost(); sup jsonb; oth jsonb; op jsonb; sold bigint;
begin
  if coalesce(a->>'product_id', '') !~* '^[0-9a-f-]{36}$' then perform bp_raise('NOT_FOUND'); end if;
  select * into p from products where id = (a->>'product_id')::uuid and deleted_at is null;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  with r as (
    select trim(pu.supplier) nm, lower(trim(pu.supplier)) k, pu.supplier_phone ph, pu.purchased_at at, pi.unit_cost cost, pi.qty, pu.id pid, pu.created_at ca
    from purchase_items pi join purchases pu on pu.id = pi.purchase_id
    where pi.product_id = p.id and pu.status <> 'void' and pu.deleted_at is null and pi.deleted_at is null and coalesce(trim(pu.supplier), '') <> ''),
  g as (
    select k, count(distinct pid) times,
      (array_agg(nm order by at desc, ca desc))[1] nm, (array_agg(cost order by at desc, ca desc))[1] cost,
      (array_agg(qty order by at desc, ca desc))[1] qty, max(at) at,
      (array_agg(ph order by at desc, ca desc) filter (where ph is not null))[1] ph
    from r group by k)
  select coalesce(jsonb_agg(jsonb_build_object('name', g.nm, 'last_cost', case when see then g.cost end, 'last_at', g.at, 'last_qty', g.qty, 'times', g.times,
      'phone', coalesce(g.ph, (select ct.phone from contacts ct where ct.deleted_at is null and lower(trim(ct.name)) = g.k and ct.phone is not null limit 1)))
    order by g.at desc), '[]') into sup from g;
  select coalesce(jsonb_agg(jsonb_build_object('name', x.name, 'phone', x.phone) order by x.name), '[]') into oth from (
    select ct.name, ct.phone from contacts ct where ct.deleted_at is null and ct.cats like '%c0a70001-0000-4000-8000-000000000002%'
      and not exists (select 1 from jsonb_array_elements(sup) s where lower(trim(s->>'name')) = lower(trim(ct.name)))
    order by ct.name limit 100) x;
  select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'label', bp_order_label(o.device_code, o.order_no), 'supplier', o.supplier, 'status', o.status,
      'items', (select count(*) from purchase_order_items i where i.order_id = o.id and i.deleted_at is null),
      'has', exists (select 1 from purchase_order_items i where i.order_id = o.id and i.deleted_at is null and i.product_id = p.id)) order by o.created_at desc), '[]')
    into op from (select * from purchase_orders where deleted_at is null and status = 'draft' order by created_at desc limit 200) o;
  select coalesce(sum(si.qty), 0) into sold from sale_items si join sales s on s.id = si.sale_id
    where si.product_id = p.id and s.status = 'paid' and s.deleted_at is null and s.sold_at >= bp_add_days(bp_today(), -(c->>'lookback')::int);
  return jsonb_build_object('product', jsonb_build_object('id', p.id, 'name', p.name, 'barcode', p.barcode, 'stock', p.stock, 'low_stock', p.low_stock, 'track_stock', p.track_stock,
      'cost', case when see then p.cost end, 'sold', sold, 'lookback', (c->>'lookback')::int),
    'suppliers', sup, 'others', oth, 'open', op, 'can_send', c->'can_send', 'merge', c->'merge', 'after', c->'after', 'cover_days', (c->>'cover_days')::int);
end $$;

create or replace function bp_orders_quick(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_orderbtn_gate(); sup text := left(trim(coalesce(a->>'supplier', '')), 80); q numeric; p products; cost bigint; mrg boolean; o purchase_orders; items jsonb; hit boolean;
begin
  if sup = '' then perform bp_raise('SUPPLIER_REQUIRED'); end if;
  q := case when jsonb_typeof(a->'qty') = 'number' then (a->>'qty')::numeric end;
  if q is null or q <> round(q) or q < 1 or q > 100000 then perform bp_raise('INVALID_QTY'); end if;
  if coalesce(a->>'product_id', '') !~* '^[0-9a-f-]{36}$' then perform bp_raise('NOT_FOUND'); end if;
  select * into p from products where id = (a->>'product_id')::uuid and deleted_at is null;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  cost := case when jsonb_typeof(a->'unit_cost') = 'number' then (a->>'unit_cost')::numeric::bigint else p.cost end;
  mrg := coalesce((a->>'merge')::boolean, (c->>'merge')::boolean);
  if mrg then
    select * into o from purchase_orders where deleted_at is null and status = 'draft' and lower(trim(supplier)) = lower(sup) order by created_at desc limit 1 for update;
  end if;
  if o.id is not null then
    select coalesce(jsonb_agg(jsonb_build_object('product_id', i.product_id, 'name', i.name,
        'qty', i.qty + case when i.product_id = p.id then q::int else 0 end, 'unit_cost', case when i.product_id = p.id then cost else i.unit_cost end) order by i.created_at, i.id), '[]'),
      bool_or(i.product_id = p.id)
      into items, hit from purchase_order_items i where i.order_id = o.id and i.deleted_at is null;
    if not coalesce(hit, false) then items := items || jsonb_build_array(jsonb_build_object('product_id', p.id, 'name', p.name, 'qty', q::int, 'unit_cost', cost)); end if;
    return jsonb_build_object('merged', true, 'order', bp_order_put(jsonb_build_object('id', o.id, 'supplier', o.supplier,
      'supplier_phone', coalesce(o.supplier_phone, nullif(trim(a->>'supplier_phone'), '')), 'supplier_email', o.supplier_email, 'expected_at', o.expected_at, 'note', o.note, 'items', items), c, null, null));
  end if;
  return jsonb_build_object('merged', false, 'order', bp_order_put(jsonb_build_object('supplier', sup, 'supplier_phone', nullif(trim(a->>'supplier_phone'), ''),
    'items', jsonb_build_array(jsonb_build_object('product_id', p.id, 'qty', q::int, 'unit_cost', cost))), c, null, null));
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_orders_for_product(jsonb)','bp_orders_quick(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  execute 'revoke all on function bp_orderbtn_gate() from public, anon, authenticated';
end $$;


-- ---------- 2.0 purchase invoice: drafts and «save and match stock» (shared/purdraft.mjs, electron/drafts200.js) ----------
-- A draft changes nothing until it is saved with «save and match stock» (bp_purchases_create with draftId: the draft's
-- id becomes the invoice's id). Synced like contacts (last writer wins); items / photos are JSON text, as on the PC.
create table if not exists purchase_drafts (
  id uuid primary key, device_code text, supplier text, supplier_phone text, supplier_invoice text, doc_date text,
  payment_method text, note text, record_expense integer not null default 1, items text not null default '{}', photos text not null default '[]',
  total bigint not null default 0, item_count integer not null default 0, qty_total integer not null default 0,
  stock_done integer not null default 0, stock_at text, source text, order_id text,
  created_by text, created_by_name text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists purchase_drafts_sync_xid on purchase_drafts(sync_xid);
create or replace trigger purchase_drafts_xid before update on purchase_drafts for each row execute function bp_touch_xid();
alter table purchase_drafts enable row level security;
revoke all on purchase_drafts from anon, authenticated;

-- «save and match stock»: a counted shortage over the limit needs the owner
alter table approvals drop constraint if exists approvals_kind_check;
alter table approvals add constraint approvals_kind_check check (kind in ('discount','refund','return_window','stock_count'));
create or replace function bp_approval_kind(k text) returns text language plpgsql immutable as $$
begin
  if k is null or k not in ('discount','refund','return_window','stock_count') then perform bp_raise('INVALID_INPUT'); end if;
  return k;
end $$;

create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices','vaults','vault_moves','sale_vaults','day_closes','roster','roster_requests',
               'product_photos','contact_cats','contacts','repairs',
               'trial_resets','sales_archive','sales_archive_lines','purchase_orders','purchase_order_items','order_schedules','calendar_events',
               'purchase_drafts'] $$;

create or replace function bp_draft_json(d purchase_drafts) returns jsonb language sql stable set search_path = public as $$
  select (to_jsonb(d) - 'sync_xid') || jsonb_build_object('items', coalesce(nullif(d.items, '')::jsonb, '{}'), 'photos', coalesce(nullif(d.photos, '')::jsonb, '[]'),
    'stock_done', false, 'record_expense', d.record_expense <> 0)
$$;

create or replace function bp_drafts_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_need('purchases', 'view');
  return coalesce((select jsonb_agg(bp_draft_json(d) order by d.updated_at desc) from (
    select * from purchase_drafts where deleted_at is null order by updated_at desc limit 300) d), '[]');
end $$;

create or replace function bp_drafts_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare d purchase_drafts;
begin
  perform bp_need('purchases', 'view');
  select * into d from purchase_drafts where id = bp_id_arg(a) and deleted_at is null;
  if d.id is null then perform bp_raise('NOT_FOUND'); end if;
  return bp_draft_json(d);
end $$;

-- drafts:save {id?, supplier, supplierPhone, supplierInvoice, date, paymentMethod, note, recordExpense, photos, items, form, source, orderId}
create or replace function bp_drafts_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare did uuid := coalesce(bp_uuid_or_null(a->>'id'), gen_random_uuid()); it jsonb; items jsonb := '[]'; q numeric; uc numeric; sp numeric; nm text;
  tot bigint := 0; qt int := 0; ph jsonb; d purchase_drafts; pm text := coalesce(a->>'paymentMethod', 'cash'); src text := coalesce(a->>'source', 'manual');
begin
  perform bp_need('purchases', 'add');
  if exists (select 1 from purchases where purchases.id = did) then perform bp_raise('ALREADY_SAVED'); end if;
  if jsonb_typeof(a->'items') is distinct from 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_PURCHASE'); end if;
  if jsonb_array_length(a->'items') > 500 then perform bp_raise('INVALID_INPUT'); end if;
  for it in select value from jsonb_array_elements(a->'items') loop
    q := bp_num_or(it->>'qty', 'INVALID_QTY'); uc := bp_num_or(it->>'unitCost', 'INVALID_PRICE');
    sp := case when nullif(it->>'salePrice', '') is null then null else bp_num_or(it->>'salePrice', 'INVALID_PRICE') end;
    if q is null or q <= 0 or q <> trunc(q) then perform bp_raise('INVALID_QTY'); end if;
    if uc is null or uc < 0 or uc <> trunc(uc) or (sp is not null and (sp < 0 or sp <> trunc(sp))) then perform bp_raise('INVALID_PRICE'); end if;
    nm := left(trim(coalesce(it->>'name', '')), 200);
    if nm = '' and bp_uuid_or_null(it->>'productId') is null then perform bp_raise('NAME_REQUIRED'); end if;
    items := items || jsonb_build_object('productId', bp_uuid_or_null(it->>'productId'), 'name', nm, 'barcode', nullif(trim(coalesce(it->>'barcode', '')), ''),
      'categoryId', bp_uuid_or_null(it->>'categoryId'), 'qty', q::int, 'unitCost', uc::bigint, 'salePrice', sp::bigint);
    tot := tot + q::bigint * uc::bigint; qt := qt + q::int;
  end loop;
  ph := coalesce((select jsonb_agg(x) from (select x from jsonb_array_elements_text(case when jsonb_typeof(a->'photos') = 'array' then a->'photos' else '[]' end) x
          where length(x) < 300 limit 20) y), '[]');
  if pm not in ('cash','card','transfer','credit') then pm := 'cash'; end if;
  if src not in ('scan','scanner','upload','manual','order') then src := 'manual'; end if;
  select * into d from purchase_drafts where purchase_drafts.id = did;
  if d.id is not null then
    update purchase_drafts set supplier = nullif(trim(a->>'supplier'), ''), supplier_phone = nullif(trim(a->>'supplierPhone'), ''),
      supplier_invoice = nullif(trim(a->>'supplierInvoice'), ''), doc_date = case when coalesce(a->>'date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'date' end,
      payment_method = pm, note = nullif(trim(a->>'note'), ''), record_expense = case when a->>'recordExpense' = 'false' then 0 else 1 end,
      items = jsonb_build_object('items', items, 'form', case when jsonb_typeof(a->'form') = 'array' then a->'form' end)::text, photos = ph::text,
      total = tot, item_count = jsonb_array_length(items), qty_total = qt, source = coalesce(source, src),
      order_id = coalesce(bp_uuid_or_null(a->>'orderId')::text, order_id), deleted_at = null, updated_at = now()
     where purchase_drafts.id = d.id returning * into d;
  else
    insert into purchase_drafts(id, device_code, supplier, supplier_phone, supplier_invoice, doc_date, payment_method, note, record_expense, items, photos,
      total, item_count, qty_total, stock_done, source, order_id, created_by, created_by_name)
    values (did, 'W', nullif(trim(a->>'supplier'), ''), nullif(trim(a->>'supplierPhone'), ''), nullif(trim(a->>'supplierInvoice'), ''),
      case when coalesce(a->>'date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'date' end, pm, nullif(trim(a->>'note'), ''),
      case when a->>'recordExpense' = 'false' then 0 else 1 end, jsonb_build_object('items', items, 'form', case when jsonb_typeof(a->'form') = 'array' then a->'form' end)::text,
      ph::text, tot, jsonb_array_length(items), qt, 0, src, bp_uuid_or_null(a->>'orderId')::text, auth.uid()::text, bp_actor_name())
    returning * into d;
    perform bp_log('purchase.draft', 'purchase', 'purchase', d.id::text, coalesce(d.supplier, ''), jsonb_build_object('total', tot, 'items', d.item_count, 'source', src));
  end if;
  return bp_draft_json(d);
end $$;

create or replace function bp_drafts_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d purchase_drafts;
begin
  perform bp_need('purchases', 'add');
  update purchase_drafts set deleted_at = now(), updated_at = now() where id = bp_id_arg(a) and deleted_at is null returning * into d;
  if d.id is null then perform bp_raise('NOT_FOUND'); end if;
  perform bp_log('purchase.draft_delete', 'purchase', 'purchase', d.id::text, coalesce(d.supplier, ''), jsonb_build_object('total', d.total));
  return '{"ok":true}';
end $$;

-- drafts:matchInfo {ids} -> {id: {stock, track_stock, last_count_at, sold_since}}
create or replace function bp_drafts_match_info(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_need('purchases', 'add');
  return coalesce((select jsonb_object_agg(p.id, jsonb_build_object('stock', p.stock, 'track_stock', p.track_stock = 1, 'last_count_at', lc.at,
      'sold_since', coalesce((select sum(-m.change) from stock_moves m where m.product_id = p.id and m.reason = 'sale' and m.deleted_at is null and (lc.at is null or m.created_at > lc.at)), 0),
      'loc_place', p.loc_place, 'loc_shelf', p.loc_shelf, 'loc_row', p.loc_row, 'loc_box', p.loc_box))
    from products p
    left join lateral (select max(created_at) at from stock_moves m where m.product_id = p.id and m.reason = 'count' and m.deleted_at is null) lc on true
    where p.deleted_at is null and p.id in (select bp_uuid_or_null(x) from jsonb_array_elements_text(case when jsonb_typeof(a->'ids') = 'array' then a->'ids' else '[]' end) x limit 500)), '{}');
end $$;

create or replace function bp_purchases_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_can_purchase();
  dr purchase_drafts; pd jsonb := coalesce(bp_sale_rules()->'purdraft', '{}');
  pid uuid := coalesce(nullif(a->>'draftId','')::uuid, nullif(a->>'id','')::uuid, gen_random_uuid());
  oh int; sys int; short int := 0; counted jsonb := '[]';
  it jsonb; p products; prod uuid; iid uuid; q int; uc bigint; sp bigint; nm text; bc text; isnew int;
  tot bigint := 0; cnt int := 0; qt int := 0; no int; cat uuid; eid uuid; pm text := coalesce(nullif(a->>'paymentMethod',''), 'cash');
  dt text; ph jsonb; n int := 0; ts timestamptz; prices jsonb := '[]';
  sr jsonb := bp_sale_rules(); sname text := nullif(trim(coalesce(a->>'supplier', '')), ''); sphone text; -- 1.9.8 (b4)
begin
  if exists (select 1 from purchases where id = pid) then -- idempotent retry
    if r <> 'owner' and not exists (select 1 from purchases where id = pid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
    return bp_purchase_json(pid);
  end if;
  -- 2.0: saved from a draft (the draft's id is the invoice's id); «save and match stock» is for who the setting names
  if r <> 'owner' and coalesce(pd->>'who', 'purchases') = 'owner' then perform bp_raise('FORBIDDEN'); end if;
  if nullif(a->>'draftId','') is not null then
    select * into dr from purchase_drafts where id = pid and deleted_at is null;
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
    -- 2.0 «save and match stock»: how many were in the shop before this delivery; the difference is its own count move
    oh := case when coalesce(it->>'onHand', '') ~ '^\\d+$' then (it->>'onHand')::int end;
    if oh is null and nullif(it->>'onHand', '') is not null then perform bp_raise('INVALID_QTY'); end if;
    if oh is not null and p.id is not null and coalesce(p.track_stock, 0) = 1 then
      select stock into sys from products where id = prod;
      sys := coalesce(sys, 0);
      if oh <> sys then
        insert into stock_moves(id, product_id, change, reason, ref_id) values (bp_uuid5(iid::text || ':count'), prod, oh - sys, 'count', pid);
        counted := counted || jsonb_build_object('name', nm, 'system', sys, 'counted', oh, 'diff', oh - sys);
        if oh < sys then short := short + (sys - oh); end if;
      end if;
    end if;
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
  if short > 0 and r <> 'owner' and (coalesce(pd->>'approve', 'over5') = 'any' or (coalesce(pd->>'approve', 'over5') = 'over5' and short > 5)) then
    if bp_uuid_or_null(a->>'approvalId') is null then perform bp_raise('APPROVAL_REQUIRED'); end if;
    perform bp_approval_use(bp_uuid_or_null(a->>'approvalId'), 'stock_count', short, pid);
  end if;
  if dr.id is not null then update purchase_drafts set deleted_at = now(), updated_at = now() where id = dr.id; end if;
  if jsonb_array_length(counted) > 0 then
    perform bp_log('stock.count', 'stock', 'purchase', pid::text, null, jsonb_build_object('counted', counted, 'short', short));
  end if;
  insert into audit_log(user_id, action, detail) values (auth.uid(), 'purchase_create', jsonb_build_object('id', pid, 'total', tot, 'prices', prices));
  return bp_purchase_json(pid);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_drafts_list(jsonb)','bp_drafts_get(jsonb)','bp_drafts_save(jsonb)','bp_drafts_delete(jsonb)','bp_drafts_match_info(jsonb)','bp_purchases_create(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  execute 'revoke all on function bp_draft_json(purchase_drafts) from public, anon, authenticated';
end $$;

-- ---------- 2.0 item location (shared/location.mjs, electron/products200.js setLocation) ----------
create or replace function bp_products_location(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := coalesce(bp_sale_rules()->'location', '{}'); who text := coalesce(c->>'who', 'products'); r text := bp_require(array['owner','staff']);
  pid uuid := bp_uuid_or_null(a->>'id'); p products;
  pl text := nullif(left(trim(coalesce(a->>'place', '')), 12), ''); sh text := nullif(left(trim(coalesce(a->>'shelf', '')), 12), '');
  rw text := nullif(left(trim(coalesce(a->>'row', '')), 12), ''); bx text := nullif(left(trim(coalesce(a->>'box', '')), 12), '');
begin
  if coalesce((c->>'on')::boolean, true) is false then perform bp_raise('FORBIDDEN'); end if;
  if r <> 'owner' and (who = 'owner' or (who = 'products' and not bp_can('products', 'edit'))) then perform bp_raise('FORBIDDEN'); end if;
  if pid is null or (pl is not null and pl !~ '^[a-z0-9_-]{1,20}$') then perform bp_raise('INVALID_INPUT'); end if;
  select * into p from products where id = pid and deleted_at is null;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  if p.loc_place is not distinct from pl and p.loc_shelf is not distinct from sh and p.loc_row is not distinct from rw and p.loc_box is not distinct from bx then
    return '{"changed":false}';
  end if;
  update products set loc_place = pl, loc_shelf = sh, loc_row = rw, loc_box = bx, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
  perform bp_log('product.location', 'edit', 'product', pid::text, p.name, jsonb_build_object('before', concat_ws(' · ', p.loc_place, p.loc_shelf, p.loc_row, p.loc_box), 'after', concat_ws(' · ', pl, sh, rw, bx)));
  return '{"changed":true}';
end $$;
revoke all on function bp_products_location(jsonb) from public, anon;
grant execute on function bp_products_location(jsonb) to authenticated;
`;export{e as default};
