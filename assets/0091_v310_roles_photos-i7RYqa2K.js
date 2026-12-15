const e=`-- 3.1 (approved 2026-12-09: cashier-photo previews 1-5, cashier-types previews 1-3, role-templates-full previews 1-3)
--  * new rights (limits): appr_pin (gives the approval PIN), staff_add / staff_role / staff_pin (staff accounts below
--    their own level), signin_log, roles_edit, vault_reset, advisor, pc_only (sign in on the shop's PCs only),
--    vault_move_max (vault transfers above it need a PIN, action vault_big; 0 = no cap) and one switch per group of
--    Settings pages (set_*, missing = allowed, like before). Mirrors shared/perms.json + shared/setpages.mjs.
--  * «كاشير أول» (preset cashier): the stock change cap is now «بدون حد» (stock_adj_max 0).
--  * a barcode the Sale screen does not know can be added as a product by someone without «المنتجات › إضافة», once,
--    with a PIN (approval action prod_add); that person may give it a photo in the same 10 minutes.
--  * the photo a change replaced is kept (sales_rules.photo_scan.keep_days, default 30) for «استرجاع الصورة السابقة».
-- No synced table changes: sync_rules stays 33. Every function is written LF-only (some old ones had CRLF).

-- ---------- permissions ----------
create or replace function bp_perms_normalize(p jsonb) returns jsonb
language plpgsql immutable set search_path = public as $$
declare ar text; ac text; src jsonb; v jsonb; cell jsonb; areas jsonb := '{}'; lim jsonb; l jsonb := '{}'; any_w boolean; k text; n numeric;
  bools constant text[] := array['see_cost','edit_price','open_drawer','export','own_sales_only',
                                 'vault_match','vault_move_sale','vault_transfer','export_customers','disc_to_cost','bal_topup','loy_adjust',
                                 -- 3.1: rights only the owner had (missing = no)
                                 'appr_pin','staff_add','staff_role','staff_pin','signin_log','roles_edit','vault_reset','advisor','pc_only'];
  -- 2.4.1: missing = true (the area rights decide, as before)
  legacy constant text[] := array['rep_details','rep_parts','rep_price','rep_tech','rep_ready_edit','rep_status',
                                  'rep_dep_take','rep_dep_refund','rep_cancel','print_labels',
                                  'prod_details','prod_price','prod_stock','co_add','co_deposit','co_status','co_price','co_cancel',
                                  'var_add','var_values','var_convert','var_custom','var_hide','bal_see','prod_photo','prod_photo_replace','loy_redeem',
                                  -- 3.1: Settings page groups
                                  'set_sale','set_print','set_products','set_paydev','set_repairs','set_loyalty','set_notify','set_whatsapp',
                                  'set_shop','set_users','set_backup'];
begin
  if p is null or jsonb_typeof(p) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
  if jsonb_typeof(p->'areas') not in ('object','null') or jsonb_typeof(p->'limits') not in ('object','null') then perform bp_raise('INVALID_PERMS'); end if;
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
  foreach k in array array['max_discount_pct','refund_limit','rep_discount_pct','disc_margin_pct','stock_adj_max','vault_move_max'] loop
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

-- «كاشير أول»: no stock change cap by default (was 10)
do $$
declare d text := replace(pg_get_functiondef('bp_perm_preset(text)'::regprocedure), E'\\r', '');
begin
  if position('"stock_adj_max":10,' in d) > 0 then
    execute replace(d, '"stock_adj_max":10,', '"stock_adj_max":0,');
  end if;
end $$;
update staff_access set perms = bp_perm_preset('cashier'), updated_at = now() where preset = 'cashier' and role = 'staff' and deleted_at is null;
-- the stored perms of everyone get the new keys (the old ones are kept as they are)
update staff_access set perms = bp_perms_normalize(perms) where role = 'staff' and perms is not null and jsonb_typeof(perms) = 'object';

-- n gives nothing that a does not have (both normalized). Caps: a smaller or equal number; 0 = no cap for the caps that
-- read that way (stock_adj_max, vault_move_max)
create or replace function bp_perms_within(n jsonb, a jsonb) returns boolean
language sql immutable set search_path = public as $$
  select not exists (select 1 from jsonb_each(coalesce(n->'areas', '{}')) ar, jsonb_each(ar.value) ac
                      where ac.value = 'true'::jsonb and coalesce(a->'areas'->ar.key->ac.key, 'false'::jsonb) <> 'true'::jsonb)
     and not exists (select 1 from jsonb_each(coalesce(n->'limits', '{}')) x
                      where x.value = 'true'::jsonb and x.key not in ('own_sales_only','pc_only')
                        -- the Settings page switches mean something only with «الإعدادات › تعديل»
                        and (x.key not like 'set\\_%' or coalesce(n->'areas'->'settings'->>'edit', 'false') = 'true')
                        -- «الخصم حتى التكلفة» is less than seeing the cost
                        and not (x.key = 'disc_to_cost' and coalesce(a->'limits'->>'see_cost', 'false') = 'true')
                        and coalesce(a->'limits'->x.key, 'false'::jsonb) <> 'true'::jsonb)
     and coalesce((n->'limits'->>'max_discount_pct')::numeric, 0) <= coalesce((a->'limits'->>'max_discount_pct')::numeric, 0)
     and coalesce((n->'limits'->>'rep_discount_pct')::numeric, 0) <= coalesce((a->'limits'->>'rep_discount_pct')::numeric, 0)
     and coalesce((n->'limits'->>'refund_limit')::numeric, 0) <= coalesce((a->'limits'->>'refund_limit')::numeric, 0)
     and (coalesce((a->'limits'->>'stock_adj_max')::numeric, 0) = 0
          or coalesce((n->'limits'->>'stock_adj_max')::numeric, 0) between 1 and (a->'limits'->>'stock_adj_max')::numeric)
     and (coalesce((a->'limits'->>'vault_move_max')::numeric, 0) = 0
          -- the cap matters only if the new role can move money between vaults
          or not (coalesce(n->'areas'->'vaults'->>'add', 'false') = 'true' or coalesce(n->'limits'->>'vault_transfer', 'false') = 'true')
          or coalesce((n->'limits'->>'vault_move_max')::numeric, 0) between 1 and (a->'limits'->>'vault_move_max')::numeric)
$$;
-- a person who manages staff accounts (their level: a manager can only manage people below it)
create or replace function bp_perms_is_mgr(p jsonb) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(p->'limits'->>'staff_add' = 'true' or p->'limits'->>'staff_role' = 'true'
               or p->'limits'->>'staff_pin' = 'true' or p->'limits'->>'roles_edit' = 'true', false)
$$;
-- may staff member «actor» do k (staff_add / staff_role / staff_pin) to «target» (null = a new account), giving it newp?
-- Used here and by the manage-staff function (service role).
create or replace function bp_staff_mgr_ok(actor uuid, target uuid, k text, newp jsonb) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare am staff_access; t staff_access;
begin
  if k not in ('staff_add','staff_role','staff_pin') then return false; end if;
  -- a preset name (text) or perms (an object)
  if newp is not null and jsonb_typeof(newp) = 'string' then
    if newp #>> '{}' not in ('cashier','supervisor','accountant') then return false; end if;
    newp := bp_perm_preset(newp #>> '{}');
  elsif newp is not null and jsonb_typeof(newp) = 'object' then newp := bp_perms_normalize(newp);
  elsif newp is not null and jsonb_typeof(newp) <> 'null' then return false;
  else newp := null; end if;
  select * into am from staff_access where id = actor and role = 'staff' and active = 1 and deleted_at is null;
  if am.id is null or coalesce(am.perms->'limits'->>k, 'false') <> 'true' then return false; end if;
  if target is not null then
    select * into t from staff_access where id = target;
    if t.id is null or t.role <> 'staff' or t.id = actor or bp_perms_is_mgr(t.perms) then return false; end if;
  end if;
  if newp is not null and (bp_perms_is_mgr(newp) or not bp_perms_within(newp, am.perms)) then return false; end if;
  return true;
end $$;

-- ---------- approvals: «يعطي رمز الموافقة» (appr_pin), PIN actions prod_add / vault_big ----------
create or replace function bp_auth_approve(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','staff']); k text := bp_approval_kind(a->>'kind'); pin text := coalesce(a->>'pin', '');
  oid uuid := bp_uuid_or_null(a->>'owner_id'); m staff_access; ap approvals;
  det jsonb := case when jsonb_typeof(a->'details') = 'object' then a->'details' else '{}' end;
  sup boolean := false; acts jsonb;
begin
  if k = 'repair' then
    sup := coalesce((select (value::jsonb)->'roles'->>'approvers' from settings where key = 'sales_rules'), 'owner_sup') = 'owner_sup';
    acts := (select coalesce(jsonb_agg(x), '[]') from jsonb_array_elements_text(case when jsonb_typeof(det->'actions') = 'array' then det->'actions' else '[]' end) x
             where x in ('rep_details','rep_parts','rep_price','rep_tech','rep_ready_edit','rep_status','rep_dep_take','rep_dep_refund','rep_cancel','print_labels','prod_details','prod_price','prod_stock','prod_stock_big','co_add','co_deposit','co_status','co_price','co_cancel','var_add','var_values','var_convert','var_custom','var_hide','var_many','bal_short','loy_redeem','loy_f4','loy_short','prod_photo','prod_photo_replace',
                         'prod_add','vault_big'));
  end if;
  if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
  if not exists (select 1 from staff_access where active = 1 and deleted_at is null and pin_hash is not null and (oid is null or id = oid)
                   and (role = 'owner' or (sup and role = 'staff' and preset = 'supervisor')
                        or (role = 'staff' and id <> auth.uid() and coalesce(perms->'limits'->>'appr_pin', 'false') = 'true'))) then
    perform bp_raise('PIN_NOT_SET');
  end if;
  if pin ~ '^\\d{4,6}$' then
    select * into m from staff_access
     where active = 1 and deleted_at is null and pin_hash is not null and (oid is null or id = oid)
       and (role = 'owner' or (sup and role = 'staff' and preset = 'supervisor')
            or (role = 'staff' and id <> auth.uid() and coalesce(perms->'limits'->>'appr_pin', 'false') = 'true'))
       and extensions.crypt(pin, pin_hash) = pin_hash
     order by case when role = 'owner' then 0 else 1 end, created_at limit 1;
  end if;
  if m.id is null then return bp_pin_failed('approve', jsonb_build_object('kind', k)); end if;
  insert into approvals(id, kind, status, requested_by, requested_by_name, device_code, amount, limit_value, details,
                        decided_by, decided_by_name, decided_at, method, expires_at)
  values (gen_random_uuid(), k, 'approved', auth.uid(), (select display_name from profiles where user_id = auth.uid()), 'W',
          greatest(coalesce(round(bp_num_or(a->>'amount', 'INVALID_INPUT')), 0), 0), greatest(coalesce(round(bp_num_or(a->>'limit_value', 'INVALID_INPUT')), 0), 0),
          jsonb_strip_nulls(jsonb_build_object('label', left(det->>'label', 60), 'summary', left(det->>'summary', 300), 'actions', acts)),
          m.id, m.display_name, now(), 'pin', now() + interval '10 minutes')
  returning * into ap;
  perform bp_log('approval.approve', 'alert', 'approval', ap.id::text, ap.details->>'label',
                 jsonb_build_object('kind', ap.kind, 'amount', ap.amount, 'limit_value', ap.limit_value, 'method', 'pin', 'owner', m.display_name));
  return bp_approval_json(ap);
end $$;

-- ---------- a right given for one statement (bp_can), used by the PIN paths below ----------
create or replace function bp_can(area text, action text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role();
begin
  if r is null then return false; end if;
  if r = 'owner' then return true; end if;
  if r <> 'staff' then return false; end if;
  if coalesce(current_setting('bp.grant', true), '') = area || '.' || action || ':' || txid_current()::text then return true; end if;
  return coalesce((select (perms->'areas'->area->>action)::boolean from staff_access
                    where id = auth.uid() and active = 1 and deleted_at is null), false);
end $$;

-- ---------- a new product from the Sale screen with a PIN (prod_add) ----------
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_products_save_v300') then
    alter function bp_products_save(jsonb) rename to bp_products_save_v300;
  end if;
end $$;
create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare appr uuid := bp_uuid_or_null(a->>'approvalId'); res jsonb; nid uuid; pin boolean := false;
begin
  if bp_uuid_or_null(a->>'id') is null and bp_role() = 'staff' and not bp_can('products', 'add') and appr is not null and bp_can('pos', 'add') then
    perform bp_sw_rep('{}'::text[], array['prod_add'], appr, null);
    perform set_config('bp.grant', 'products.add:' || txid_current()::text, true);
    pin := true;
  end if;
  res := bp_products_save_v300(a);
  if pin then
    perform set_config('bp.grant', '', true);
    nid := case when jsonb_typeof(res) = 'string' then bp_uuid_or_null(res #>> '{}') end;
    if nid is not null then update approvals set used_ref = nid, updated_at = now() where id = appr; end if;
  end if;
  return res;
end $$;

-- the photo of a product added that way, by the same person in the approval's 10 minutes
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_product_photos_save_v290') then
    alter function bp_product_photos_save(jsonb) rename to bp_product_photos_save_v290;
  end if;
end $$;
create or replace function bp_product_photos_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); res jsonb; pinned boolean := false;
begin
  -- 3.1: the product this person just added with a PIN (within those 10 minutes) gets its first photo with the same approval
  if bp_role() = 'staff' and not bp_can('products', 'edit') and pid is not null and exists (
       select 1 from approvals where kind = 'repair' and status = 'used' and used_ref = pid and requested_by = auth.uid()
          and expires_at > now() and deleted_at is null and coalesce(details->'actions', '[]'::jsonb) @> '["prod_add"]'::jsonb) then
    perform set_config('bp.grant', 'products.edit:' || txid_current()::text, true);
    pinned := not exists (select 1 from product_photos where id = pid and deleted_at is null and photo is not null);
  end if;
  if pinned then res := bp_product_photos_save_v280(a);
  else res := bp_product_photos_save_v290(a); end if;
  perform set_config('bp.grant', '', true);
  return res;
end $$;

-- ---------- the photo a change replaced ----------
create table if not exists product_photo_prev (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null,
  photo text not null,
  by_id uuid,
  new_by uuid,
  at timestamptz not null default now()
);
create index if not exists product_photo_prev_pid on product_photo_prev(product_id, at desc);
alter table product_photo_prev enable row level security; -- read and written only by the functions below
revoke all on product_photo_prev from anon, authenticated;

create or replace function bp_photo_keep_days() returns int
language sql stable security definer set search_path = public as $$
  select case when x in (0, 7, 30, 90) then x else 30 end
    from (select coalesce(((select value from settings where key = 'sales_rules')::jsonb #>> '{photo_scan,keep_days}')::int, 30) x) s
$$;
create or replace function bp_product_photos_keep_prev() returns trigger
language plpgsql security definer set search_path = public as $$
declare d int := bp_photo_keep_days();
begin
  if d > 0 and old.photo is not null and old.photo is distinct from new.photo then
    insert into product_photo_prev(product_id, photo, by_id, new_by) values (old.id, old.photo, old.updated_by, new.updated_by);
  end if;
  delete from product_photo_prev where at < now() - make_interval(days => d);
  return new;
end $$;
drop trigger if exists product_photos_keep_prev on product_photos;
create trigger product_photos_keep_prev after update of photo on product_photos
  for each row execute function bp_product_photos_keep_prev();

-- the replaced photos of a product, newest first
create or replace function bp_product_photos_prev(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id');
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('products', 'edit') or bp_rep_ok('prod_photo_replace')) then perform bp_raise('FORBIDDEN'); end if;
  if pid is null then perform bp_raise('INVALID_INPUT'); end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'photo', x.photo, 'at', x.at, 'by_id', x.by_id, 'by_name', p.display_name)
                                    order by x.at desc)
                     from (select * from product_photo_prev where product_id = pid and at >= now() - make_interval(days => bp_photo_keep_days())
                           order by at desc limit 5) x
                     left join profiles p on p.user_id = x.by_id), '[]'::jsonb);
end $$;
-- put a kept photo back (the current one is kept in its turn by the trigger)
create or replace function bp_product_photos_restore(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare x product_photo_prev; res jsonb;
begin
  perform bp_require(array['owner','staff']);
  select * into x from product_photo_prev where id = bp_uuid_or_null(a->>'id');
  if x.id is null then perform bp_raise('NOT_FOUND'); end if;
  res := bp_product_photos_save(jsonb_build_object('product_id', x.product_id, 'photo', x.photo, 'approvalId', a->'approvalId'));
  perform bp_log('product.photo_restore', 'edit', 'product', x.product_id::text, (select name from products where id = x.product_id),
                 jsonb_build_object('at', x.at));
  return res;
end $$;

-- ---------- vaults: «تصفير الخزائن» right, transfer cap ----------
create or replace function bp_vaults_reset(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ids uuid[]; target bigint := coalesce(round(nullif(a->>'balance', '')::numeric), 0)::bigint;
  rsn text := nullif(trim(coalesce(a->>'reason', '')), ''); bal jsonb; ref uuid := gen_random_uuid(); lbl text;
  v vaults; vid uuid; before bigint; diff bigint; out_ jsonb := '[]'::jsonb;
begin
  perform bp_require(array['owner','staff']);
  if not (bp_role() = 'owner' or bp_lim_bool('vault_reset')
          or exists (select 1 from staff_access where id = auth.uid() and preset = 'supervisor' and deleted_at is null)) then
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

create or replace function bp_vaults_transfer(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare amt bigint := coalesce(round(nullif(a->>'amount', '')::numeric), 0)::bigint; f vaults; t vaults; ref uuid := gen_random_uuid();
  lbl text; rsn text := nullif(trim(coalesce(a->>'reason', '')), ''); cap bigint := 0;
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('vaults', 'add') or bp_lim_bool('vault_transfer')) then perform bp_raise('FORBIDDEN'); end if;
  if amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  if coalesce(a->>'from', '') = '' or coalesce(a->>'to', '') = '' or a->>'from' = a->>'to' then perform bp_raise('INVALID_INPUT'); end if;
  -- 3.1: above the role's cap (limits.vault_move_max, 0 = none) once with a PIN
  if bp_role() <> 'owner' then cap := coalesce((bp_limit('vault_move_max') #>> '{}')::bigint, 0); end if;
  if cap > 0 and amt > cap then perform bp_sw_rep('{}'::text[], array['vault_big'], bp_uuid_or_null(a->>'approvalId'), ref); end if;
  f := bp_vault_get(a->>'from'); t := bp_vault_get(a->>'to');
  if not f.active or not t.active then perform bp_raise('VAULT_INACTIVE'); end if;
  perform pg_advisory_xact_lock(hashtext('bp_vault_transfer'));
  lbl := 'TR-' || lpad(((select count(distinct ref_id) from vault_moves where kind = 'transfer' and ref_label like 'TR-%') + 1)::text, 4, '0');
  perform bp_vault_move(null, f.id, -amt, 'transfer', ref, lbl, coalesce(rsn, '→ ' || t.name), null);
  perform bp_vault_move(null, t.id, amt, 'transfer', ref, lbl, coalesce(rsn, '← ' || f.name), null);
  perform bp_log('vault.transfer', 'vault', 'vault', f.id::text, lbl, jsonb_build_object('from', f.name, 'to', t.name, 'amount', amt, 'reason', rsn, 'pin', cap > 0 and amt > cap));
  return jsonb_build_object('ref_id', ref, 'label', lbl);
end $$;

-- ---------- staff accounts below one's own level ----------
create or replace function bp_staff_save_access(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); b staff_access; t staff_access; d jsonb; pr text := nullif(trim(coalesce(a->>'preset', '')), ''); pm jsonb;
begin
  if bp_require(array['owner','staff']) <> 'owner' then
    if pr in ('cashier', 'supervisor', 'accountant') then pm := bp_perm_preset(pr);
    elsif pr = 'custom' and jsonb_typeof(a->'perms') = 'object' then pm := bp_perms_normalize(a->'perms');
    else perform bp_raise('INVALID_PERMS'); end if;
    if not bp_staff_mgr_ok(auth.uid(), uid, 'staff_role', pm) then perform bp_raise('FORBIDDEN'); end if;
  end if;
  if uid is null then perform bp_raise('INVALID_INPUT'); end if;
  select * into b from staff_access where id = uid;
  t := bp_access_write(uid, a->>'preset', a->'perms', case when a ? 'phone' then coalesce(a->'phone', 'null'::jsonb) end);
  d := bp_diff(jsonb_build_object('preset', b.preset, 'perms', b.perms, 'phone', b.phone), jsonb_build_object('preset', t.preset, 'perms', t.perms, 'phone', t.phone),
               array['preset', 'perms', 'phone']);
  if d is not null then perform bp_log('staff.access', 'settings', 'staff', uid::text, t.display_name, d); end if;
  return bp_staff_row(uid);
end $$;

create or replace function bp_staff_set_pin(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); t staff_access; has boolean;
begin
  if bp_require(array['owner','staff']) <> 'owner' and not bp_staff_mgr_ok(auth.uid(), uid, 'staff_pin', null) then
    perform bp_raise('FORBIDDEN');
  end if;
  select * into t from staff_access where id = uid and deleted_at is null;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.role = 'device' or (t.role = 'owner' and t.id <> auth.uid()) then perform bp_raise('CANNOT_CHANGE_OWNER'); end if;
  has := bp_pin_write(uid, a->>'pin');
  perform bp_log('staff.pin', 'settings', 'staff', uid::text, t.display_name, jsonb_build_object('has_pin', has));
  return jsonb_build_object('has_pin', has);
end $$;

-- ---------- Settings: the page groups a person may change ----------
-- the roles without who is in them (a change of members only is «تغيير الدور», staff_role)
create or replace function bp_roles_strip(r jsonb) returns jsonb
language sql immutable set search_path = public as $$
  -- the roles without their members (a ready role with only members counts as not there)
  select case when coalesce(jsonb_typeof(r), 'null') <> 'object' then '{}'::jsonb
    when jsonb_typeof(r->'templates') = 'object' then
      (r - 'templates') || coalesce((select jsonb_build_object('templates', g) from (
                                       select jsonb_object_agg(k, case when jsonb_typeof(v) = 'object' then v - 'members' else v end) g
                                         from jsonb_each(r->'templates') t(k, v)
                                        where not (jsonb_typeof(v) = 'object' and v - 'members' = '{}'::jsonb)) s where g is not null), '{}'::jsonb)
    else r end
$$;
create or replace function bp_settings_page_ok(kch text[], rch text[], members_only boolean) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare pg record;
begin
  if bp_role() = 'owner' then return true; end if;
  for pg in select * from (values
    ('set_sale', array['daily_sales']::text[], array['cart','cart_clear','saleview','tiles','quick','salenotes','calc','zebra','review','returns','tamara','edit_window']::text[]),
    ('set_print', array['receipt_footer','receipt_width','invoice_template','report_templates']::text[], array['labels','labelpick','saleprints','receipt']::text[]),
    ('set_products', array[]::text[], array['products','prodnames','prodinfo','photo_scan','photo_view','photo_crop','offers','location','movecat','catlogo','catview','views','viewreset','ptypes','order','orderbtn','orders','custorders','scan','purdraft','bcgen','brand','sup_name_req','sup_phone_req']::text[]),
    ('set_paydev', array['card_settings']::text[], array[]::text[]),
    ('set_repairs', array['repair_settings']::text[], array['contacts_ui','calendar','services']::text[]),
    ('set_loyalty', array[]::text[], array['loyalty']::text[]),
    ('set_notify', array[]::text[], array['notify','notify_lang','advisor','voice']::text[]),
    ('set_whatsapp', array['invoice_send']::text[], array[]::text[]),
    ('set_shop', array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','vat_rate','invoice_logo','signin_logo']::text[], array['zatca','recurring']::text[]),
    ('set_users', array['staff','attendance_settings','shifts','grace_min','auto_in_on_signin','auto_out_time','staff_own_only']::text[], array['staff']::text[]),
    ('set_backup', array[]::text[], array['data_io','backup','scanlink']::text[])
  ) as x(k, keys, rules) loop
    if (kch && pg.keys or rch && pg.rules) and bp_limit(pg.k) = 'false'::jsonb then return false; end if;
  end loop;
  if 'roles' = any(rch) and not bp_lim_bool(case when members_only then 'staff_role' else 'roles_edit' end) then return false; end if;
  return true;
end $$;

create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text; old text; ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}'; kch text[] := '{}'; rch text[] := '{}'; o jsonb; n jsonb; mo boolean := false;
  allowed constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width',
                                   'invoice_template','invoice_logo','report_templates','attendance_settings','card_settings','sales_rules','invoice_send',
                                   'repair_settings','signin_logo'];
begin
  perform bp_require(array['owner','staff']);
  if jsonb_typeof(a) <> 'object' or not exists (select 1 from jsonb_object_keys(a) x where x = any(allowed)) then
    return bp_settings_get();
  end if;
  perform bp_need('settings', 'edit');
  -- 3.1: the Settings page groups of the person's role (limits.set_*, roles_edit)
  if bp_role() <> 'owner' then
    for k, v in select * from jsonb_each_text(a) loop
      if not k = any(allowed) then continue; end if;
      select value into old from settings where key = k;
      if old is not distinct from v then continue; end if;
      if k = 'sales_rules' then
        begin o := coalesce(old::jsonb, '{}'); exception when others then o := '{}'; end;
        begin n := coalesce(v::jsonb, '{}'); exception when others then n := '{}'; end;
        if jsonb_typeof(o) <> 'object' then o := '{}'; end if;
        if jsonb_typeof(n) <> 'object' then n := '{}'; end if;
        rch := rch || array(select x from (select jsonb_object_keys(o) x union select jsonb_object_keys(n)) s
                             where (o->x) is distinct from (n->x));
        mo := bp_roles_strip(o->'roles') is not distinct from bp_roles_strip(n->'roles');
      else kch := kch || k; end if;
    end loop;
    if not bp_settings_page_ok(kch, rch, mo) then perform bp_raise('FORBIDDEN'); end if;
  end if;
  perform set_config('bp.nolog', '1', true);
  for k, v in select * from jsonb_each_text(a) loop
    if not k = any(allowed) then continue; end if;
    v := bp_setting_check(case when k = 'signin_logo' then 'invoice_logo' else k end, v);
    select value into old from settings where key = k;
    if found and old is not distinct from v then continue; end if;
    insert into settings(key, value, updated_at) values (k, v, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
    ch := ch || k;
    b := b || jsonb_build_object(k, case when k in ('invoice_logo','signin_logo') and coalesce(old, '') <> '' then '[logo]' else old end);
    af := af || jsonb_build_object(k, case when k in ('invoice_logo','signin_logo') and coalesce(v, '') <> '' then '[logo]' else v end);
  end loop;
  perform set_config('bp.nolog', '', true);
  if array_length(ch, 1) > 0 then
    perform bp_log('settings.update', 'settings', 'settings', null, array_to_string(ch, ', '), jsonb_build_object('before', b, 'after', af));
  end if;
  return bp_settings_get();
end $$;

-- ---------- «سجل الدخول» for someone with signin_log (categories auth / alert only) ----------
do $$
declare d text := replace(pg_get_functiondef('bp_log_list(jsonb)'::regprocedure), E'\\r', '');
  f text := '  perform bp_require(array[''owner'']);';
begin
  if position(f in d) = 0 then raise exception '0091: bp_log_list anchor not found'; end if;
  execute replace(d, f, '  if bp_require(array[''owner'',''staff'']) <> ''owner''
     and not (bp_lim_bool(''signin_log'') and cats is not null and cats <@ array[''auth'',''alert'']) then
    perform bp_raise(''FORBIDDEN'');
  end if;');
end $$;

-- ---------- grants ----------
do $$
declare f text;
begin
  foreach f in array array['bp_perms_within(jsonb,jsonb)','bp_perms_is_mgr(jsonb)','bp_staff_mgr_ok(uuid,uuid,text,jsonb)','bp_photo_keep_days()',
                           'bp_product_photos_keep_prev()','bp_settings_page_ok(text[],text[],boolean)','bp_roles_strip(jsonb)','bp_products_save_v300(jsonb)','bp_product_photos_save_v290(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  grant execute on function bp_staff_mgr_ok(uuid,uuid,text,jsonb) to service_role;
  foreach f in array array['bp_products_save(jsonb)','bp_product_photos_save(jsonb)','bp_product_photos_prev(jsonb)','bp_product_photos_restore(jsonb)',
                           'bp_auth_approve(jsonb)','bp_vaults_reset(jsonb)','bp_vaults_transfer(jsonb)','bp_staff_save_access(jsonb)','bp_staff_set_pin(jsonb)',
                           'bp_settings_save(jsonb)','bp_can(text,text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
