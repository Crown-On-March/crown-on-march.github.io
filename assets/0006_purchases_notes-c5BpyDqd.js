const e=`-- Purchase invoices (the only normal way stock goes up) and shop notes.
-- Stock rule: a posted purchase adds one stock_moves row per item (id = uuidv5(item_id || ':in')),
-- cancelling adds the opposite move (id = uuidv5(item_id || ':void')), so PC and web never double count.

alter table profiles add column if not exists can_purchase boolean not null default false;

create or replace function bp_uuid5(name text) returns uuid language sql immutable set search_path = public, extensions as
$$ select extensions.uuid_generate_v5('6f1d3c4e-6a55-4b8e-9a51-0b0a2d7c9e11'::uuid, name) $$;

create table purchases (
  id uuid primary key, device_code text not null default 'W', purchase_no int not null,
  supplier text, supplier_invoice text, purchased_at text not null,
  payment_method text not null default 'cash' check (payment_method in ('cash','card','transfer','credit')),
  total bigint not null default 0, item_count int not null default 0, qty_total int not null default 0,
  status text not null default 'posted' check (status in ('posted','void')),
  expense_id uuid, photos jsonb not null default '[]', note text, created_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id(),
  unique (device_code, purchase_no)
);
create index on purchases(purchased_at);
create index on purchases(sync_xid);

create table purchase_items (
  id uuid primary key, purchase_id uuid not null references purchases(id),
  product_id uuid references products(id), name text not null, barcode text,
  qty int not null check (qty > 0), unit_cost bigint not null check (unit_cost >= 0), sale_price bigint,
  line_total bigint not null, is_new int not null default 0,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);
create index on purchase_items(purchase_id);
create index on purchase_items(product_id);
create index on purchase_items(sync_xid);

create table notes (
  id uuid primary key, title text, body text, color text not null default 'yellow',
  pinned int not null default 0, done int not null default 0, remind_at text, sale_id uuid,
  visibility text not null default 'all' check (visibility in ('all','private')),
  created_by uuid, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);
create index on notes(sync_xid);

insert into invoice_counters values ('PW', 1) on conflict do nothing;

do $$ declare t text; begin
  foreach t in array array['purchases','purchase_items','notes'] loop
    execute format('create trigger %I_xid before update on %I for each row execute function bp_touch_xid()', t, t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

-- ---------- purchases ----------
create or replace function bp_purchase_label(dev text, no int) returns text language sql immutable set search_path = public as
$$ select 'PI-' || case when dev = 'W' then '' else dev || '-' end || lpad(no::text, 4, '0') $$;

create or replace function bp_can_purchase() returns text language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
begin
  if r = 'staff' and not coalesce((select can_purchase from profiles where user_id = auth.uid()), false) then perform bp_raise('FORBIDDEN'); end if;
  return r;
end $$;

create or replace function bp_purchase_json(pid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select (to_jsonb(p) - 'sync_xid')
    || jsonb_build_object('label', bp_purchase_label(p.device_code, p.purchase_no),
       'items', coalesce((select jsonb_agg(to_jsonb(i) - 'sync_xid' order by i.created_at, i.id) from purchase_items i where i.purchase_id = p.id and i.deleted_at is null), '[]'))
  from purchases p where p.id = pid
$$;

-- a: {id?, supplier, supplierInvoice, date 'YYYY-MM-DD', paymentMethod, note, photos:['sb:...'], recordExpense (default true),
--     items:[{productId?, name, barcode, categoryId, qty, unitCost, salePrice}]}
create or replace function bp_purchases_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_can_purchase();
  pid uuid := coalesce(nullif(a->>'id','')::uuid, gen_random_uuid());
  it jsonb; p products; prod uuid; iid uuid; q int; uc bigint; sp bigint; nm text; bc text; isnew int;
  tot bigint := 0; cnt int := 0; qt int := 0; no int; cat uuid; eid uuid; pm text := coalesce(nullif(a->>'paymentMethod',''), 'cash');
  dt text;
begin
  if exists (select 1 from purchases where id = pid) then return bp_purchase_json(pid); end if; -- idempotent retry
  if jsonb_typeof(a->'items') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_PURCHASE'); end if;
  if pm not in ('cash','card','transfer','credit') then perform bp_raise('INVALID_PAYMENT'); end if;
  dt := case when coalesce(a->>'date','') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (a->>'date') || ' ' || substr(bp_now_local(), 12) else bp_now_local() end;
  update invoice_counters set next_no = next_no + 1 where device_code = 'PW' returning next_no - 1 into no;
  insert into purchases(id, device_code, purchase_no, supplier, supplier_invoice, purchased_at, payment_method, photos, note, created_by)
  values (pid, 'W', no, nullif(trim(a->>'supplier'),''), nullif(trim(a->>'supplierInvoice'),''), dt, pm,
          coalesce((select jsonb_agg(x) from jsonb_array_elements_text(coalesce(a->'photos','[]')) x where x like 'sb:%'), '[]'),
          nullif(trim(a->>'note'),''), auth.uid());

  for it in select * from jsonb_array_elements(a->'items') loop
    q := round((it->>'qty')::numeric); uc := round((it->>'unitCost')::numeric); sp := round(nullif(it->>'salePrice','')::numeric);
    if q is null or q <= 0 then perform bp_raise('INVALID_QTY'); end if;
    if uc is null or uc < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if sp is not null and sp < 0 then perform bp_raise('INVALID_PRICE'); end if;
    bc := nullif(trim(coalesce(it->>'barcode','')),''); nm := trim(coalesce(it->>'name','')); isnew := 0; p := null;
    if nullif(it->>'productId','') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
    elsif bc is not null then
      select * into p from products where barcode = bc and deleted_at is null limit 1;
    end if;
    if p.id is null then
      if nm = '' then perform bp_raise('NAME_REQUIRED'); end if;
      prod := gen_random_uuid(); isnew := 1;
      insert into products(id, name, category_id, barcode, price, cost, track_stock, stock, low_stock, active)
      values (prod, nm, nullif(it->>'categoryId','')::uuid, bc, coalesce(sp, uc), uc, 1, 0, 3, 1);
    else
      prod := p.id; nm := p.name;
      update products set cost = uc, price = coalesce(sp, price), track_stock = 1,
             barcode = coalesce(barcode, bc), active = 1, updated_at = now()
       where id = prod;
    end if;
    iid := gen_random_uuid();
    insert into purchase_items(id, purchase_id, product_id, name, barcode, qty, unit_cost, sale_price, line_total, is_new)
    values (iid, pid, prod, nm, bc, q, uc, sp, q * uc, isnew);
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
            (select x from jsonb_array_elements_text(coalesce(a->'photos','[]')) x where x like 'sb:%' limit 1), dt, auth.uid());
  end if;
  update purchases set total = tot, item_count = cnt, qty_total = qt, expense_id = eid where id = pid;
  insert into audit_log(user_id, action, detail) values (auth.uid(), 'purchase_create', jsonb_build_object('id', pid, 'total', tot));
  return bp_purchase_json(pid);
end $$;

create or replace function bp_purchases_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_can_purchase();
  f text := coalesce(a->>'from',''); t text := coalesce(a->>'to',''); q text := trim(coalesce(a->>'search',''));
begin
  return coalesce((select jsonb_agg(x order by x->>'purchased_at' desc) from (
    select (to_jsonb(p) - 'sync_xid') || jsonb_build_object('label', bp_purchase_label(p.device_code, p.purchase_no),
             'summary', (select string_agg(i.name, '، ' order by i.created_at) from purchase_items i where i.purchase_id = p.id)) x
    from purchases p
    where p.deleted_at is null and (r = 'owner' or p.created_by = auth.uid())
      and (f = '' or p.purchased_at >= f) and (t = '' or p.purchased_at < bp_add_days(t, 1))
      and (q = '' or p.supplier ilike '%'||q||'%' or p.supplier_invoice ilike '%'||q||'%'
           or bp_purchase_label(p.device_code, p.purchase_no) ilike '%'||q||'%'
           or exists (select 1 from purchase_items i where i.purchase_id = p.id and (i.name ilike '%'||q||'%' or i.barcode = q)))
    order by p.purchased_at desc limit 500) z), '[]');
end $$;

create or replace function bp_purchases_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_can_purchase(); pid uuid := (a #>> '{}')::uuid;
begin
  if r <> 'owner' and not exists (select 1 from purchases where id = pid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  return bp_purchase_json(pid);
end $$;

-- add photos later (owner or the person who created the purchase)
create or replace function bp_purchases_add_photo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_can_purchase(); pid uuid := (a->>'id')::uuid; ph text := a->>'photo';
begin
  if ph is null or ph not like 'sb:purchases/' || pid::text || '/%' then perform bp_raise('INVALID_PHOTO'); end if;
  if r <> 'owner' and not exists (select 1 from purchases where id = pid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  update purchases set photos = photos || to_jsonb(ph), updated_at = now() where id = pid and not photos ? ph;
  return bp_purchase_json(pid);
end $$;

create or replace function bp_purchases_void(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare pid uuid := (a #>> '{}')::uuid; p purchases; i purchase_items;
begin
  perform bp_require(array['owner']);
  select * into p from purchases where id = pid;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  if p.status <> 'void' then
    update purchases set status = 'void', updated_at = now() where id = pid;
    for i in select * from purchase_items where purchase_id = pid and deleted_at is null loop
      if i.product_id is not null then
        insert into stock_moves(id, product_id, change, reason, ref_id) values (bp_uuid5(i.id::text || ':void'), i.product_id, -i.qty, 'purchase_void', pid)
        on conflict (id) do nothing;
      end if;
    end loop;
    update expenses set deleted_at = now(), updated_at = now()
     where id = coalesce(p.expense_id, bp_uuid5(pid::text || ':expense')) and deleted_at is null;
    insert into audit_log(user_id, action, detail) values (auth.uid(), 'purchase_void', jsonb_build_object('id', pid));
  end if;
  return bp_purchase_json(pid);
end $$;

create or replace function bp_suppliers_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_can_purchase();
  return coalesce((select jsonb_agg(s order by n desc, s) from (
    select supplier s, count(*) n from purchases where supplier is not null and deleted_at is null group by supplier limit 200) z), '[]');
end $$;

-- the purchase screen needs the current cost for a scanned product (staff with can_purchase too)
create or replace function bp_purchases_lookup(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare code text := trim(a #>> '{}');
begin
  perform bp_can_purchase();
  return (select bp_product_json(p, c, true) from products p left join categories c on c.id = p.category_id
          where (p.barcode = code or p.id::text = code) and p.deleted_at is null order by p.active desc limit 1);
end $$;

-- ---------- notes ----------
create or replace function bp_notes_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); flt text := coalesce(a->>'filter','all');
begin
  return coalesce((select jsonb_agg((to_jsonb(n) - 'sync_xid') || jsonb_build_object('mine', n.created_by = auth.uid(),
            'due', n.remind_at is not null and n.done = 0 and n.remind_at <= bp_now_local(),
            'sale_label', (select s.device_code || '-' || s.invoice_no from sales s where s.id = n.sale_id))
          order by n.done, n.pinned desc, n.updated_at desc)
    from notes n
    where n.deleted_at is null and (n.visibility = 'all' or n.created_by = auth.uid())
      and (flt = 'all' or (flt = 'open' and n.done = 0) or (flt = 'done' and n.done = 1)
           or (flt = 'reminders' and n.remind_at is not null and n.done = 0)
           or (flt = 'due' and n.remind_at is not null and n.done = 0 and n.remind_at <= bp_now_local()))), '[]');
end $$;

-- a: {id?, new_id?, title, body, color, pinned, done, remind_at 'YYYY-MM-DD HH:MM[:SS]' or null, sale_id, visibility}
create or replace function bp_notes_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); nid uuid := nullif(a->>'id','')::uuid; n notes;
  col text := case when a->>'color' in ('yellow','blue','green','purple','red','gray') then a->>'color' else 'yellow' end;
  vis text := case when a->>'visibility' = 'private' then 'private' else 'all' end;
  rem text := nullif(trim(coalesce(a->>'remind_at','')),'');
begin
  if coalesce(trim(a->>'title'),'') = '' and coalesce(trim(a->>'body'),'') = '' then perform bp_raise('NOTE_EMPTY'); end if;
  if rem is not null then
    if rem !~ '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2}(:\\d{2})?)?$' then perform bp_raise('INVALID_DATE'); end if;
    rem := rpad(case when length(rem) = 10 then rem || ' 09:00' else rem end, 19, ':00');
  end if;
  if nid is not null then
    select * into n from notes where id = nid and deleted_at is null;
    if n.id is null then perform bp_raise('NOT_FOUND'); end if;
    if n.visibility = 'private' and n.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
    -- shared notes: anyone can edit text/done/pin; only the author may change visibility
    update notes set title = nullif(trim(a->>'title'),''), body = nullif(trim(a->>'body'),''), color = col,
      pinned = case when (a->>'pinned')::boolean then 1 else 0 end, done = case when (a->>'done')::boolean then 1 else 0 end,
      remind_at = rem, sale_id = nullif(a->>'sale_id','')::uuid,
      visibility = case when n.created_by = auth.uid() then vis else n.visibility end, updated_at = now()
    where id = nid;
  else
    nid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
    insert into notes(id, title, body, color, pinned, done, remind_at, sale_id, visibility, created_by, created_by_name)
    values (nid, nullif(trim(a->>'title'),''), nullif(trim(a->>'body'),''), col,
      case when (a->>'pinned')::boolean then 1 else 0 end, case when (a->>'done')::boolean then 1 else 0 end,
      rem, nullif(a->>'sale_id','')::uuid, vis, auth.uid(), (select display_name from profiles where user_id = auth.uid()))
    on conflict (id) do nothing;
  end if;
  return (select to_jsonb(x) - 'sync_xid' from notes x where id = nid);
end $$;

create or replace function bp_notes_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); nid uuid := (a #>> '{}')::uuid;
begin
  update notes set deleted_at = now(), updated_at = now()
   where id = nid and deleted_at is null and (created_by = auth.uid() or (r = 'owner' and visibility = 'all'));
  if not found then perform bp_raise('FORBIDDEN'); end if;
  return 'true';
end $$;

-- ---------- me: expose can_purchase; dashboard: month purchases ----------
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) from profiles p where user_id = auth.uid() and active
$$;

-- ---------- sync: add the new tables ----------
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
  end $$;

create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text;
  applied int := 0; rejected jsonb := '[]';
  rank constant text[] := bp_sync_tables();
begin
  perform bp_require(array['owner','device']);
  select * into me from profiles where user_id = auth.uid();

  for ch in
    select e from jsonb_array_elements(coalesce(a->'changes','[]')) e
    order by array_position(rank, e->>'table'), (e->'row'->>'created_at') nulls first
  loop
    t := ch->>'table';
    r := ch->'row';
    begin
      if t is null or not (t = any(rank)) then perform bp_raise('BAD_TABLE'); end if;
      cols := bp_sync_cols(t);
      key := case when t = 'settings' then 'key' else 'id' end;

      r := r || jsonb_build_object('updated_at', to_jsonb(least(coalesce((r->>'updated_at')::timestamptz, now()), now())));
      if r ? 'created_at' then
        r := r || jsonb_build_object('created_at', to_jsonb(least((r->>'created_at')::timestamptz, now())));
      end if;
      if t in ('sales','expenses','purchases','notes') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t in ('sales','purchases') then
        r := (r - 'customer_phone') || jsonb_build_object('device_code', coalesce(nullif(r->>'device_code',''), me.device_code, 'A'));
        if (r->>'device_code') in ('W','PW') then perform bp_raise('RESERVED_SERIES'); end if;
      end if;
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', c), ',') from unnest(cols) c);

      if t in ('sale_items','stock_moves','purchase_items') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        execute format('insert into sales (%s) select %s from jsonb_populate_record(null::sales, $1) on conflict (id) do update
                          set status = ''void'', updated_at = excluded.updated_at
                          where sales.status = ''paid'' and excluded.status = ''void''', collist, collist) using r;
      elsif t = 'purchases' then
        -- insert once; afterwards only posted -> void and new photos are accepted
        execute format('insert into purchases (%s) select %s from jsonb_populate_record(null::purchases, $1) on conflict (id) do update
                          set status = case when excluded.status = ''void'' then ''void'' else purchases.status end,
                              photos = (select coalesce(jsonb_agg(distinct x), ''[]'') from jsonb_array_elements(purchases.photos || excluded.photos) x),
                              updated_at = greatest(purchases.updated_at, excluded.updated_at)
                          where excluded.updated_at > purchases.updated_at', collist, collist) using r;
      else
        setlist := (select string_agg(format('%I = excluded.%I', c, c), ',') from unnest(cols) c where c not in ('id','key','created_at','created_by','created_by_name'));
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (%I) do update set %s
                          where excluded.updated_at > %I.updated_at',
                       t, collist, collist, t, key, setlist, t) using r;
      end if;
      applied := applied + 1;
    exception when others then
      rejected := rejected || jsonb_build_object('table', t, 'id', coalesce(r->>'id', r->>'key'), 'error', sqlerrm);
    end;
  end loop;

  insert into audit_log(user_id, action, detail)
    values (auth.uid(), 'sync_push', jsonb_build_object('applied', applied, 'rejected', jsonb_array_length(rejected)));
  return jsonb_build_object('applied', applied, 'rejected', rejected, 'server_time', now());
end $$;

-- ---------- storage: purchase photos live in the private attachments bucket under purchases/<id>/ ----------
-- (existing policies already allow owner/staff/device to read and upload in 'attachments')

-- ---------- grants ----------
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'bp\\_%' loop
    execute format('revoke all on function %s from public, anon', f.sig);
    if f.proname in ('bp_settings_get','bp_settings_save','bp_categories_list','bp_categories_save','bp_products_list','bp_products_by_barcode',
                     'bp_products_save','bp_products_delete','bp_products_adjust_stock','bp_sales_get','bp_sales_list','bp_sales_create','bp_sales_void',
                     'bp_expense_categories_list','bp_expense_categories_save','bp_expenses_list','bp_expenses_save','bp_expenses_delete',
                     'bp_dashboard_get','bp_reports_get','bp_me','bp_role','bp_sync_push','bp_sync_pull',
                     'bp_purchases_create','bp_purchases_list','bp_purchases_get','bp_purchases_add_photo','bp_purchases_void',
                     'bp_suppliers_list','bp_purchases_lookup','bp_notes_list','bp_notes_save','bp_notes_delete') then
      execute format('grant execute on function %s to authenticated', f.sig);
    else
      execute format('revoke all on function %s from authenticated', f.sig);
    end if;
  end loop;
end $$;
`;export{e as default};
