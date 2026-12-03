const e=`-- 0009: fixes from review of purchase invoices and notes (0006). Run after 0006 and 0007.
-- Re-runnable (create or replace only). Applied to the live project 2026-11-28.
--
-- 1. bp_purchases_create
--    * retry with an existing id returns the invoice only to the owner or to the person who created it
--      (before: any staff with can_purchase who knew the id got supplier, totals and unit costs).
--    * photos must be files of THIS purchase ('sb:purchases/<id>/<file>'), as bp_purchases_add_photo
--      already requires; anything else raises INVALID_PHOTO (before: any sb: path, e.g. another
--      person's expense file, was kept and copied to the auto expense).
--    * staff cannot change the sale price of an existing product through a purchase (that reopened the
--      hole 0007 closed for sales: set price 0.01, then sell it). Their salePrice is ignored for
--      existing products and only used for products the invoice creates. The cost still updates.
--    * line items get increasing created_at (now() + n ms), so the detail view and the list summary
--      show them in the order they were entered (all lines used to share now()).
--    * the audit entry records each product's old and new cost / sale price.
-- 2. bp_notes_save: a create with a client chosen new_id (retry after a lost answer) returns the note
--    only when this call inserted it or the caller wrote it and it is not deleted. Before, any member
--    could read any note (private or deleted ones too) by sending its id as new_id.
-- 3. bp_sales_find_label: exact sale label ('A-1043', 'W-1001', '#A-1043') -> {id, label}, any date,
--    for owner and staff. Used to link a note to a sale; bp_sales_list only shows staff today's sales
--    and matches partial numbers. Returns no amounts.

-- ---------- 1. purchases ----------
create or replace function bp_purchases_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_can_purchase();
  pid uuid := coalesce(nullif(a->>'id','')::uuid, gen_random_uuid());
  it jsonb; p products; prod uuid; iid uuid; q int; uc bigint; sp bigint; nm text; bc text; isnew int;
  tot bigint := 0; cnt int := 0; qt int := 0; no int; cat uuid; eid uuid; pm text := coalesce(nullif(a->>'paymentMethod',''), 'cash');
  dt text; ph jsonb; n int := 0; ts timestamptz; prices jsonb := '[]';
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
  dt := case when coalesce(a->>'date','') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (a->>'date') || ' ' || substr(bp_now_local(), 12) else bp_now_local() end;
  update invoice_counters set next_no = next_no + 1 where device_code = 'PW' returning next_no - 1 into no;
  insert into purchases(id, device_code, purchase_no, supplier, supplier_invoice, purchased_at, payment_method, photos, note, created_by)
  values (pid, 'W', no, nullif(trim(a->>'supplier'),''), nullif(trim(a->>'supplierInvoice'),''), dt, pm, ph,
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

-- ---------- 2. notes ----------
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
    where id = nid
    returning * into n;
  else
    nid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
    insert into notes(id, title, body, color, pinned, done, remind_at, sale_id, visibility, created_by, created_by_name)
    values (nid, nullif(trim(a->>'title'),''), nullif(trim(a->>'body'),''), col,
      case when (a->>'pinned')::boolean then 1 else 0 end, case when (a->>'done')::boolean then 1 else 0 end,
      rem, nullif(a->>'sale_id','')::uuid, vis, auth.uid(), (select display_name from profiles where user_id = auth.uid()))
    on conflict (id) do nothing
    returning * into n;
    if n.id is null then
      -- the id exists already: only the author's own retry gets the row back
      select * into n from notes where id = nid and created_by = auth.uid() and deleted_at is null;
      if n.id is null then perform bp_raise('FORBIDDEN'); end if;
    end if;
  end if;
  return to_jsonb(n) - 'sync_xid';
end $$;

-- ---------- 3. sale by exact label ----------
create or replace function bp_sales_find_label(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  lbl text := upper(regexp_replace(trim(coalesce(case when jsonb_typeof(a) = 'object' then a->>'label' else a #>> '{}' end, '')), '^#', ''));
  m text[] := regexp_match(lbl, '^([A-Z]{1,3})-0*(\\d{1,9})$');
begin
  if m is null then return 'null'; end if;
  return coalesce((select jsonb_build_object('id', s.id, 'label', s.device_code || '-' || s.invoice_no)
                     from sales s where s.device_code = m[1] and s.invoice_no = m[2]::int and s.deleted_at is null limit 1), 'null');
end $$;

revoke all on function bp_purchases_create(jsonb) from public, anon;
revoke all on function bp_notes_save(jsonb) from public, anon;
revoke all on function bp_sales_find_label(jsonb) from public, anon;
grant execute on function bp_purchases_create(jsonb) to authenticated;
grant execute on function bp_notes_save(jsonb) to authenticated;
grant execute on function bp_sales_find_label(jsonb) to authenticated;
`;export{e as default};
