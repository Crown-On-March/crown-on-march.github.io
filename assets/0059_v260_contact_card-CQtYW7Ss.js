const e=`-- 2.6: the iPhone-style contact card (approved previews contact-card-previews A-G, 2026-12-05).
--   * contacts.extra: the card's extra fields as JSON text (labelled phones beyond phone / phone2, emails, addresses,
--     birthday, national ID / iqama, VAT number, tags, the shop's own fields, a small photo, the name in parts).
--     The app cleans it (shared/contact-fields.mjs cleanExtra); the cloud keeps only the known keys and caps the size.
--   * bp_contacts_save / bp_contacts_list / bp_contact_json learn extra (a save without extra keeps the saved one).
--   * bp_contacts_import: rows may carry extra and their own categories; mode skip (default) / add; a row with the id
--     of a saved contact replaces its fields (the screen merged it with the file's row first).
--   * bp_contacts_history: a contact's invoices, repairs and special orders for the card.
--   * sync: contacts.extra joins the synced columns, bp_me sync_rules 26.
-- Needs 0058 (sync_rules 25) first.

alter table contacts add column if not exists extra text not null default '{}';
-- a PC still on 2.2 sends contacts without extra (sync writes the missing column as null): keep what is saved
create or replace function bp_contacts_keep_extra() returns trigger language plpgsql set search_path = public as $$
begin
  if new.extra is null then
    new.extra := case when tg_op = 'UPDATE' then coalesce(old.extra, '{}') else '{}' end;
  end if;
  return new;
end $$;
drop trigger if exists contacts_keep_extra on contacts;
create trigger contacts_keep_extra before insert or update on contacts for each row execute function bp_contacts_keep_extra();

-- any jsonb -> the extra fields as stored: an object with the known keys only, at most 80 000 characters
create or replace function bp_contact_extra(x jsonb) returns text language plpgsql immutable set search_path = public as $$
declare o jsonb;
begin
  if x is null or jsonb_typeof(x) <> 'object' then return '{}'; end if;
  select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) into o from jsonb_each(x) e(k, v)
   where k = any (array['first','last','name_en','job','phone_label','phone2_label','phones','emails','addresses','birthday',
                        'national_id','vat_no','tags','custom','photo','color','lang'])
     and v is not null and v <> 'null'::jsonb;
  if length(o::text) > 80000 then perform bp_raise('TOO_LONG'); end if;
  return o::text;
end $$;
create or replace function bp_contact_extra_json(t text) returns jsonb language plpgsql immutable set search_path = public as $$
begin
  return case when t is null or t = '' then '{}'::jsonb else t::jsonb end;
exception when others then return '{}'::jsonb;
end $$;

create or replace function bp_contact_json(c contacts) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'phone2', c.phone2, 'company', c.company, 'note', c.note,
           'cats', coalesce(c.cats::jsonb, '[]'), 'extra', bp_contact_extra_json(c.extra), 'created_at', c.created_at, 'updated_at', c.updated_at,
           'last_at', s.last_at, 'visits', coalesce(s.visits, 0), 'spent', coalesce(s.spent, 0))
  from (select max(sold_at) last_at, count(*) visits, sum(total) spent from sales
         where customer_name = c.name and deleted_at is null and status <> 'void') s
$$;

create or replace function bp_contacts_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cat text := nullif(trim(coalesce(a->>'cat', '')), ''); q text := nullif(trim(coalesce(a->>'q', '')), ''); qp text;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'view');
  qp := bp_phone_key(q);
  return jsonb_build_object(
    'contacts', coalesce((select jsonb_agg(bp_contact_json(c) order by lower(c.name), c.id) from contacts c
       where c.deleted_at is null
         and (cat is null or c.cats::jsonb ? lower(cat))
         and (q is null or c.name ilike '%' || q || '%' or c.company ilike '%' || q || '%' or c.note ilike '%' || q || '%'
              or (bp_contact_extra_json(c.extra) - 'photo')::text ilike '%' || q || '%'
              or (length(qp) >= 3 and (bp_phone_key(c.phone) like '%' || qp || '%' or bp_phone_key(c.phone2) like '%' || qp || '%'
                   or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(bp_contact_extra_json(c.extra)->'phones') = 'array'
                                then bp_contact_extra_json(c.extra)->'phones' else '[]' end) p where bp_phone_key(p->>'v') like '%' || qp || '%'))))), '[]'::jsonb),
    'cats', coalesce((select jsonb_agg(to_jsonb(k) - 'sync_xid' || jsonb_build_object('count',
       (select count(*) from contacts c where c.deleted_at is null and c.cats::jsonb ? k.id::text)) order by k.sort, k.created_at, k.id)
       from bp_contact_cats_live() k), '[]'::jsonb));
end $$;

create or replace function bp_contacts_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(a->>'id'); old contacts; nm text := nullif(trim(coalesce(a->>'name', '')), '');
  ph text; ph2 text; dup contacts; cats_ jsonb; ex text;
begin
  perform bp_require(array['owner','staff']);
  if (a->>'id') is not null and cid is null then perform bp_raise('INVALID_ID'); end if;
  select * into old from contacts where id = cid;
  perform bp_need('customers', case when old.id is not null and old.deleted_at is null then 'edit' else 'add' end);
  if nm is null then perform bp_raise('NAME_REQUIRED'); end if;
  if length(nm) > 80 then perform bp_raise('NAME_TOO_LONG'); end if;
  ph := bp_phone_clean(a->>'phone'); ph2 := bp_phone_clean(a->>'phone2');
  if length(coalesce(a->>'company', '')) > 500 or length(coalesce(a->>'note', '')) > 500 then perform bp_raise('TOO_LONG'); end if;
  -- a caller that does not send extra (an older screen) keeps what is saved
  ex := case when a ? 'extra' then bp_contact_extra(a->'extra') else coalesce(old.extra, '{}') end;
  if ph is not null and not coalesce((a->>'allow_duplicate')::boolean, false)
     and not (old.id is not null and bp_phone_key(old.phone) = bp_phone_key(ph)) then
    select * into dup from contacts c where c.deleted_at is null and c.id is distinct from cid
       and (bp_phone_key(c.phone) = bp_phone_key(ph) or bp_phone_key(c.phone2) = bp_phone_key(ph)) limit 1;
    if dup.id is not null then
      return jsonb_build_object('bp_error', 'DUPLICATE_PHONE', 'contact_id', dup.id, 'contact_name', dup.name);
    end if;
  end if;
  cats_ := bp_contact_cats_check(a->'cats');
  if old.id is not null then
    update contacts set name = nm, phone = ph, phone2 = ph2, company = nullif(trim(coalesce(a->>'company', '')), ''),
      note = nullif(trim(coalesce(a->>'note', '')), ''), cats = cats_::text, extra = ex, deleted_at = null,
      updated_at = greatest(now(), contacts.updated_at + interval '1 millisecond') where id = old.id;
  else
    cid := coalesce(cid, gen_random_uuid());
    insert into contacts(id, name, phone, phone2, company, note, cats, extra, created_by)
      values (cid, nm, ph, ph2, nullif(trim(coalesce(a->>'company', '')), ''), nullif(trim(coalesce(a->>'note', '')), ''), cats_::text, ex, auth.uid());
  end if;
  return (select bp_contact_json(c) from contacts c where c.id = cid);
end $$;

create or replace function bp_contacts_import(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare rows_ jsonb := case when jsonb_typeof(a->'rows') = 'array' then a->'rows' else '[]' end; cats jsonb; rc jsonb; r jsonb; i int := 0;
  added int := 0; updated int := 0; skipped int := 0; errs jsonb := '[]'; nm text; ph text; ph2 text; rid uuid;
  mode_ text := case when a->>'mode' = 'add' then 'add' else 'skip' end;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'add');
  if jsonb_array_length(rows_) > 2000 then perform bp_raise('TOO_MANY_ROWS'); end if;
  if exists (select 1 from jsonb_array_elements(rows_) e where nullif(e->>'id', '') is not null) then perform bp_need('customers', 'edit'); end if;
  cats := bp_contact_cats_check(case when nullif(a->>'cat', '') is null then '[]'::jsonb else jsonb_build_array(a->>'cat') end);
  for r in select e from jsonb_array_elements(rows_) e loop
    i := i + 1;
    begin
      nm := nullif(trim(coalesce(r->>'name', '')), '');
      if nm is null then skipped := skipped + 1; continue; end if;
      ph := bp_phone_clean(r->>'phone'); ph2 := bp_phone_clean(r->>'phone2');
      rc := case when jsonb_typeof(r->'cats') = 'array' and jsonb_array_length(r->'cats') > 0
                 then bp_contact_cats_check(r->'cats' || case when nullif(a->>'cat', '') is null then '[]'::jsonb else jsonb_build_array(a->>'cat') end)
                 else cats end;
      rid := bp_uuid_or_null(r->>'id');
      if rid is not null and exists (select 1 from contacts c where c.id = rid and c.deleted_at is null) then
        update contacts set name = left(nm, 80), phone = ph, phone2 = ph2, company = nullif(trim(coalesce(r->>'company', '')), ''),
          note = nullif(trim(coalesce(r->>'note', '')), ''), cats = rc::text, extra = bp_contact_extra(r->'extra'),
          updated_at = greatest(now(), contacts.updated_at + interval '1 millisecond') where id = rid;
        updated := updated + 1; continue;
      end if;
      if mode_ = 'skip' and ph is not null and exists (select 1 from contacts c where c.deleted_at is null
           and (bp_phone_key(c.phone) = bp_phone_key(ph) or bp_phone_key(c.phone2) = bp_phone_key(ph))) then
        skipped := skipped + 1; continue;
      end if;
      insert into contacts(id, name, phone, phone2, company, note, cats, extra, created_by)
        values (gen_random_uuid(), left(nm, 80), ph, ph2, nullif(trim(coalesce(r->>'company', '')), ''), nullif(trim(coalesce(r->>'note', '')), ''),
                rc::text, bp_contact_extra(r->'extra'), auth.uid());
      added := added + 1;
    exception when others then
      errs := errs || jsonb_build_object('row', i, 'error', sqlerrm);
    end;
  end loop;
  return jsonb_build_object('added', added, 'updated', updated, 'skipped', skipped, 'errors', errs);
end $$;

-- a contact's invoices (by its name or one of its numbers), repairs and special orders (by contact or number)
create or replace function bp_contacts_history(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cid uuid := bp_uuid_or_null(coalesce(a->>'id', a#>>'{}')); c contacts; keys text[]; s jsonb; r jsonb; o jsonb;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'view');
  select * into c from contacts where id = cid and deleted_at is null;
  if c.id is null then perform bp_raise('NOT_FOUND'); end if;
  select array_agg(distinct k) into keys from (
    select bp_phone_key(c.phone) k union select bp_phone_key(c.phone2)
    union select bp_phone_key(p->>'v') from jsonb_array_elements(case when jsonb_typeof(bp_contact_extra_json(c.extra)->'phones') = 'array'
                                                then bp_contact_extra_json(c.extra)->'phones' else '[]' end) p) x where k is not null and k <> '';
  keys := coalesce(keys, array[]::text[]);
  with m as (
    select x.* from sales x where x.deleted_at is null and x.status <> 'void'
      and (x.customer_name = c.name or (x.customer_phone is not null and bp_phone_key(x.customer_phone) = any (keys))))
  select jsonb_build_object(
    'list', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'device_code', x.device_code, 'invoice_no', x.invoice_no,
              'invoice_label', x.device_code || '-' || x.invoice_no, 'sold_at', x.sold_at, 'total', x.total, 'status', x.status,
              'summary', (select string_agg(i.name, ' + ') from (select name from sale_items i where i.sale_id = x.id and i.deleted_at is null order by i.created_at, i.id limit 3) i),
              'lines', (select count(*) from sale_items i where i.sale_id = x.id and i.deleted_at is null)) order by x.sold_at desc)
              from (select * from m order by sold_at desc limit 50) x), '[]'::jsonb),
    'visits', (select count(*) from m), 'spent', coalesce((select sum(total) from m), 0), 'last_at', (select max(sold_at) from m)) into s;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'device_code', x.device_code, 'repair_no', x.repair_no, 'device', x.device, 'issue', x.issue,
           'status', x.status, 'price', x.price, 'created_at', x.created_at) order by x.created_at desc), '[]'::jsonb) into r
    from repairs x where x.deleted_at is null and (x.contact_id::text = c.id::text or (x.customer_phone is not null and bp_phone_key(x.customer_phone) = any (keys)));
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'device_code', x.device_code, 'order_no', x.order_no, 'name', x.name, 'qty', x.qty,
           'status', x.status, 'total', x.total, 'deposit', x.deposit, 'created_at', x.created_at) order by x.created_at desc), '[]'::jsonb) into o
    from customer_orders x where x.deleted_at is null and (x.contact_id::text = c.id::text or (x.customer_phone is not null and bp_phone_key(x.customer_phone) = any (keys)));
  return jsonb_build_object('sales', s->'list', 'repairs', r, 'orders', o,
    'stats', jsonb_build_object('visits', s->'visits', 'spent', s->'spent', 'last_at', s->'last_at',
      'repairs', jsonb_array_length(r), 'repairs_open', (select count(*) from jsonb_array_elements(r) e where e->>'status' not in ('delivered','cancelled')),
      'orders', jsonb_array_length(o), 'orders_open', (select count(*) from jsonb_array_elements(o) e where e->>'status' not in ('done','cancelled'))));
end $$;

-- ============================================================================ sync: contacts.extra, sync_rules 26
create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon','logo','logo_bg']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator',
                                         'label_type','merged_into','parent_id','attrs','is_parent','sort','loc_place','loc_shelf','loc_row','loc_box','kind','svc']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part','customer_phone','review_ask']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at','svc_grp','svc_tech']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at',
                                         'supplier_phone']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'staff_access'       then array['id','display_name','username','email','role','active','preset','perms','pin_hash','pin_set_at','phone','created_at','updated_at','deleted_at',
                                         'owner_rank','totp_on','access_until']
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
    when 'contacts'           then array['id','name','phone','phone2','company','note','cats','created_by','created_at','updated_at','deleted_at','extra']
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
    when 'customer_orders'    then array['id','device_code','order_no','contact_id','customer_name','customer_phone','product_id','name','qty','supplier','supplier_phone',
                                         'unit_cost','markup_mode','markup_value','unit_price','total','deposit','deposit_method','deposit_at','deposit_refund','status',
                                         'expected_at','note','po_id','sale_id','ordered_at','arrived_at','notified_at','done_at','cancelled_at','cancel_reason',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'expense_series'     then array['id','category_id','amount','variable','payment_method','description','start_date','freq','every','unit','weekdays','month_last',
                                         'end_mode','until','count','on_due','remind_days','remind_time','notify_to','calendar','paused',
                                         'created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'expense_runs'       then array['id','series_id','due','status','expense_id','amount','date_to','snooze_until','auto','by_id','by_name','created_at','updated_at','deleted_at']
  end $$;

create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 26,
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

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_contacts_list(jsonb)','bp_contacts_save(jsonb)','bp_contacts_import(jsonb)','bp_contacts_history(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_contact_extra(jsonb)','bp_contact_extra_json(text)','bp_contact_json(contacts)','bp_contacts_keep_extra()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
