const e=`-- 0007: security and ordering fixes found in review of the web/phone app.
-- Safe to run after 0005 and with or without 0006 (purchases): every reference to the purchases
-- table is dynamic. Re-runnable (create or replace / alter policy).
--
-- 1. Attachments bucket: staff may only read files of their OWN live expenses (expenses/<id>/...)
--    or, when 0006 is installed and they have can_purchase, of their own purchases (purchases/<id>/...).
--    Before, the SELECT policy let any member list and sign every file in the bucket (supplier invoices
--    with cost prices). Staff uploads are limited to those two folders, need can_expenses /
--    can_purchase, and can't add files to someone else's expense/purchase. Owner and device: whole bucket.
--    The bucket gets a 10 MB per-file limit.
-- 2. bp_expenses_save: staff can only attach 'sb:expenses/<this expense id>/<file>' (or keep the value
--    already stored on the row), so they can't point an expense at another file and open it.
-- 3. bp_sales_create:
--    * staff can't sell custom (non-catalogue) items: a custom item has a free price, which is how a
--      catalogue phone could be sold for 1.00 with no stock move. Raises CUSTOM_ITEM_OWNER_ONLY.
--    * line items get increasing created_at (now() + n ms) so receipts, the sales-list summary and the
--      Excel export list them in cart order (all lines used to share now() and fell back to random ids).
--   Everything else is unchanged from 0005.

-- ---------- 1. storage ----------
create schema if not exists bp_private; -- not exposed through PostgREST
revoke all on schema bp_private from public;
grant usage on schema bp_private to authenticated;

create or replace function bp_private.attachment_ok(obj text, for_write boolean, obj_owner text default null) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); me profiles; top text; oid_txt text; v_id uuid; n int; mine boolean;
begin
  if r in ('owner', 'device') then return true; end if;
  if r is distinct from 'staff' then return false; end if;
  -- staff: exactly <folder>/<uuid>/<file>
  top := split_part(obj, '/', 1); oid_txt := split_part(obj, '/', 2);
  if oid_txt !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or split_part(obj, '/', 3) = '' or split_part(obj, '/', 4) <> '' then return false; end if;
  v_id := oid_txt::uuid;
  select * into me from profiles where user_id = auth.uid();
  if top = 'expenses' then
    if for_write and not coalesce(me.can_expenses, false) then return false; end if;
    select count(*), bool_or(created_by = auth.uid() and deleted_at is null) into n, mine from expenses where id = v_id;
  elsif top = 'purchases' and to_regclass('public.purchases') is not null then
    if not coalesce((to_jsonb(me) ->> 'can_purchase')::boolean, false) then return false; end if;
    execute 'select count(*), bool_or(created_by = $2 and deleted_at is null) from public.purchases where id = $1'
      into n, mine using v_id, auth.uid();
  else
    return false;
  end if;
  -- a file for a row that doesn't exist yet may be uploaded (the app picks the id, uploads, then saves)
  -- and read back by its uploader only; once the row exists only its creator gets in.
  if n = 0 then return for_write or obj_owner = auth.uid()::text; end if;
  return coalesce(mine, false);
end $$;
revoke all on function bp_private.attachment_ok(text, boolean, text) from public, anon;
grant execute on function bp_private.attachment_ok(text, boolean, text) to authenticated;

alter policy "members read attachments" on storage.objects
  using (bucket_id = 'attachments' and bp_private.attachment_ok(name, false, owner_id));
alter policy "members upload attachments" on storage.objects
  with check (bucket_id = 'attachments' and bp_private.attachment_ok(name, true));

update storage.buckets set file_size_limit = 10485760
 where id = 'attachments' and (file_size_limit is null or file_size_limit > 10485760);

-- ---------- 2. bp_expenses_save ----------
create or replace function bp_expenses_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); eid uuid := nullif(a->>'id','')::uuid;
  amt bigint := round((a->>'amount')::numeric); spent text; att text := nullif(a->>'attachment','');
begin
  if r = 'staff' and not coalesce((select can_expenses from profiles where user_id = auth.uid()), false) then perform bp_raise('FORBIDDEN'); end if;
  if amt is null or amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  if nullif(a->>'category_id','') is null then perform bp_raise('CATEGORY_REQUIRED'); end if;
  if coalesce(a->>'payment_method','') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  spent := case when coalesce(a->>'date','') <> '' then (a->>'date') || ' ' || substr(bp_now_local(), 12) else bp_now_local() end;
  if eid is not null then
    if r = 'staff' and not exists (select 1 from expenses where id = eid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  else
    eid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
  end if;
  -- staff: only a file uploaded for this expense, or the attachment the row already has
  if r = 'staff' and att is not null
     and att is distinct from (select attachment from expenses where id = eid)
     and att !~ ('^sb:expenses/' || eid::text || '/[^/]+$') then
    perform bp_raise('INVALID_ATTACHMENT');
  end if;
  if nullif(a->>'id','') is not null then
    update expenses set category_id = (a->>'category_id')::uuid, amount = amt, description = nullif(a->>'description',''),
      payment_method = a->>'payment_method', attachment = att, spent_at = spent, updated_at = now() where id = eid;
  else
    insert into expenses(id,category_id,amount,description,payment_method,attachment,spent_at,created_by)
    values (eid, (a->>'category_id')::uuid, amt, nullif(a->>'description',''), a->>'payment_method', att, spent, auth.uid());
  end if;
  return to_jsonb(eid);
end $$;

-- ---------- 3. bp_sales_create ----------
create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]'; vr text; n int := 0; ts timestamptz;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if coalesce(a->>'paymentMethod','') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  select value into vr from settings where key = 'vat_rate';
  rate := case when not found then 15
               when coalesce(trim(vr), '') = '' then 0
               when trim(vr) ~ '^[0-9]+(\\.[0-9]+)?$' then trim(vr)::numeric
               else 15 end;
  for it in select * from jsonb_array_elements(a->'items') loop
    qty := round((it->>'qty')::numeric);
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    p := null; cost := 0; nm := it->>'name';
    if nullif(it->>'productId','') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      nm := p.name; cost := p.cost;
    elsif r = 'staff' then
      -- a custom item has a free price: staff would be setting prices / giving discounts
      perform bp_raise('CUSTOM_ITEM_OWNER_ONLY');
    end if;
    price := coalesce(round((it->>'price')::numeric), p.price);
    -- staff cannot change prices of catalogue items
    if r = 'staff' and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm,'') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm);
  end loop;
  disc := greatest(0, least(coalesce(round((a->>'discount')::numeric),0), sub));
  if r = 'staff' then disc := 0; end if;
  tot := sub - disc;
  vat := bp_jsround(tot * rate / (100 + rate));
  update invoice_counters set next_no = next_no + 1 where device_code = 'W' returning next_no - 1 into no;
  insert into sales(id,device_code,invoice_no,customer_name,subtotal,discount,total,vat,vat_rate,cost_total,payment_method,status,note,sold_at,created_by)
  values (sid,'W',no,nullif(a->>'customerName',''),sub,disc,tot,vat,rate,ctot,a->>'paymentMethod','paid',nullif(a->>'note',''),bp_now_local(),auth.uid());
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    -- cart order: line n is stamped now() + n ms (bp_sale_json orders by created_at, id)
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id,sale_id,product_id,name,qty,price,cost,line_total,created_at,updated_at)
    values (gen_random_uuid(), sid, nullif(it->>'pid','')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id,product_id,change,reason,ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  return bp_sale_json(sid, r = 'owner');
end $$;
`;export{e as default};
