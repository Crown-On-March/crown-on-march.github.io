const e=`-- 1.9.9: duplicate barcodes tool, product variants, label type per product.
--   * products: label_type (the label printed for it), merged_into (a product merged into another keeps pointing at it,
--     so its sales and purchases count as the kept product's history), parent_id + attrs (a variant of a parent
--     product, attrs = JSON text {"storage":"128GB","color":"أسود"}), is_parent (a parent: not sold itself, no stock).
--   * sales_rules.products (bp_product_rules_check): dup_barcode block | warn | allow, dup_alert, merge_who owner | perm,
--     variants, picker popup | buttons, variant_barcode, presets.
--   * bp_products_save: the duplicate barcode rule (warn: BARCODE_DUP_WARN until sent again with force_dup), label_type.
--   * bp_products_dupe_info: invoices, last sale and purchases per product (the duplicate barcodes page).
--   * bp_dupes_merge_products: merge_who, merged_into, an undo record; bp_dupes_unmerge_product: undo within 7 days.
--   * bp_products_change_barcode: give one product of a duplicate group a new (or a new store-internal) barcode.
--   * bp_products_variants_save: a parent with its variants in one go.
--   * sync: the new product columns; bp_me reports sync_rules 21 (a 1.9.9 PC holds them back until then).
alter table products add column if not exists label_type text;
alter table products add column if not exists merged_into uuid;
alter table products add column if not exists parent_id uuid;
alter table products add column if not exists attrs text;
alter table products add column if not exists is_parent int not null default 0;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_label_type_ok') then
    alter table products add constraint products_label_type_ok check (label_type is null or label_type in ('price','barcode_price','full','barcode'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_is_parent_ok') then
    alter table products add constraint products_is_parent_ok check (is_parent in (0, 1));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_attrs_ok') then
    alter table products add constraint products_attrs_ok check (attrs is null or length(attrs) <= 400);
  end if;
end $$;
create index if not exists products_parent_idx on products(parent_id) where parent_id is not null;
create index if not exists products_merged_idx on products(merged_into) where merged_into is not null;

create or replace function bp_product_rules_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'dup_barcode' and coalesce(t->>'dup_barcode', '') not in ('block','warn','allow'))
     or (t ? 'merge_who' and coalesce(t->>'merge_who', '') not in ('owner','perm'))
     or (t ? 'picker' and coalesce(t->>'picker', '') not in ('popup','buttons'))
     or exists (select 1 from unnest(array['dup_alert','variants','variant_barcode']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')
     or (t ? 'presets' and (jsonb_typeof(t->'presets') <> 'array' or jsonb_array_length(t->'presets') > 8
         or exists (select 1 from jsonb_array_elements(t->'presets') p
                    where jsonb_typeof(p) <> 'object' or coalesce(p->>'key', '') !~ '^[a-z0-9_]{1,20}$'
                       or jsonb_typeof(p->'values') <> 'array' or jsonb_array_length(p->'values') > 30
                       or exists (select 1 from jsonb_array_elements(p->'values') v where jsonb_typeof(v) <> 'string' or length(trim(v #>> '{}')) not between 1 and 30)
                       or (p ? 'ar' and (jsonb_typeof(p->'ar') <> 'string' or length(p->>'ar') > 30))
                       or (p ? 'en' and (jsonb_typeof(p->'en') <> 'string' or length(p->>'en') > 30))))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
end $$;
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
  perform bp_trial_check(j->'trial'); -- b2
  perform bp_labels_check(j->'labels'); -- b7
  perform bp_product_rules_check(j->'products'); -- 1.9.9
  perform bp_data_io_check(j->'data_io'); -- b9
  perform bp_scan_check(j->'scan'); -- b10
  perform bp_orders_check(j->'orders'); -- f2
  perform bp_calendar_check(j->'calendar'); -- f3
  perform bp_brand_check(j->'brand'); -- 1.9.8 brand
end $$;
create or replace function bp_product_rules() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'dup_barcode', coalesce(nullif(bp_sale_rules()->'products'->>'dup_barcode', ''), 'block'),
    'merge_who', coalesce(nullif(bp_sale_rules()->'products'->>'merge_who', ''), 'owner'),
    'variants', coalesce((bp_sale_rules()->'products'->>'variants')::boolean, true),
    'variant_barcode', coalesce((bp_sale_rules()->'products'->>'variant_barcode')::boolean, true))
$$;
-- attrs: 1 to 4 keys, each a short string
create or replace function bp_attrs_ok(t text) returns boolean language plpgsql immutable set search_path = public as $$
declare j jsonb;
begin
  if t is null then return true; end if;
  begin j := t::jsonb; exception when others then return false; end;
  return jsonb_typeof(j) = 'object' and (select count(*) from jsonb_object_keys(j)) between 1 and 4
     and not exists (select 1 from jsonb_each(j) e where e.key !~ '^[a-z0-9_]{1,20}$' or jsonb_typeof(e.value) <> 'string' or length(trim(e.value #>> '{}')) not between 1 and 30);
end $$;
-- the barcode rule of Settings › Products: raise when it blocks (or warns and the save was not confirmed)
create or replace function bp_dup_barcode_guard(bc text, pid uuid, forced boolean) returns void language plpgsql stable set search_path = public as $$
declare m text := bp_product_rules()->>'dup_barcode';
begin
  if bc is null or m = 'allow' then return; end if;
  if not exists (select 1 from products where barcode = bc and deleted_at is null and id is distinct from pid) then return; end if;
  if m = 'warn' and forced then return; end if;
  perform bp_raise(case when m = 'warn' then 'BARCODE_DUP_WARN' else 'BARCODE_EXISTS' end);
end $$;
-- the next store-internal EAN-13 (209 + 9 digits + check digit); the caller holds the bp_internal_barcode lock
create or replace function bp_next_internal_barcode() returns text language plpgsql volatile set search_path = public as $$
declare n bigint; bc text;
begin
  select coalesce(max(substr(barcode, 4, 9)::bigint), 0) + 1 into n from products where barcode ~ '^209[0-9]{10}$';
  bc := '209' || lpad(n::text, 9, '0');
  return bc || bp_ean_check(bc);
end $$;

create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := nullif(a->>'id','')::uuid; bc text := nullif(trim(coalesce(a->>'barcode','')),'');
  v_price bigint := round((a->>'price')::numeric); stk int := coalesce(round((a->>'stock')::numeric),0)::int;
  op text := nullif(a->>'operator', ''); lt text := nullif(a->>'label_type', ''); old products;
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
  if pid is not null then
    update products set name = trim(a->>'name'), category_id = nullif(a->>'category_id','')::uuid, barcode = bc, price = v_price,
      cost = case when bp_see_cost() then coalesce(round((a->>'cost')::numeric),0) else cost end,
      track_stock = case when is_parent = 1 then 0 when (a->>'track_stock')::boolean then 1 else 0 end,
      low_stock = coalesce(round((a->>'low_stock')::numeric),3), active = case when (a->>'active') = 'false' then 0 else 1 end,
      operator = case when a ? 'operator' then op else operator end,
      label_type = case when a ? 'label_type' then lt else label_type end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
  else
    pid := gen_random_uuid();
    insert into products(id,name,category_id,barcode,price,cost,track_stock,stock,low_stock,active,operator,label_type)
    values (pid, trim(a->>'name'), nullif(a->>'category_id','')::uuid, bc, v_price, coalesce(round((a->>'cost')::numeric),0),
      case when (a->>'track_stock')::boolean then 1 else 0 end, 0, coalesce(round((a->>'low_stock')::numeric),3),
      case when (a->>'active') = 'false' then 0 else 1 end, op, lt);
    if stk <> 0 then insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, stk, 'opening'); end if;
  end if;
  perform set_config('bp.reason', '', true);
  return to_jsonb(pid);
end $$;

-- {ids: [..]} -> [{id, invoices, last_sold, purchases}] (a merged product's history counts for the one it went into)
create or replace function bp_products_dupe_info(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare ids uuid[];
begin
  perform bp_need('products', 'view');
  select array_agg(distinct bp_uuid_or_null(x)) into ids from jsonb_array_elements_text(case when jsonb_typeof(a->'ids') = 'array' then a->'ids' else '[]' end) x;
  if ids is null or array_position(ids, null) is not null or cardinality(ids) > 500 then perform bp_raise('INVALID_INPUT'); end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', p.id,
      'invoices', (select count(distinct si.sale_id) from sale_items si join sales s on s.id = si.sale_id
                    where si.deleted_at is null and s.deleted_at is null and s.status <> 'void'
                      and (si.product_id = p.id or si.product_id in (select m.id from products m where m.merged_into = p.id))),
      'last_sold', (select max(s.sold_at) from sale_items si join sales s on s.id = si.sale_id
                    where si.deleted_at is null and s.deleted_at is null and s.status <> 'void'
                      and (si.product_id = p.id or si.product_id in (select m.id from products m where m.merged_into = p.id))),
      'purchases', (select count(distinct pi.purchase_id) from purchase_items pi join purchases pu on pu.id = pi.purchase_id
                    where pi.deleted_at is null and pu.deleted_at is null and pu.status <> 'void'
                      and (pi.product_id = p.id or pi.product_id in (select m.id from products m where m.merged_into = p.id)))))
    from products p where p.id = any (ids)), '[]'::jsonb);
end $$;

create or replace function bp_dupes_merge_products(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare keep_ uuid := bp_uuid_or_null(a->>'keep'); drop_ uuid[]; k products; p products; n int; moved int := 0; bc text; names text;
  undo jsonb := '[]'; lid uuid;
begin
  if bp_product_rules()->>'merge_who' = 'owner' then perform bp_require(array['owner']); else perform bp_need('products', 'delete'); end if;
  select array_agg(distinct x) into drop_ from (select bp_uuid_or_null(e) x from jsonb_array_elements_text(case when jsonb_typeof(a->'drop') = 'array' then a->'drop' else '[]' end) e) q where x is distinct from keep_;
  if keep_ is null or drop_ is null or array_position(drop_, null) is not null or cardinality(drop_) > 20 then perform bp_raise('INVALID_INPUT'); end if;
  select * into k from products where id = keep_ and deleted_at is null for update;
  select count(*) into n from products where id = any (drop_) and deleted_at is null and is_parent = 0;
  if k.id is null or k.is_parent = 1 or n <> cardinality(drop_) then perform bp_raise('NOT_FOUND'); end if;
  bc := k.barcode;
  for p in select * from products where id = any (drop_) order by created_at for update loop
    undo := undo || jsonb_build_object('id', p.id, 'barcode', p.barcode, 'stock', case when p.track_stock = 1 then coalesce(p.stock, 0) else 0 end);
    if p.track_stock = 1 and coalesce(p.stock, 0) <> 0 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), p.id, -p.stock, 'merge', keep_);
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), keep_, p.stock, 'merge', p.id);
      moved := moved + p.stock;
    end if;
    if bc is null and p.barcode is not null then bc := p.barcode; end if;
    update products set deleted_at = now(), barcode = null, merged_into = keep_, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = p.id;
  end loop;
  select string_agg(name, '، ' order by created_at) into names from products where id = any (drop_);
  update products set barcode = bc, track_stock = case when moved <> 0 then 1 else track_stock end, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = keep_;
  lid := bp_log('product.merge', 'merge', 'product', keep_::text, k.name, jsonb_build_object('merged', names, 'stock', moved,
    'undo', jsonb_build_object('drop', undo, 'barcode', k.barcode, 'track_stock', k.track_stock)));
  return jsonb_build_object('id', keep_, 'merged', cardinality(drop_), 'stock', moved, 'log_id', lid);
end $$;

-- {log_id}: undo a merge made in the last 7 days (the merged products come back with their barcode and stock)
create or replace function bp_dupes_unmerge_product(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l activity_log; u jsonb; d jsonb; keep_ uuid; n int := 0; q int;
begin
  if bp_product_rules()->>'merge_who' = 'owner' then perform bp_require(array['owner']); else perform bp_need('products', 'delete'); end if;
  select * into l from activity_log where id = bp_uuid_or_null(a->>'log_id') and action = 'product.merge';
  if l.id is null then perform bp_raise('NOT_FOUND'); end if;
  if l.at < now() - interval '7 days' then perform bp_raise('UNDO_EXPIRED'); end if;
  u := l.details->'undo';
  if u is null or exists (select 1 from activity_log x where x.action = 'product.unmerge' and x.ref_id = l.id) then perform bp_raise('UNDO_DONE'); end if;
  keep_ := l.entity_id::uuid;
  perform 1 from products where id = keep_ for update;
  for d in select * from jsonb_array_elements(u->'drop') loop
    if not exists (select 1 from products where id = (d->>'id')::uuid and merged_into = keep_) then continue; end if;
    q := coalesce((d->>'stock')::int, 0);
    if q <> 0 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), keep_, -q, 'unmerge', (d->>'id')::uuid);
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (d->>'id')::uuid, q, 'unmerge', keep_);
    end if;
    update products set deleted_at = null, merged_into = null, barcode = nullif(d->>'barcode', ''), updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = (d->>'id')::uuid;
    n := n + 1;
  end loop;
  if n = 0 then perform bp_raise('UNDO_DONE'); end if;
  update products set barcode = nullif(u->>'barcode', ''), track_stock = coalesce((u->>'track_stock')::int, track_stock),
    updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = keep_;
  perform bp_log('product.unmerge', 'merge', 'product', keep_::text, l.entity_label, jsonb_build_object('restored', n), 'info', l.id);
  return jsonb_build_object('id', keep_, 'restored', n);
end $$;

-- {id, barcode | auto: true}: a new barcode for one product (the duplicate barcodes page)
create or replace function bp_products_change_barcode(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'id'); p products; bc text := nullif(trim(coalesce(a->>'barcode', '')), '');
begin
  perform bp_need('products', 'edit');
  select * into p from products where id = pid and deleted_at is null for update;
  if p.id is null or p.is_parent = 1 then perform bp_raise('NOT_FOUND'); end if;
  if coalesce((a->>'auto')::boolean, false) then
    perform pg_advisory_xact_lock(hashtext('bp_internal_barcode'));
    bc := bp_next_internal_barcode();
  elsif bc is null or length(bc) > 64 then perform bp_raise('INVALID_INPUT');
  else perform bp_dup_barcode_guard(bc, pid, coalesce((a->>'force_dup')::boolean, false));
  end if;
  update products set barcode = bc, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
  perform bp_log('product.update', 'edit', 'product', pid::text, p.name, jsonb_build_object('before', jsonb_build_object('barcode', p.barcode), 'after', jsonb_build_object('barcode', bc), 'reason', 'duplicate barcode'));
  return jsonb_build_object('id', pid, 'barcode', bc);
end $$;

-- {parent: {id?, name, category_id, label_type?}, order: [attr keys], variants: [{id?, attrs, barcode, price, cost, stock (new only), low_stock, active}]}
-- A product turned into a parent hands its stock to the first new variant.
create or replace function bp_products_variants_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pa jsonb := a->'parent'; pid uuid := bp_uuid_or_null(pa->>'id'); par products; v jsonb; vid uuid; nm text; bc text; at text;
  ord text[]; k text; first_new uuid; old_stock int := 0; out_ jsonb := '[]'; ex products; keys_ text[] := '{}'; ak text;
begin
  perform bp_need('products', case when pid is null then 'add' else 'edit' end);
  if not (bp_product_rules()->>'variants')::boolean then perform bp_raise('VARIANTS_OFF'); end if;
  if jsonb_typeof(pa) <> 'object' or trim(coalesce(pa->>'name', '')) = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if jsonb_typeof(a->'variants') <> 'array' or jsonb_array_length(a->'variants') not between 1 and 100 then perform bp_raise('INVALID_INPUT'); end if;
  select array_agg(x) into ord from jsonb_array_elements_text(case when jsonb_typeof(a->'order') = 'array' then a->'order' else '[]' end) x;
  perform pg_advisory_xact_lock(hashtext('bp_internal_barcode'));
  if pid is not null then
    select * into par from products where id = pid and deleted_at is null for update;
    if par.id is null or par.parent_id is not null then perform bp_raise('NOT_FOUND'); end if;
    if par.is_parent = 0 and par.track_stock = 1 then old_stock := coalesce(par.stock, 0); end if;
    update products set name = trim(pa->>'name'), category_id = coalesce(nullif(pa->>'category_id', '')::uuid, category_id), is_parent = 1, barcode = null,
      track_stock = 0, label_type = case when pa ? 'label_type' then nullif(pa->>'label_type', '') else label_type end,
      updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = pid;
    if old_stock <> 0 then insert into stock_moves(id, product_id, change, reason) values (gen_random_uuid(), pid, -old_stock, 'variant'); end if;
  else
    pid := gen_random_uuid();
    insert into products(id, name, category_id, barcode, price, cost, track_stock, stock, low_stock, active, is_parent, label_type)
    values (pid, trim(pa->>'name'), nullif(pa->>'category_id', '')::uuid, null, 0, 0, 0, 0, 0, 1, 1, nullif(pa->>'label_type', ''));
  end if;
  select * into par from products where id = pid;
  for v in select * from jsonb_array_elements(a->'variants') loop
    at := case when jsonb_typeof(v->'attrs') = 'object' then (v->'attrs')::text else v->>'attrs' end;
    if at is null or not bp_attrs_ok(at) then perform bp_raise('INVALID_INPUT'); end if;
    ak := (select string_agg(e.key || '=' || (e.value #>> '{}'), '|' order by e.key) from jsonb_each(at::jsonb) e);
    if ak = any (keys_) then perform bp_raise('VARIANT_DUP'); end if;
    keys_ := keys_ || ak;
    nm := trim(par.name);
    foreach k in array coalesce(ord, '{}'::text[]) || array(select key from jsonb_object_keys(at::jsonb) key where not (key = any (coalesce(ord, '{}'::text[])))) loop
      if at::jsonb ? k then nm := nm || ' ' || trim(at::jsonb->>k); end if;
    end loop;
    bc := nullif(trim(coalesce(v->>'barcode', '')), '');
    vid := bp_uuid_or_null(v->>'id');
    ex := null;
    if vid is not null then select * into ex from products where id = vid and parent_id = pid and deleted_at is null for update; end if;
    if bc is null and (bp_product_rules()->>'variant_barcode')::boolean then bc := coalesce(ex.barcode, bp_next_internal_barcode()); end if;
    if ex.id is null or bc is distinct from ex.barcode then perform bp_dup_barcode_guard(bc, ex.id, coalesce((a->>'force_dup')::boolean, false)); end if;
    if round((v->>'price')::numeric) is null or round((v->>'price')::numeric) < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if ex.id is not null then
      update products set name = nm, attrs = at, barcode = bc, price = round((v->>'price')::numeric),
        cost = case when bp_see_cost() then coalesce(round((v->>'cost')::numeric), 0) else cost end,
        low_stock = coalesce(round((v->>'low_stock')::numeric), low_stock), active = case when (v->>'active') = 'false' then 0 else 1 end,
        category_id = par.category_id, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = ex.id;
      vid := ex.id;
    else
      vid := gen_random_uuid();
      insert into products(id, name, category_id, barcode, price, cost, track_stock, stock, low_stock, active, parent_id, attrs, label_type)
      values (vid, nm, par.category_id, bc, round((v->>'price')::numeric), case when bp_see_cost() then coalesce(round((v->>'cost')::numeric), 0) else 0 end,
        1, 0, coalesce(round((v->>'low_stock')::numeric), 1), case when (v->>'active') = 'false' then 0 else 1 end, pid, at, null);
      if coalesce(round((v->>'stock')::numeric), 0) <> 0 then
        insert into stock_moves(id, product_id, change, reason) values (gen_random_uuid(), vid, round((v->>'stock')::numeric), 'opening');
      end if;
      if first_new is null then first_new := vid; end if;
    end if;
    out_ := out_ || jsonb_build_object('id', vid, 'name', nm, 'barcode', bc);
  end loop;
  if old_stock <> 0 then
    if first_new is null then perform bp_raise('INVALID_INPUT'); end if;
    insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), first_new, old_stock, 'variant', pid);
  end if;
  perform bp_log('product.variants', 'edit', 'product', pid::text, par.name, jsonb_build_object('variants', jsonb_array_length(out_), 'stock_moved', old_stock));
  return jsonb_build_object('id', pid, 'variants', out_);
end $$;

-- ============================================================================ sync: the new product columns, sync_rules 21
-- products:list leaves the parents (main products with variants) out unless asked (parents: true): the purchase,
-- label, order and repair pickers then only offer what can be bought, sold and counted
create or replace function bp_products_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need_catalogue(); sc boolean := bp_see_cost();
  s text := trim(coalesce(a->>'search','')); cat text := coalesce(a->>'categoryId','');
  inc boolean := coalesce((a->>'includeInactive')::boolean, false);
  par boolean := coalesce((a->>'parents')::boolean, false);
begin
  return coalesce((select jsonb_agg(bp_product_json(p, c, sc) order by p.name)
    from products p left join categories c on c.id = p.category_id
    where p.deleted_at is null and (inc or p.active = 1) and (par or coalesce(p.is_parent, 0) = 0)
      and (cat = '' or p.category_id::text = cat)
      and (s = '' or p.name ilike '%' || s || '%' or p.barcode = s)), '[]');
end $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator',
                                         'label_type','merged_into','parent_id','attrs','is_parent']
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
  end $$;
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 21,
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



do $$ declare f text; begin
  foreach f in array array['bp_product_rules_check(jsonb)','bp_sales_rules_check(jsonb)','bp_product_rules()','bp_attrs_ok(text)',
                           'bp_dup_barcode_guard(text,uuid,boolean)','bp_next_internal_barcode()','bp_sync_cols(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_products_save(jsonb)','bp_products_dupe_info(jsonb)','bp_dupes_merge_products(jsonb)','bp_dupes_unmerge_product(jsonb)',
                           'bp_products_change_barcode(jsonb)','bp_products_variants_save(jsonb)','bp_me(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
