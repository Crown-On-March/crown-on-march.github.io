const e=`-- Business branches «الفروع» (branches previews 1-6, approved 2026-12-10). Mirror of electron/branches.js and
-- shared/branches.mjs. Paste after 0093. Safe to run twice.
--   * branches (Settings › الفروع), branch_products (per product and branch: alert, shelf, row, price), stock_transfers
--     («نقل مخزون»: draft -> sent -> received / diff -> resolved). All synced, last writer wins (sync_rules 35).
--   * branch_id on sales, stock_moves, expenses, purchases (a new row takes the person's branch: bp_cur_branch()), devices
--     and vaults (set by the owner). null = the default branch, so every row made before stays in «الفرع الرئيسي».
--   * a branch's stock = the sum of its stock_moves; products.stock stays the total of every branch.
--   * the web / phone person's branch: the one picked in the top bar (user_prefs.prefs.branch), else their home branch.
--   * permissions (limits): br_switch, br_reports (owner only by default), br_stock, br_xfer, br_recv (missing = allowed).
--   * Settings: sales_rules.branches (in the «بيانات المحل والضريبة والشعار» page group, set_shop).

-- ============================================================================ tables
create table if not exists branches (
  id uuid primary key, name text not null, name_en text, code text not null, color text, address text, phone text, cr_no text, vat_no text,
  whatsapp text, map_url text, vault_id uuid, is_default int not null default 0, sort int not null default 0, active int not null default 1,
  staff text not null default '{"home":[],"also":[]}', rules text, created_by text, updated_by text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create table if not exists branch_products (
  id uuid primary key, product_id uuid not null, branch_id uuid not null, low_stock int, loc_shelf text, loc_row text, price bigint, updated_by text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists branch_products_product on branch_products(product_id);
create table if not exists stock_transfers (
  id uuid primary key, transfer_no int not null default 0, label text, from_branch uuid not null, to_branch uuid not null,
  status text not null default 'draft' check (status in ('draft','sent','received','diff','cancelled')),
  carrier text, note text, items text not null default '[]', pieces int not null default 0,
  sent_at timestamptz, sent_by_name text, received_at timestamptz, received_by_name text, resolve text, resolved_at timestamptz, resolved_by_name text,
  created_by text, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists stock_transfers_status on stock_transfers(status, updated_at);
do $$ declare t text; begin
  foreach t in array array['branches','branch_products','stock_transfers'] loop
    execute format('create index if not exists %I on %I(sync_xid)', t || '_sync_xid', t);
    execute format('create or replace trigger %I before update on %I for each row execute function bp_touch_xid()', t || '_xid', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
  foreach t in array array['sales','stock_moves','expenses','purchases','devices','vaults'] loop
    execute format('alter table %I add column if not exists branch_id uuid', t);
  end loop;
end $$;
create index if not exists stock_moves_branch on stock_moves(branch_id, product_id);
create index if not exists sales_branch on sales(branch_id, sold_at);

-- ============================================================================ helpers
create or replace function bp_br_default() returns uuid language sql stable security definer set search_path = public as $$
  select id from branches where deleted_at is null and active = 1 order by is_default desc, sort, created_at limit 1
$$;
create or replace function bp_br_on() returns boolean language sql stable security definer set search_path = public as $$
  select count(*) >= 2 from branches where deleted_at is null and active = 1
$$;
-- a stored branch_id (null / unknown = the default branch) -> the branch it counts in
create or replace function bp_br_eff(b uuid) returns uuid language sql stable security definer set search_path = public as $$
  select case when b is not null and exists (select 1 from branches x where x.id = b and x.deleted_at is null) then b else bp_br_default() end
$$;
-- the branch rights: owner yes; br_stock / br_xfer / br_recv missing = allowed; br_switch / br_reports missing = no
create or replace function bp_br_flag(k text) returns boolean language sql stable security definer set search_path = public as $$
  select case when bp_role() = 'owner' then true
              when k in ('br_stock','br_xfer','br_recv') then coalesce((bp_limit(k) #>> '{}')::boolean, true)
              else bp_lim_bool(k) end
$$;
create or replace function bp_br_staff(s text) returns jsonb language plpgsql immutable as $$
begin
  return coalesce(s::jsonb, '{}');
exception when others then return '{}';
end $$;
-- the branches a person may work in (every active branch when none was set for them)
create or replace function bp_br_allowed(uid uuid) returns uuid[] language plpgsql stable security definer set search_path = public as $$
declare ids uuid[]; act uuid[];
begin
  select coalesce(array_agg(id order by is_default desc, sort, created_at), '{}') into act from branches where deleted_at is null and active = 1;
  if bp_role() = 'owner' or bp_br_flag('br_switch') then return act; end if;
  select coalesce(array_agg(id order by (bp_br_staff(staff)->'home') ? uid::text desc, sort), '{}') into ids
    from branches where deleted_at is null and active = 1
     and ((bp_br_staff(staff)->'home') ? uid::text or (bp_br_staff(staff)->'also') ? uid::text);
  return case when cardinality(ids) = 0 then act else ids end;
end $$;
create or replace function bp_br_home(uid uuid) returns uuid language sql stable security definer set search_path = public as $$
  select id from branches where deleted_at is null and active = 1 and (bp_br_staff(staff)->'home') ? uid::text order by sort, created_at limit 1
$$;
-- the branch a new sale / move / expense / purchase of this request belongs to (null = the default branch)
create or replace function bp_cur_branch() returns uuid language plpgsql stable security definer set search_path = public as $$
declare v text := nullif(current_setting('bp.branch', true), ''); b uuid;
begin
  if v is not null then return bp_uuid_or_null(v); end if;
  if auth.uid() is null or not bp_br_on() then return null; end if;
  select bp_uuid_or_null(prefs->>'branch') into b from user_prefs where id = auth.uid() and deleted_at is null;
  if b is not null and exists (select 1 from branches x where x.id = b and x.deleted_at is null and x.active = 1) then return b; end if;
  return bp_br_home(auth.uid());
exception when others then return null;
end $$;
alter table sales alter column branch_id set default bp_cur_branch();
alter table stock_moves alter column branch_id set default bp_cur_branch();
alter table expenses alter column branch_id set default bp_cur_branch();
alter table purchases alter column branch_id set default bp_cur_branch();

-- the switches (shared/branches.mjs DEFAULT_BRANCH_RULES)
create or replace function bp_br_rules() returns jsonb language plpgsql stable set search_path = public as $$
declare r jsonb;
begin
  -- the options live on the default branch row (branches.rules), not in sales_rules (its 8000-character cap)
  begin
    select rules::jsonb into r from branches where deleted_at is null and is_default = 1 order by sort limit 1;
  exception when others then r := null;
  end;
  if r is null or jsonb_typeof(r) <> 'object' then r := '{}'; end if;
  return jsonb_build_object('stock', 'separate', 'other', 'suggest', 'recv_confirm', true, 'xfer_cost', false, 'alert', 'branch', 'price', false,
    'shared_cust', true, 'numbering', 'branch', 'receipt', true, 'expenses', true, 'badge', true, 'reports', 'all', 'repairs_cross', true,
    'close_summary', true, 'ask_new_pc', true) || r;
end $$;
create or replace function bp_br_row(b branches) returns jsonb language sql stable as $$
  select (to_jsonb(b) - 'sync_xid') || jsonb_build_object('active', b.active = 1, 'is_default', b.is_default = 1, 'staff', bp_br_staff(b.staff))
$$;
create or replace function bp_br_can_set() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or (bp_can('settings', 'edit') and bp_limit('set_shop') is distinct from 'false'::jsonb)
$$;

-- ============================================================================ branches:list
create or replace function bp_branches_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me uuid := auth.uid(); l jsonb;
begin
  if bp_role() is null then perform bp_raise('FORBIDDEN'); end if;
  select coalesce(jsonb_agg(bp_br_row(b) order by b.sort, b.created_at), '[]') into l from branches b where b.deleted_at is null;
  return jsonb_build_object('branches', l, 'rules', bp_br_rules(), 'on', bp_br_on(), 'default_id', bp_br_default(),
    'self', bp_br_eff(bp_cur_branch()), 'allowed', to_jsonb(bp_br_allowed(me)), 'home', bp_br_home(me),
    'incoming', coalesce((select jsonb_object_agg(to_branch, n) from (select to_branch, count(*) n from stock_transfers
                           where deleted_at is null and status = 'sent' group by to_branch) x), '{}'),
    'counts', coalesce((select jsonb_object_agg(b, jsonb_build_object('devices', d, 'vaults', v)) from (
       select b, sum(d)::int d, sum(v)::int v from (
         select bp_br_eff(branch_id) b, 1 d, 0 v from devices where deleted_at is null
         union all select bp_br_eff(branch_id), 0, 1 from vaults where deleted_at is null) z where b is not null group by b) y), '{}'),
    'devices', coalesce((select jsonb_object_agg(id, bp_br_eff(branch_id)) from devices where deleted_at is null), '{}'),
    'vaults', coalesce((select jsonb_object_agg(id, bp_br_eff(branch_id)) from vaults where deleted_at is null), '{}'));
end $$;

-- ============================================================================ branches:save
create or replace function bp_branches_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare bid uuid := coalesce(bp_uuid_or_null(a->>'id'), gen_random_uuid()); old branches; nm text := left(nullif(trim(a->>'name'), ''), 40);
  cd text := upper(trim(coalesce(a->>'code', ''))); col text := a->>'color'; mp text := nullif(trim(a->>'map_url'), '');
  vid uuid := bp_uuid_or_null(a->>'vault_id'); act boolean := coalesce((a->>'active')::boolean, true); def boolean := coalesce((a->>'is_default')::boolean, false);
  n int; srt int; pal text[] := array['#2f4fb4','#1b8a5a','#c0632a','#8a3fb0','#b4233c','#0f7c8c','#a07a12','#4b5563']; main_code text;
begin
  if not bp_br_can_set() then perform bp_raise('FORBIDDEN'); end if;
  if nm is null or cd !~ '^[A-Z0-9]{2,5}$' then perform bp_raise('INVALID_INPUT'); end if;
  if mp is not null and (mp !~* '^https://' or length(mp) > 300) then perform bp_raise('INVALID_INPUT'); end if;
  if vid is not null and not exists (select 1 from vaults v where v.id = vid and v.deleted_at is null) then perform bp_raise('INVALID_INPUT'); end if;
  if exists (select 1 from branches x where x.deleted_at is null and x.id <> bid and upper(x.code) = cd) then perform bp_raise('CODE_TAKEN'); end if;
  select * into old from branches where id = bid and deleted_at is null;
  select count(*) into n from branches where deleted_at is null;
  if old.id is null and n >= 30 then perform bp_raise('TOO_MANY'); end if;
  if col is null or col !~ '^#[0-9a-fA-F]{6}$' then col := pal[(n % 8) + 1]; end if;
  srt := coalesce(nullif(a->>'sort', '')::int, n + 1);
  if n = 0 and old.id is null then
    -- the shop as it was becomes the default branch
    main_code := case when cd = 'MAIN' then 'HQ' else 'MAIN' end;
    insert into branches(id, name, name_en, code, color, address, phone, is_default, sort, active, created_by, updated_by)
    values (gen_random_uuid(), 'الفرع الرئيسي', 'Main branch', main_code, pal[1],
            (select value from settings where key = 'address'), (select value from settings where key = 'phone'), 1, 0, 1, auth.uid()::text, auth.uid()::text);
    if a->>'color' is null then col := pal[2]; end if;
    def := false; srt := 1;
  end if;
  if (def or coalesce(old.is_default, 0) = 1) and not act then perform bp_raise('DEFAULT_ACTIVE'); end if;
  if def then update branches set is_default = 0, updated_at = greatest(now(), updated_at + interval '1 millisecond') where is_default = 1 and id <> bid; end if;
  insert into branches(id, name, name_en, code, color, address, phone, cr_no, vat_no, whatsapp, map_url, vault_id, is_default, sort, active, created_by, updated_by)
  values (bid, nm, left(nullif(trim(a->>'name_en'), ''), 40), cd, col, left(nullif(trim(a->>'address'), ''), 160), left(nullif(trim(a->>'phone'), ''), 20),
          left(nullif(trim(a->>'cr_no'), ''), 20), left(nullif(trim(a->>'vat_no'), ''), 20), left(nullif(trim(a->>'whatsapp'), ''), 20), mp, vid,
          case when def then 1 else 0 end, srt, case when act then 1 else 0 end, auth.uid()::text, auth.uid()::text)
  on conflict (id) do update set name = excluded.name, name_en = excluded.name_en, code = excluded.code, color = excluded.color,
    address = excluded.address, phone = excluded.phone, cr_no = excluded.cr_no, vat_no = excluded.vat_no, whatsapp = excluded.whatsapp,
    map_url = excluded.map_url, vault_id = excluded.vault_id,
    is_default = case when def or branches.is_default = 1 then 1 else 0 end,
    sort = case when a ? 'sort' then excluded.sort else branches.sort end, active = excluded.active, deleted_at = null,
    updated_by = excluded.updated_by, updated_at = greatest(now(), branches.updated_at + interval '1 millisecond');
  if not exists (select 1 from branches where is_default = 1 and active = 1 and deleted_at is null) then
    update branches set is_default = 1, updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = (select id from branches where deleted_at is null and active = 1 order by sort, created_at limit 1);
  end if;
  perform bp_log('branch.save', 'settings', 'branch', bid::text, nm, jsonb_build_object('code', cd, 'active', act, 'new', old.id is null));
  return bp_branches_list('{}');
end $$;

-- ============================================================================ branches:staff / device / vault / pick
create or replace function bp_branches_staff(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); home uuid := bp_uuid_or_null(a->>'home'); also uuid[]; b branches; s jsonb; h jsonb; o jsonb;
begin
  if not (bp_role() = 'owner' or bp_lim_bool('staff_add') or bp_br_can_set()) then perform bp_raise('FORBIDDEN'); end if;
  if uid is null then perform bp_raise('INVALID_INPUT'); end if;
  if home is not null and not exists (select 1 from branches x where x.id = home and x.deleted_at is null) then perform bp_raise('INVALID_BRANCH'); end if;
  select coalesce(array_agg(distinct x.id), '{}') into also from branches x
   where x.deleted_at is null and x.id is distinct from home
     and x.id::text in (select jsonb_array_elements_text(case when jsonb_typeof(a->'also') = 'array' then a->'also' else '[]' end));
  for b in select * from branches where deleted_at is null loop
    s := bp_br_staff(b.staff);
    select coalesce(jsonb_agg(e), '[]') into h from jsonb_array_elements_text(coalesce(s->'home', '[]')) e where e <> uid::text;
    select coalesce(jsonb_agg(e), '[]') into o from jsonb_array_elements_text(coalesce(s->'also', '[]')) e where e <> uid::text;
    if b.id = home then h := h || to_jsonb(uid::text); elsif b.id = any(also) then o := o || to_jsonb(uid::text); end if;
    if jsonb_build_object('home', h, 'also', o) is distinct from jsonb_build_object('home', coalesce(s->'home', '[]'), 'also', coalesce(s->'also', '[]')) then
      update branches set staff = jsonb_build_object('home', h, 'also', o)::text, updated_by = auth.uid()::text,
        updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = b.id;
    end if;
  end loop;
  perform bp_log('branch.staff', 'settings', 'staff', uid::text, null, jsonb_build_object('home', home, 'also', to_jsonb(also)));
  return jsonb_build_object('ok', true, 'home', home, 'also', to_jsonb(also));
end $$;

create or replace function bp_branches_device(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare did uuid := bp_uuid_or_null(a->>'device_id'); b uuid := bp_uuid_or_null(a->>'branch_id');
begin
  if not (bp_role() = 'owner' or bp_can('settings', 'edit')) then perform bp_raise('FORBIDDEN'); end if;
  if did is null or not exists (select 1 from devices d where d.id = did and d.deleted_at is null) then perform bp_raise('NOT_FOUND'); end if;
  if b is not null and not exists (select 1 from branches x where x.id = b and x.deleted_at is null) then perform bp_raise('INVALID_BRANCH'); end if;
  update devices set branch_id = b, updated_by = auth.uid(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = did;
  perform bp_log('device.update', 'settings', 'device', did::text, null, jsonb_build_object('branch_id', b));
  return jsonb_build_object('ok', true);
end $$;

create or replace function bp_branches_vault(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare vid uuid := bp_uuid_or_null(a->>'vault_id'); b uuid := bp_uuid_or_null(a->>'branch_id');
begin
  if not (bp_role() = 'owner' or bp_can('vaults', 'edit') or bp_br_can_set()) then perform bp_raise('FORBIDDEN'); end if;
  if vid is null or not exists (select 1 from vaults v where v.id = vid and v.deleted_at is null) then perform bp_raise('NOT_FOUND'); end if;
  if b is not null and not exists (select 1 from branches x where x.id = b and x.deleted_at is null) then perform bp_raise('INVALID_BRANCH'); end if;
  update vaults set branch_id = b, updated_by = auth.uid(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = vid;
  return jsonb_build_object('ok', true);
end $$;

-- {branch_id}: the branch the web / phone person works in now (the top bar badge)
create or replace function bp_branches_pick(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare b uuid := bp_uuid_or_null(a->>'branch_id');
begin
  if bp_role() is null then perform bp_raise('FORBIDDEN'); end if;
  if b is null or not (b = any(bp_br_allowed(auth.uid()))) then perform bp_raise('FORBIDDEN'); end if;
  insert into user_prefs(id, prefs) values (auth.uid(), jsonb_build_object('branch', b))
  on conflict (id) do update set prefs = coalesce(user_prefs.prefs, '{}') || jsonb_build_object('branch', b),
    deleted_at = null, updated_at = greatest(now(), user_prefs.updated_at + interval '1 millisecond');
  return bp_branches_list('{}');
end $$;

-- ============================================================================ branches:rules (Settings › الفروع › options)
create or replace function bp_branches_rules(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d uuid; inp jsonb := case when jsonb_typeof(a->'rules') = 'object' then a->'rules' else '{}' end; r jsonb := '{}'; k text;
  defs jsonb := '{"stock":"separate","other":"suggest","recv_confirm":true,"xfer_cost":false,"alert":"branch","price":false,"shared_cust":true,
    "numbering":"branch","receipt":true,"expenses":true,"badge":true,"reports":"all","repairs_cross":true,"close_summary":true,"ask_new_pc":true}';
  enums jsonb := '{"stock":["separate","shared"],"other":["no","suggest","allow"],"alert":["branch","total"],"numbering":["branch","one"],"reports":["all","branch"]}';
begin
  if not bp_br_can_set() then perform bp_raise('FORBIDDEN'); end if;
  select id into d from branches where deleted_at is null and is_default = 1 order by sort limit 1;
  if d is null then perform bp_raise('BRANCHES_OFF'); end if;
  -- only known keys with a valid value, and only what differs from the defaults
  for k in select jsonb_object_keys(defs) loop
    if not inp ? k then continue; end if;
    if jsonb_typeof(defs->k) = 'boolean' and jsonb_typeof(inp->k) = 'boolean' and inp->k <> defs->k then r := r || jsonb_build_object(k, inp->k);
    elsif enums ? k and jsonb_typeof(inp->k) = 'string' and (enums->k) ? (inp->>k) and inp->k <> defs->k then r := r || jsonb_build_object(k, inp->k);
    end if;
  end loop;
  update branches set rules = r::text, updated_by = auth.uid()::text, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = d;
  perform bp_log('branch.save', 'settings', 'branch', d::text, null, jsonb_build_object('rules', r));
  return bp_branches_list('{}');
end $$;

-- ============================================================================ stock per branch
create or replace function bp_branches_stock(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare ids uuid[]; mine uuid := bp_br_eff(bp_cur_branch()); see boolean := bp_br_flag('br_stock'); rows jsonb; meta jsonb;
begin
  if not (bp_can('products', 'view') or bp_can('pos', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  if jsonb_typeof(a->'product_ids') = 'array' then
    select array_agg(bp_uuid_or_null(x)) into ids from (select jsonb_array_elements_text(a->'product_ids') x limit 2000) y;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('product_id', product_id, 'branch_id', branch_id, 'qty', q)), '[]') into rows from (
    select m.product_id, bp_br_eff(m.branch_id) branch_id, sum(m.change) q from stock_moves m
     where m.deleted_at is null and (ids is null or m.product_id = any(ids))
       and (see or bp_br_eff(m.branch_id) = mine)
     group by m.product_id, bp_br_eff(m.branch_id)) x;
  select coalesce(jsonb_agg(jsonb_build_object('product_id', product_id, 'branch_id', branch_id, 'low_stock', low_stock, 'loc_shelf', loc_shelf,
           'loc_row', loc_row, 'price', price)), '[]') into meta
    from branch_products where deleted_at is null and (ids is null or product_id = any(ids));
  return jsonb_build_object('rows', rows, 'meta', meta, 'self', mine);
end $$;

create or replace function bp_br_qty(pid uuid, b uuid) returns bigint language sql stable security definer set search_path = public as $$
  select coalesce(sum(change), 0)::bigint from stock_moves where product_id = pid and deleted_at is null and bp_br_eff(branch_id) = b
$$;
create or replace function bp_branches_product(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); mine uuid := bp_br_eff(bp_cur_branch()); see boolean := bp_br_flag('br_stock');
begin
  if not (bp_can('products', 'view') or bp_can('pos', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  if pid is null then perform bp_raise('INVALID_INPUT'); end if;
  return jsonb_build_object('rows', coalesce((select jsonb_agg(jsonb_build_object('branch_id', b.id, 'qty', bp_br_qty(pid, b.id), 'low_stock', m.low_stock,
      'loc_shelf', m.loc_shelf, 'loc_row', m.loc_row, 'price', m.price) order by b.is_default desc, b.sort, b.created_at)
    from branches b left join branch_products m on m.product_id = pid and m.branch_id = b.id and m.deleted_at is null
   where b.deleted_at is null and b.active = 1 and (see or b.id = mine)), '[]'));
end $$;

create or replace function bp_branches_product_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); p products; r jsonb; b uuid; mid uuid; want bigint; now_q bigint; diff bigint; cap bigint;
  pr bigint; lo int;
begin
  if not bp_can('products', 'edit') then perform bp_raise('FORBIDDEN'); end if;
  select * into p from products where id = pid and deleted_at is null;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  for r in select x from jsonb_array_elements(case when jsonb_typeof(a->'rows') = 'array' then a->'rows' else '[]' end) x limit 50 loop
    b := bp_uuid_or_null(r->>'branch_id');
    if b is null or not exists (select 1 from branches x where x.id = b and x.deleted_at is null) then perform bp_raise('INVALID_BRANCH'); end if;
    pr := case when coalesce((bp_br_rules()->>'price')::boolean, false) and (bp_role() = 'owner' or bp_limit('prod_price') is distinct from 'false'::jsonb)
               and nullif(r->>'price', '') is not null then greatest(0, least(100000000, round((r->>'price')::numeric)))::bigint end;
    lo := case when nullif(r->>'low_stock', '') is null then null else greatest(0, least(100000, round((r->>'low_stock')::numeric)))::int end;
    mid := bp_uuid5('bprod:' || pid || ':' || b);
    insert into branch_products(id, product_id, branch_id, low_stock, loc_shelf, loc_row, price, updated_by)
    values (mid, pid, b, lo, left(nullif(trim(r->>'loc_shelf'), ''), 20), left(nullif(trim(r->>'loc_row'), ''), 20), pr, auth.uid()::text)
    on conflict (id) do update set low_stock = excluded.low_stock, loc_shelf = excluded.loc_shelf, loc_row = excluded.loc_row, price = excluded.price,
      deleted_at = null, updated_by = excluded.updated_by, updated_at = greatest(now(), branch_products.updated_at + interval '1 millisecond');
    if nullif(r->>'qty', '') is not null and p.track_stock = 1 then
      if not (bp_role() = 'owner' or bp_limit('prod_stock') is distinct from 'false'::jsonb) then perform bp_raise('FORBIDDEN'); end if;
      want := round((r->>'qty')::numeric);
      if want < -100000 or want > 1000000 then perform bp_raise('INVALID_NUMBER'); end if;
      now_q := bp_br_qty(pid, b);
      diff := want - now_q;
      if diff <> 0 then
        cap := bp_lim_int('stock_adj_max');
        if bp_role() <> 'owner' and cap > 0 and abs(diff) > cap then perform bp_raise('LIMIT_EXCEEDED'); end if;
        insert into stock_moves(id, product_id, change, reason, branch_id) values (gen_random_uuid(), pid, diff, 'count', b);
        perform bp_log('stock.branch', 'stock', 'product', pid::text, p.name, jsonb_build_object('branch_id', b, 'from', now_q, 'to', want));
      end if;
    end if;
  end loop;
  return jsonb_build_object('ok', true) || bp_branches_product(jsonb_build_object('product_id', pid));
end $$;

-- ============================================================================ transfers «نقل مخزون»
create or replace function bp_xfer_json(t stock_transfers, cost boolean) returns jsonb language sql stable as $$
  select (to_jsonb(t) - 'sync_xid') || jsonb_build_object('items', case when cost then t.items::jsonb
    else coalesce((select jsonb_agg(x - 'cost') from jsonb_array_elements(t.items::jsonb) x), '[]') end)
$$;
create or replace function bp_xfer_cost() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or bp_lim_bool('see_cost') or coalesce((bp_br_rules()->>'xfer_cost')::boolean, false)
$$;
create or replace function bp_xfer_may(k text) returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or (bp_br_flag(k) and (bp_can('products', 'view') or (k = 'br_recv' and bp_can('pos', 'view'))))
$$;
create or replace function bp_xfer_moves(t stock_transfers, step text) returns void
language plpgsql security definer set search_path = public as $$
declare it jsonb; q bigint; r bigint; key text; ch bigint; b uuid; why text;
begin
  for it in select x from jsonb_array_elements(t.items::jsonb) x loop
    q := coalesce((it->>'qty')::bigint, 0); r := coalesce((it->>'recv')::bigint, q);
    if step = 'send' then key := 'out:'; ch := -q; b := t.from_branch; why := 'transfer_out';
    elsif step = 'receive' then key := 'in:'; ch := r; b := t.to_branch; why := 'transfer_in';
    elsif step = 'back' then key := 'back:'; ch := q - r; b := t.from_branch; why := 'transfer_back';
    elsif step = 'cancel' then key := 'undo:'; ch := q; b := t.from_branch; why := 'transfer_undo';
    else return; end if;
    continue when ch = 0;
    continue when not exists (select 1 from products p where p.id = bp_uuid_or_null(it->>'product_id') and p.track_stock = 1);
    insert into stock_moves(id, product_id, change, reason, ref_id, branch_id)
    values (bp_uuid5('xfer:' || t.id || ':' || key || (it->>'product_id')), (it->>'product_id')::uuid, ch, why, t.id, b)
    on conflict (id) do nothing;
  end loop;
end $$;
create or replace function bp_xfer_works(b uuid) returns boolean language sql stable security definer set search_path = public as $$
  select b = any(bp_br_allowed(auth.uid()))
$$;

create or replace function bp_transfers_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare st text := case when a->>'status' in ('draft','sent','received','diff','cancelled') then a->>'status' end; c boolean := bp_xfer_cost();
begin
  if not (bp_xfer_may('br_xfer') or bp_xfer_may('br_recv')) then perform bp_raise('FORBIDDEN'); end if;
  return jsonb_build_object('transfers', coalesce((select jsonb_agg(bp_xfer_json(t, c) order by t.updated_at desc) from (
    select * from stock_transfers where deleted_at is null and (st is null or status = st) order by updated_at desc limit 300) t), '[]'));
end $$;

create or replace function bp_transfers_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare tid uuid := coalesce(bp_uuid_or_null(a->>'id'), gen_random_uuid()); old stock_transfers; f uuid := bp_uuid_or_null(a->>'from_branch');
  tb uuid := bp_uuid_or_null(a->>'to_branch'); it jsonb; items jsonb := '[]'; p products; q bigint; no int; lbl text; pcs bigint := 0; n int := 0;
begin
  if not bp_xfer_may('br_xfer') then perform bp_raise('FORBIDDEN'); end if;
  if not bp_br_on() then perform bp_raise('BRANCHES_OFF'); end if;
  if f is null or tb is null or not exists (select 1 from branches x where x.id = f and x.active = 1 and x.deleted_at is null)
     or not exists (select 1 from branches x where x.id = tb and x.active = 1 and x.deleted_at is null) then perform bp_raise('INVALID_BRANCH'); end if;
  if f = tb then perform bp_raise('SAME_BRANCH'); end if;
  -- a draft may be a request from the receiving branch («اطلب نقل»); sending needs the sending branch
  if not (bp_xfer_works(f) or bp_xfer_works(tb)) then perform bp_raise('FORBIDDEN'); end if;
  if coalesce((a->>'send')::boolean, false) and not bp_xfer_works(f) then perform bp_raise('FORBIDDEN'); end if;
  select * into old from stock_transfers where id = tid and deleted_at is null;
  if old.id is not null and old.status <> 'draft' then perform bp_raise('NOT_DRAFT'); end if;
  for it in select jsonb_build_object('product_id', x->>'product_id', 'qty', sum(round((x->>'qty')::numeric)))
              from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) x
             group by x->>'product_id' loop
    q := (it->>'qty')::bigint;
    if q is null or q < 0 or q > 100000 then perform bp_raise('INVALID_INPUT'); end if;
    continue when q = 0;
    select * into p from products where id = bp_uuid_or_null(it->>'product_id') and deleted_at is null;
    if p.id is null then perform bp_raise('NOT_FOUND'); end if;
    items := items || jsonb_build_object('product_id', p.id, 'name', p.name, 'barcode', p.barcode, 'qty', q, 'cost', coalesce(p.cost, 0));
    pcs := pcs + q; n := n + 1;
  end loop;
  if n = 0 then perform bp_raise('EMPTY'); end if;
  if n > 300 then perform bp_raise('TOO_MANY'); end if;
  no := case when old.id is not null and old.to_branch = tb then old.transfer_no
             else coalesce((select max(transfer_no) from stock_transfers where to_branch = tb), 0) + 1 end;
  lbl := coalesce((select code from branches where id = tb), 'T') || '-T-' || lpad(no::text, 4, '0');
  insert into stock_transfers(id, transfer_no, label, from_branch, to_branch, status, carrier, note, items, pieces, created_by, created_by_name)
  values (tid, no, lbl, f, tb, 'draft', left(nullif(trim(a->>'carrier'), ''), 60), left(nullif(trim(a->>'note'), ''), 300), items::text, pcs, auth.uid()::text, bp_actor_name())
  on conflict (id) do update set from_branch = excluded.from_branch, to_branch = excluded.to_branch, carrier = excluded.carrier, note = excluded.note,
    items = excluded.items, pieces = excluded.pieces, transfer_no = excluded.transfer_no, label = excluded.label,
    updated_at = greatest(now(), stock_transfers.updated_at + interval '1 millisecond');
  if old.id is null then perform bp_log('transfer.create', 'stock', 'transfer', tid::text, lbl, jsonb_build_object('pieces', pcs)); end if;
  if coalesce((a->>'send')::boolean, false) then return bp_transfers_send(jsonb_build_object('id', tid)); end if;
  return jsonb_build_object('transfer', (select bp_xfer_json(t, bp_xfer_cost()) from stock_transfers t where t.id = tid));
end $$;

create or replace function bp_transfers_send(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t stock_transfers;
begin
  if not bp_xfer_may('br_xfer') then perform bp_raise('FORBIDDEN'); end if;
  select * into t from stock_transfers where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.status <> 'draft' then perform bp_raise('NOT_DRAFT'); end if;
  if not bp_xfer_works(t.from_branch) then perform bp_raise('FORBIDDEN'); end if;
  perform bp_xfer_moves(t, 'send');
  update stock_transfers set status = 'sent', sent_at = now(), sent_by_name = bp_actor_name(),
    updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = t.id;
  perform bp_log('transfer.send', 'stock', 'transfer', t.id::text, t.label, jsonb_build_object('pieces', t.pieces));
  if not coalesce((bp_br_rules()->>'recv_confirm')::boolean, true) then
    return bp_transfers_receive(jsonb_build_object('id', t.id, 'auto', true));
  end if;
  return jsonb_build_object('transfer', (select bp_xfer_json(x, bp_xfer_cost()) from stock_transfers x where x.id = t.id));
end $$;

create or replace function bp_transfers_receive(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t stock_transfers; it jsonb; items jsonb := '[]'; q bigint; r bigint; diff boolean := false; short bigint := 0;
begin
  if not bp_xfer_may('br_recv') then perform bp_raise('FORBIDDEN'); end if;
  select * into t from stock_transfers where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.status <> 'sent' then perform bp_raise('NOT_SENT'); end if;
  if not coalesce((a->>'auto')::boolean, false) and not bp_xfer_works(t.to_branch) then perform bp_raise('FORBIDDEN'); end if;
  for it in select x from jsonb_array_elements(t.items::jsonb) x loop
    q := (it->>'qty')::bigint;
    r := case when jsonb_typeof(a->'recv') = 'object' and (a->'recv') ? (it->>'product_id') then round((a->'recv'->>(it->>'product_id'))::numeric) else q end;
    r := greatest(0, least(q, coalesce(r, q)));
    if r <> q then diff := true; short := short + (q - r); end if;
    items := items || (it || jsonb_build_object('recv', r));
  end loop;
  t.items := items::text;
  perform bp_xfer_moves(t, 'receive');
  update stock_transfers set status = case when diff then 'diff' else 'received' end, items = t.items, received_at = now(), received_by_name = bp_actor_name(),
    updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = t.id;
  perform bp_log('transfer.receive', 'stock', 'transfer', t.id::text, t.label, jsonb_build_object('short', short));
  return jsonb_build_object('transfer', (select bp_xfer_json(x, bp_xfer_cost()) from stock_transfers x where x.id = t.id));
end $$;

create or replace function bp_transfers_resolve(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t stock_transfers; how text := case when a->>'how' in ('back','loss') then a->>'how' end;
begin
  if not bp_can('products', 'edit') then perform bp_raise('FORBIDDEN'); end if;
  if how is null then perform bp_raise('INVALID_INPUT'); end if;
  select * into t from stock_transfers where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.status <> 'diff' then perform bp_raise('NO_DIFF'); end if;
  if how = 'back' then perform bp_xfer_moves(t, 'back'); end if;
  update stock_transfers set status = 'received', resolve = how, resolved_at = now(), resolved_by_name = bp_actor_name(),
    updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = t.id;
  perform bp_log('transfer.resolve', 'stock', 'transfer', t.id::text, t.label, jsonb_build_object('how', how));
  return jsonb_build_object('transfer', (select bp_xfer_json(x, bp_xfer_cost()) from stock_transfers x where x.id = t.id));
end $$;

create or replace function bp_transfers_cancel(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t stock_transfers;
begin
  if not bp_xfer_may('br_xfer') then perform bp_raise('FORBIDDEN'); end if;
  select * into t from stock_transfers where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.status not in ('draft','sent') then perform bp_raise('NOT_SENT'); end if;
  if t.status = 'sent' then perform bp_xfer_moves(t, 'cancel'); end if;
  update stock_transfers set status = 'cancelled', deleted_at = case when t.status = 'draft' then now() end,
    updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = t.id;
  perform bp_log('transfer.cancel', 'stock', 'transfer', t.id::text, t.label, '{}');
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ purchases:setBranch
create or replace function bp_purchases_set_branch(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'id'); b uuid := bp_uuid_or_null(a->>'branch_id');
begin
  if not bp_can('purchases', 'add') then perform bp_raise('FORBIDDEN'); end if;
  if b is null or not exists (select 1 from branches x where x.id = b and x.active = 1 and x.deleted_at is null) then perform bp_raise('INVALID_BRANCH'); end if;
  if not exists (select 1 from purchases p where p.id = pid) then perform bp_raise('NOT_FOUND'); end if;
  update purchases set branch_id = b where id = pid;
  update stock_moves set branch_id = b where ref_id = pid and reason in ('purchase','count','purchase_void');
  update expenses set branch_id = b where id = (select expense_id from purchases where id = pid);
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ branches:report
create or replace function bp_branches_report(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := case when a->>'from' ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'from' else '0000-01-01' end;
  t text := case when a->>'to' ~ '^\\d{4}-\\d{2}-\\d{2}$' then a->>'to' else '9999-12-31' end;
begin
  if not (bp_role() = 'owner' or (bp_lim_bool('br_reports') and bp_can('reports', 'view'))) then perform bp_raise('FORBIDDEN'); end if;
  return jsonb_build_object('from', f, 'to', t, 'rows', coalesce((select jsonb_agg(r order by r.srt) from (
    select b.sort srt, b.id branch_id,
      coalesce(s.tot, 0) sales, coalesce(s.vat, 0) vat, coalesce(s.cost, 0) cost, coalesce(s.n, 0) invoices, coalesce(e.amt, 0) expenses,
      greatest(coalesce(v.val, 0), 0) stock_value,
      coalesce(s.tot, 0) - coalesce(s.vat, 0) - coalesce(s.cost, 0) - coalesce(e.amt, 0) profit,
      case when coalesce(s.n, 0) > 0 then round(s.tot::numeric / s.n)::bigint else 0 end avg,
      (select i.name from sale_items i join sales x on x.id = i.sale_id
        where x.deleted_at is null and i.deleted_at is null and x.status = 'paid' and left(x.sold_at, 10) between f and t and bp_br_eff(x.branch_id) = b.id
        group by i.name order by sum(i.qty) desc limit 1) best
    from branches b
    left join (select bp_br_eff(branch_id) bid, sum(total) tot, sum(vat) vat, sum(cost_total) cost, count(*) n from sales
                where deleted_at is null and status = 'paid' and left(sold_at, 10) between f and t group by 1) s on s.bid = b.id
    left join (select bp_br_eff(branch_id) bid, sum(amount) amt from expenses where deleted_at is null and left(spent_at, 10) between f and t group by 1) e on e.bid = b.id
    left join (select bp_br_eff(m.branch_id) bid, sum(m.change * p.cost) val from stock_moves m join products p on p.id = m.product_id
                where m.deleted_at is null and p.deleted_at is null and p.track_stock = 1 group by 1) v on v.bid = b.id
    where b.deleted_at is null and b.active = 1) r), '[]'));
end $$;

-- ============================================================================ permissions: br_* (shared/perms.json)
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_perms_normalize(jsonb)'::regprocedure);
  if position('''br_switch''' in d) = 0 then
    d := regexp_replace(d, '''pc_only''\\]', '''pc_only'',''br_switch'',''br_reports'']');
    d := regexp_replace(d, '''loy_redeem'',', '''loy_redeem'',''br_stock'',''br_xfer'',''br_recv'',');
    if position('''br_switch''' in d) = 0 or position('''br_recv''' in d) = 0 then raise exception 'bp_perms_normalize: the lists were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_perm_preset(text)'::regprocedure);
  if position('br_stock' in d) = 0 then
    d := replace(d, '"loy_redeem":true', '"loy_redeem":true,"br_stock":true,"br_xfer":true,"br_recv":true');
    d := replace(d, '"vault_move_max":100000', '"br_switch":true,"br_reports":true,"vault_move_max":100000');
    if position('br_stock' in d) = 0 then raise exception 'bp_perm_preset: the presets were not found'; end if;
    execute d;
  end if;
  -- (Settings › الفروع options live on the default branch row: no sales_rules / settings change)
end $$;

-- ============================================================================ sync: the three tables + branch_id, sync_rules 35
do $$ declare d text; t text; n int;
begin
  d := pg_get_functiondef('bp_sync_tables()'::regprocedure);
  if position('''stock_transfers''' in d) = 0 then
    d := regexp_replace(d, '''\\]', ''',''branches'',''branch_products'',''stock_transfers'']');
    if position('''stock_transfers''' in d) = 0 then raise exception 'bp_sync_tables: the list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''stock_transfers''' in d) = 0 then
    foreach t in array array['sales','stock_moves','expenses','purchases','devices','vaults'] loop
      d := regexp_replace(d, '(when ''' || t || '''\\s+then array\\[[^\\]]*)\\]', '\\1,''branch_id'']');
    end loop;
    d := regexp_replace(d, '(when ''loyalty_moves'')', 'when ''branches''         then array[''id'',''name'',''name_en'',''code'',''color'',''address'',''phone'',''cr_no'',''vat_no'',''whatsapp'',''map_url'',''vault_id'',''is_default'',''sort'',''active'',''staff'',''rules'',''created_by'',''updated_by'',''created_at'',''updated_at'',''deleted_at'']
    when ''branch_products''  then array[''id'',''product_id'',''branch_id'',''low_stock'',''loc_shelf'',''loc_row'',''price'',''updated_by'',''created_at'',''updated_at'',''deleted_at'']
    when ''stock_transfers''  then array[''id'',''transfer_no'',''label'',''from_branch'',''to_branch'',''status'',''carrier'',''note'',''items'',''pieces'',''sent_at'',''sent_by_name'',''received_at'',''received_by_name'',''resolve'',''resolved_at'',''resolved_by_name'',''created_by'',''created_by_name'',''created_at'',''updated_at'',''deleted_at'']
    \\1');
    select count(*) into n from regexp_matches(d, '''branch_id''', 'g');
    if position('''stock_transfers''' in d) = 0 or n < 7 then raise exception 'bp_sync_cols: lists not found (%)', n; end if;
    execute d;
  end if;
  -- never lower the number another file of this release already raised
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  select coalesce(max((m[1])::int), 0) into n from regexp_matches(d, '''sync_rules'', ([0-9]+)', 'g') m;
  if n < 35 then
    d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 35');
    execute d;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_branches_list(jsonb)', 'bp_branches_save(jsonb)', 'bp_branches_staff(jsonb)', 'bp_branches_device(jsonb)', 'bp_branches_vault(jsonb)',
                           'bp_branches_pick(jsonb)', 'bp_branches_rules(jsonb)', 'bp_branches_stock(jsonb)', 'bp_branches_product(jsonb)', 'bp_branches_product_save(jsonb)',
                           'bp_branches_report(jsonb)', 'bp_purchases_set_branch(jsonb)', 'bp_transfers_list(jsonb)', 'bp_transfers_save(jsonb)',
                           'bp_transfers_send(jsonb)', 'bp_transfers_receive(jsonb)', 'bp_transfers_resolve(jsonb)', 'bp_transfers_cancel(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- inside only (bp_cur_branch runs as the column default of the inserting person, so it stays callable)
  foreach f in array array['bp_br_default()', 'bp_br_on()', 'bp_br_eff(uuid)', 'bp_br_flag(text)', 'bp_br_allowed(uuid)', 'bp_br_home(uuid)', 'bp_br_rules()',
                           'bp_br_can_set()', 'bp_br_qty(uuid,uuid)', 'bp_xfer_cost()', 'bp_xfer_may(text)', 'bp_xfer_moves(stock_transfers,text)', 'bp_xfer_works(uuid)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  revoke all on function bp_cur_branch() from public, anon;
  grant execute on function bp_cur_branch() to authenticated;
end $$;
`;export{e as default};
