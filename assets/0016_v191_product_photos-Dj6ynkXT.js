const e=`-- 0016: Board Phone POS 1.9.1 — product photos (previews p1-p4).
--   * product_photos: one small picture per product (data URL; PNG / WebP keep a transparent background,
--     made on the device: at most 320 px, <= 160 000 characters), shown on the sale buttons when on_pos.
--     The id is the product id. Anyone who may edit products sets or removes it (bp_product_photos_save);
--     every signed-in role of the shop reads them (bp_product_photos_list). The shop PC syncs the table both
--     ways (last writer wins on updated_at).
--   * bp_me reports sync_rules 16: a 1.9.1 PC holds its product_photos rows in the outbox until it sees 16.
create table if not exists product_photos (
  id uuid primary key,
  photo text,
  on_pos boolean not null default true,
  updated_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'product_photos_photo_ok') then
    alter table product_photos add constraint product_photos_photo_ok
      check (photo is null or (length(photo) <= 160000 and photo ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'));
  end if;
end $$;
create index if not exists product_photos_sync_xid on product_photos(sync_xid);
alter table product_photos enable row level security;
revoke all on product_photos from anon, authenticated;
create or replace trigger product_photos_xid before update on product_photos for each row execute function bp_touch_xid();
create or replace function bp_product_photo_check(p text) returns text language plpgsql immutable as $$
begin
  if p is null or p = '' then return null; end if;
  if length(p) > 160000 then perform bp_raise('PHOTO_TOO_LARGE'); end if;
  if p !~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$' then perform bp_raise('PHOTO_INVALID'); end if;
  return p;
end $$;
create or replace function bp_product_photos_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff','device']);
  return coalesce((select jsonb_object_agg(id::text, jsonb_build_object('photo', photo, 'on_pos', on_pos))
                     from product_photos where deleted_at is null and photo is not null), '{}'::jsonb);
end $$;
create or replace function bp_product_photos_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); pr products; p text; op boolean; old product_photos;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('products', 'edit');
  select * into pr from products where id = pid and deleted_at is null;
  if pr.id is null then perform bp_raise('NOT_FOUND'); end if;
  select * into old from product_photos where id = pid;
  p := case when a ? 'photo' then bp_product_photo_check(a->>'photo') else old.photo end;
  op := coalesce((a->>'on_pos')::boolean, old.on_pos, true);
  insert into product_photos(id, photo, on_pos, updated_by) values (pid, p, op, auth.uid())
  on conflict (id) do update set photo = excluded.photo, on_pos = excluded.on_pos, updated_by = excluded.updated_by,
    updated_at = greatest(now(), product_photos.updated_at + interval '1 millisecond'), deleted_at = null;
  if a ? 'photo' then
    perform bp_log('product.photo', 'edit', 'product', pid::text, pr.name, jsonb_build_object('removed', p is null));
  end if;
  return jsonb_build_object('product_id', pid, 'photo', p, 'on_pos', op);
end $$;
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices','vaults','vault_moves','sale_vaults','day_closes','roster','roster_requests',
               'product_photos'] $$;
create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at','parent_id','icon']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at','operator']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at']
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
  end $$;
create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text; c text;
  applied int := 0; rejected jsonb := '[]';
  rank constant text[] := bp_sync_tables();
  rid uuid; att_old attendance; att_new boolean;
begin
  perform bp_require(array['owner','device']);
  perform set_config('bp.sync', '1', true);
  select * into me from profiles where user_id = auth.uid();

  for ch in
    select e from jsonb_array_elements(coalesce(a->'changes','[]')) e
    order by array_position(rank, e->>'table'), (e->'row'->>'created_at') nulls first
  loop
    t := ch->>'table';
    r := ch->'row';
    begin
      if t is null or not (t = any(rank)) then perform bp_raise('BAD_TABLE'); end if;
      if t = 'staff_access' then perform bp_raise('READ_ONLY_TABLE'); end if;
      if r is null or jsonb_typeof(r) <> 'object' then perform bp_raise('BAD_ROW'); end if;
      cols := bp_sync_cols(t);
      key := case when t = 'settings' then 'key' else 'id' end;

      if t <> 'activity_log' then
        r := r || jsonb_build_object('updated_at', to_jsonb(least(coalesce((r->>'updated_at')::timestamptz, now()), now())));
      end if;
      if r ? 'created_at' and (r->>'created_at') is not null then
        r := r || jsonb_build_object('created_at', to_jsonb(least((r->>'created_at')::timestamptz, now())));
      end if;
      if t = 'activity_log' then
        r := r || jsonb_build_object('at', to_jsonb(least(coalesce((r->>'at')::timestamptz, now()), now())));
      end if;
      foreach c in array case t when 'user_prefs' then array['prefs'] when 'sale_edits' then array['before','after']
                                 when 'approvals' then array['details'] when 'activity_log' then array['details']
                                 when 'day_closes' then array['counts'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        if (r->c) is null or jsonb_typeof(r->c) = 'null' then r := r || jsonb_build_object(c, '{}'::jsonb); end if;
      end loop;
      if t = 'day_closes' then
        foreach c in array array['deposit','report'] loop
          if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        end loop;
      end if;
      -- booleans the PC keeps as 0 / 1
      foreach c in array case t when 'attendance' then array['needs_review'] when 'devices' then array['blocked']
                                when 'vaults' then array['counted','staff_visible','is_default','active']
                                when 'product_photos' then array['on_pos'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'number' then r := r || jsonb_build_object(c, (r->>c)::numeric <> 0); end if;
      end loop;
      if t in ('sales','expenses','purchases','notes') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t = 'sales' and coalesce(r->>'credit_applied', '') = '' then r := r || '{"credit_applied":0}'; end if;
      if t = 'sales' and coalesce(r->>'card_part', '') = '' then r := r || '{"card_part":0}'; end if;
      if t = 'attendance' and coalesce(r->>'method', '') = '' then r := r || '{"method":"manual"}'; end if;
      if t in ('sales','purchases') then
        r := (r - 'customer_phone') || jsonb_build_object('device_code', coalesce(nullif(r->>'device_code',''), me.device_code, 'A'));
        if (r->>'device_code') in ('W','PW') then
          rid := (r->>'id')::uuid;
          if t = 'sales' then
            if coalesce(r->>'status','') <> 'void'
               or not exists (select 1 from sales s where s.id = rid and s.device_code = r->>'device_code') then
              perform bp_raise('RESERVED_SERIES');
            end if;
          elsif not exists (select 1 from purchases p where p.id = rid and p.device_code = r->>'device_code') then
            perform bp_raise('RESERVED_SERIES');
          end if;
        end if;
      end if;
      if t = 'adjustments' and (r->>'device_code') = 'W'
         and not exists (select 1 from adjustments x where x.id = (r->>'id')::uuid) then
        perform bp_raise('RESERVED_SERIES');
      end if;

      -- a punch the cloud already has: only its 1.5 changes, when newer. A punch an older cloud took without the
      -- 1.5 columns (sent again by the PC on the upgrade, same updated_at) gets its method and device filled in.
      att_old := null;
      if t = 'attendance' then select * into att_old from attendance x where x.id = bp_uuid_or_null(r->>'id'); end if;
      if t = 'attendance' and att_old.id is not null then
        att_new := (r->>'updated_at')::timestamptz > att_old.updated_at;
        update attendance x set
            local_at = case when att_new then coalesce(nullif(r->>'local_at', ''), x.local_at) else x.local_at end,
            method = case when att_new or x.method = 'manual' then coalesce(nullif(r->>'method', ''), x.method) else x.method end,
            needs_review = case when att_new or x.device_type is null then coalesce((r->>'needs_review')::boolean, x.needs_review) else x.needs_review end,
            reviewed_by = case when att_new and r ? 'reviewed_by' then bp_uuid_or_null(r->>'reviewed_by') else x.reviewed_by end,
            reviewed_at = case when att_new and r ? 'reviewed_at' then (r->>'reviewed_at')::timestamptz else x.reviewed_at end,
            last_activity_at = case when (att_new or x.last_activity_at is null) and r ? 'last_activity_at' then r->>'last_activity_at' else x.last_activity_at end,
            edit_reason = case when att_new and r ? 'edit_reason' then r->>'edit_reason' else x.edit_reason end,
            deleted_at = case when att_new and r ? 'deleted_at' then (r->>'deleted_at')::timestamptz else x.deleted_at end,
            device_id = coalesce(x.device_id, bp_uuid_or_null(r->>'device_id')),
            device_type = coalesce(x.device_type, nullif(r->>'device_type', '')),
            updated_at = greatest(x.updated_at, (r->>'updated_at')::timestamptz)
         where x.id = att_old.id
           and (att_new or (x.device_type is null and coalesce(r->>'device_type', '') <> ''));
        applied := applied + 1;
        continue;
      end if;

      if t in ('activity_log','attendance')
         or (t = 'approvals' and not exists (select 1 from approvals x where x.id = (r->>'id')::uuid)) then
        if coalesce(r->>'source', 'pc') <> 'pc'
           or coalesce(r->>'device_code', '') in ('', 'W', 'PW')
           or (me.device_code is not null and (r->>'device_code') <> me.device_code) then
          perform bp_raise('RESERVED_SERIES');
        end if;
        if t <> 'approvals' then r := r || '{"source":"pc"}'; end if;
        r := r || jsonb_build_object('device_label', nullif(left(coalesce(r->>'device_label', ''), 60), ''));
      end if;
      if t = 'activity_log' and nullif(r->>'actor_id', '') is not null
         and not exists (select 1 from staff_access x where x.id = bp_uuid_or_null(r->>'actor_id')) then
        perform bp_raise('BAD_ACTOR');
      end if;
      if t = 'user_photos' then
        if not exists (select 1 from staff_access x where x.id = bp_uuid_or_null(r->>'id') and x.role in ('owner','staff')) then
          perform bp_raise('BAD_ACTOR');
        end if;
        r := r || jsonb_build_object('photo', bp_photo_check(r->>'photo'));
      end if;
      if t = 'product_photos' then
        r := r || jsonb_build_object('photo', bp_product_photo_check(r->>'photo'), 'updated_by', bp_uuid_or_null(r->>'updated_by'),
                                     'on_pos', coalesce((r->>'on_pos')::boolean, true));
      end if;
      if t = 'devices' then
        r := r || jsonb_build_object('kind', case when r->>'kind' in ('pc','web') then r->>'kind' else 'pc' end,
                                     'type_id', coalesce(nullif(r->>'type_id', ''), 'personal'), 'blocked', coalesce((r->>'blocked')::boolean, false));
      end if;
      -- 1.6: ids of people the PC may not know as cloud users
      foreach c in array case t when 'vaults' then array['created_by','updated_by'] when 'vault_moves' then array['created_by']
                                when 'day_closes' then array['saved_by','approved_by']
                                when 'categories' then array['parent_id']
                                when 'roster' then array['created_by','updated_by','user_id']
                                when 'roster_requests' then array['decided_by','user_id','other_user_id'] else array[]::text[] end loop
        r := r || jsonb_build_object(c, bp_uuid_or_null(r->>c));
      end loop;
      if t in ('roster','roster_requests') and (r->>'user_id') is null then perform bp_raise('BAD_ROW'); end if;
      if t = 'vaults' then
        r := r || jsonb_build_object('kind', case when r->>'kind' in ('cash','bank','wallet') then r->>'kind' else 'cash' end,
                                     'is_default', exists (select 1 from vaults x where x.id = bp_uuid_or_null(r->>'id') and x.is_default));
      end if;
      if t = 'sale_vaults' and exists (select 1 from sales x where x.id = bp_uuid_or_null(r->>'sale_id') and x.device_code = 'W') then
        perform bp_raise('RESERVED_SERIES');
      end if;
      if t = 'products' and coalesce(r->>'operator', '') = '' then r := r || '{"operator":null}'; end if;
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', x), ',') from unnest(cols) x);

      if t in ('sale_items','stock_moves','purchase_items','adjustments','adjustment_items','sale_edits','attendance','activity_log','vault_moves','sale_vaults') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        execute format('insert into sales (%s) select %s from jsonb_populate_record(null::sales, $1) on conflict (id) do update
                          set status = case when sales.status = ''paid'' and excluded.status = ''void'' then ''void'' else sales.status end,
                              card_provider = coalesce(sales.card_provider, excluded.card_provider),
                              card_type = coalesce(sales.card_type, excluded.card_type),
                              card_last4 = coalesce(sales.card_last4, excluded.card_last4),
                              card_approval = coalesce(sales.card_approval, excluded.card_approval),
                              card_rrn = coalesce(sales.card_rrn, excluded.card_rrn),
                              card_terminal = coalesce(sales.card_terminal, excluded.card_terminal),
                              card_entry = coalesce(sales.card_entry, excluded.card_entry),
                              credit_applied = case when sales.credit_applied = 0 then excluded.credit_applied else sales.credit_applied end,
                              credit_ref = coalesce(sales.credit_ref, excluded.credit_ref),
                              cash_received = coalesce(sales.cash_received, excluded.cash_received),
                              cash_change = coalesce(sales.cash_change, excluded.cash_change),
                              card_part = case when sales.card_part = 0 then excluded.card_part else sales.card_part end,
                              updated_at = greatest(sales.updated_at, excluded.updated_at)
                          where (sales.status = ''paid'' and excluded.status = ''void'')
                             or (sales.credit_applied = 0 and excluded.credit_applied > 0)
                             or (sales.card_entry is null and excluded.card_entry is not null)
                             or (sales.cash_received is null and excluded.cash_received is not null)
                             or (sales.card_part = 0 and excluded.card_part > 0)', collist, collist) using r;
      elsif t = 'purchases' then
        execute format('insert into purchases (%s) select %s from jsonb_populate_record(null::purchases, $1) on conflict (id) do update
                          set status = case when excluded.status = ''void'' then ''void'' else purchases.status end,
                              photos = (select coalesce(jsonb_agg(distinct x), ''[]'') from jsonb_array_elements(purchases.photos || excluded.photos) x),
                              updated_at = greatest(purchases.updated_at, excluded.updated_at)
                          where (excluded.status = ''void'' and purchases.status <> ''void'')
                             or not (purchases.photos @> excluded.photos)', collist, collist) using r;
      elsif t = 'day_closes' then
        if exists (select 1 from day_closes x where x.close_date = r->>'close_date' and x.id <> bp_uuid_or_null(r->>'id')) then
          perform bp_raise('DUPLICATE');
        end if;
        if exists (select 1 from day_closes x where x.id = bp_uuid_or_null(r->>'id') and x.status = 'approved') then
          update day_closes x set updated_at = greatest(now(), (r->>'updated_at')::timestamptz + interval '1 millisecond')
           where x.id = bp_uuid_or_null(r->>'id') and x.updated_at <= (r->>'updated_at')::timestamptz;
        else
          setlist := (select string_agg(format('%I = excluded.%I', x, x), ',') from unnest(cols) x where x not in ('id','created_at'));
          execute format('insert into day_closes (%s) select %s from jsonb_populate_record(null::day_closes, $1) on conflict (id) do update set %s
                            where excluded.updated_at > day_closes.updated_at or (excluded.status = ''approved'' and day_closes.status = ''draft'')',
                         collist, collist, setlist) using r;
        end if;
      elsif t = 'approvals' then
        execute format('insert into approvals (%s) select %s from jsonb_populate_record(null::approvals, $1) on conflict (id) do update
                          set status = excluded.status, decided_by = excluded.decided_by, decided_by_name = excluded.decided_by_name,
                              decided_at = excluded.decided_at, method = excluded.method, used_ref = excluded.used_ref,
                              updated_at = greatest(approvals.updated_at, excluded.updated_at)
                          where bp_approval_rank(excluded.status) > bp_approval_rank(approvals.status)', collist, collist) using r;
      else
        setlist := (select string_agg(format('%I = excluded.%I', x, x), ',') from unnest(cols) x where x not in ('id','key','created_at','created_by','created_by_name'));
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
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 16,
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
-- 1.9.1 "تصفير الخزائن" (previews r1-r3, electron/vaults.js reset): the owner or a supervisor sets the chosen
-- vaults to 0 (or a new balance). Nothing is deleted: one 'adjust' move per vault sharing one RS-#### reference.
create or replace function bp_vaults_reset(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ids uuid[]; target bigint := coalesce(round(nullif(a->>'balance', '')::numeric), 0)::bigint;
  rsn text := nullif(trim(coalesce(a->>'reason', '')), ''); bal jsonb; ref uuid := gen_random_uuid(); lbl text;
  v vaults; vid uuid; before bigint; diff bigint; out_ jsonb := '[]'::jsonb;
begin
  perform bp_require(array['owner','staff']);
  if not (bp_role() = 'owner' or exists (select 1 from staff_access where id = auth.uid() and preset = 'supervisor' and deleted_at is null)) then
    perform bp_raise('FORBIDDEN');
  end if;
  if trim(coalesce(a->>'confirm', '')) <> 'تصفير' then perform bp_raise('CONFIRM_REQUIRED'); end if;
  if rsn is null then perform bp_raise('REASON_REQUIRED'); end if;
  select array_agg(distinct bp_uuid_or_null(x)) into ids from jsonb_array_elements_text(case when jsonb_typeof(a->'vault_ids') = 'array' then a->'vault_ids' else '[]' end) x;
  if ids is null or array_length(ids, 1) is null then perform bp_raise('INVALID_INPUT'); end if;
  bal := bp_vault_balances(null);
  lbl := 'RS-' || lpad((select count(distinct ref_id) + 1 from vault_moves where kind = 'adjust' and ref_label like 'RS-%')::text, 4, '0');
  foreach vid in array ids loop
    v := bp_vault_get(vid::text);
    before := coalesce((bal->>(v.id::text))::bigint, 0);
    diff := target - before;
    if diff <> 0 then perform bp_vault_move(null, v.id, diff, 'adjust', ref, lbl, rsn, null); end if;
    out_ := out_ || jsonb_build_object('vault_id', v.id, 'name', v.name, 'before', before, 'after', target, 'diff', diff);
  end loop;
  perform bp_log('vault.reset', 'vault', 'vault', ref::text, lbl, jsonb_build_object('reason', rsn, 'vaults', out_));
  return jsonb_build_object('ref', lbl, 'vaults', out_);
end $$;
do $$ declare f text; begin
  foreach f in array array['bp_product_photo_check(text)','bp_sync_tables()','bp_sync_cols(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_product_photos_list(jsonb)','bp_product_photos_save(jsonb)','bp_vaults_reset(jsonb)','bp_sync_push(jsonb)','bp_me(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
