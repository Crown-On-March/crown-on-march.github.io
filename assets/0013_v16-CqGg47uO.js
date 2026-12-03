const e=`-- 0013: Board Phone POS 1.6 — cash vaults and their ledger, sales linked to vaults, the end-of-day close,
-- recharge vouchers as their own category, the balance match ("مطابقة الرصيد"). docs/spec-1.6.md.
--
-- Run after 0012_v15.sql. Re-runnable: only \`create ... if not exists\`, \`create or replace\`,
-- \`alter table ... add column if not exists\`, constraints added inside \`if not exists\` blocks,
-- \`insert ... on conflict\` and grants. It never removes a table, a column, a row or a function, so 1.3 / 1.4 / 1.5
-- apps keep working against it. (0010's grant loop revokes every bp_* function it does not list: if 0010 is ever
-- run again, run 0011, 0012 and then this file after it.)
--
--   * vaults, vault_moves (append-only ledger), sale_vaults (append-only: how the money of one sale was shared
--     between vaults), day_closes (one row per date; an approved close never changes).
--   * the main vault (bp_uuid5('vault:main')) and the vouchers category (bp_uuid5('default-category:Recharge cards'))
--     with the same ids as the PC; products.operator.
--   * the setting vault_rules {rules, card_vault_id, transfer_vault_id, start_at}. start_at: vaults count sales,
--     refunds and expenses from then on.
--   * a web (W) sale is split between vaults when its transaction commits (a deferred trigger), with the same
--     function as the PC (electron/vault-split.js); a PC sale brings its own sale_vaults rows.
--   * a vault's balance is computed, never stored (bp_vault_flows = electron/vaults.js flows).
--   * RPCs bp_vaults_* and bp_close_* (the same objects as electron/vaults.js).
--   * permissions: areas vaults, close, customers; limits vault_match, vault_move_sale, vault_transfer,
--     export_customers. Staff on a preset get the preset's new cells.
--   * bp_me reports sync_rules 13: a 1.6 PC holds its new tables and the vault_rules setting until it sees 13.

-- ============================================================================ tables
alter table products add column if not exists operator text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_operator_ok') then
    alter table products add constraint products_operator_ok
      check (operator is null or operator in ('stc','mobily','zain','salam','lebara','virgin','friendi','redbull','other'));
  end if;
end $$;

create table if not exists vaults (
  id uuid primary key,
  name text not null,
  kind text not null default 'cash',
  ref_no text,
  counted boolean not null default true,
  staff_visible boolean not null default true,
  is_default boolean not null default false,
  sort int not null default 0,
  active boolean not null default true,
  color text, created_by uuid, updated_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists vault_moves (
  id uuid primary key,
  vault_id uuid not null references vaults(id),
  amount bigint not null,
  kind text not null,
  ref_id uuid, ref_label text, reason text,
  moved_at text not null,
  created_by uuid, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists sale_vaults (
  id uuid primary key,
  sale_id uuid not null references sales(id),
  vault_id uuid not null references vaults(id),
  method text not null,
  amount bigint not null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists day_closes (
  id uuid primary key,
  close_date text not null unique,
  status text not null default 'draft',
  counts jsonb not null default '{}',
  keep bigint, deposit jsonb, report jsonb, note text,
  saved_by uuid, saved_by_name text, approved_by uuid, approved_by_name text, approved_at text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'vaults_kind_ok') then
    alter table vaults add constraint vaults_kind_ok check (kind in ('cash','bank','wallet'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'vaults_name_ok') then
    alter table vaults add constraint vaults_name_ok check (length(name) between 1 and 60);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'vault_moves_kind_ok') then
    alter table vault_moves add constraint vault_moves_kind_ok check (kind in ('opening','transfer','count_diff','sale_move','adjust'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sale_vaults_method_ok') then
    alter table sale_vaults add constraint sale_vaults_method_ok check (method in ('cash','card','transfer'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'day_closes_status_ok') then
    alter table day_closes add constraint day_closes_status_ok check (status in ('draft','approved'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'day_closes_date_ok') then
    alter table day_closes add constraint day_closes_date_ok check (close_date ~ '^\\d{4}-\\d{2}-\\d{2}$');
  end if;
end $$;

create index if not exists vaults_sync_xid on vaults(sync_xid);
create index if not exists vault_moves_sync_xid on vault_moves(sync_xid);
create index if not exists vault_moves_vault on vault_moves(vault_id, moved_at);
create index if not exists vault_moves_ref on vault_moves(ref_id);
create index if not exists sale_vaults_sync_xid on sale_vaults(sync_xid);
create index if not exists sale_vaults_sale on sale_vaults(sale_id);
create index if not exists day_closes_sync_xid on day_closes(sync_xid);

alter table vaults enable row level security;
alter table vault_moves enable row level security;
alter table sale_vaults enable row level security;
alter table day_closes enable row level security;
revoke all on vaults, vault_moves, sale_vaults, day_closes from anon, authenticated;
create or replace trigger vaults_xid before update on vaults for each row execute function bp_touch_xid();
create or replace trigger vault_moves_xid before update on vault_moves for each row execute function bp_touch_xid();
create or replace trigger sale_vaults_xid before update on sale_vaults for each row execute function bp_touch_xid();
create or replace trigger day_closes_xid before update on day_closes for each row execute function bp_touch_xid();

-- the ledger and the split rows are append-only: a mistake is corrected by a reverse move
create or replace function bp_ledger_immutable() returns trigger language plpgsql as
$$ begin perform bp_raise('LEDGER_IMMUTABLE'); return null; end $$;
create or replace trigger vault_moves_no_change before update or delete on vault_moves for each row execute function bp_ledger_immutable();
create or replace trigger sale_vaults_no_change before update or delete on sale_vaults for each row execute function bp_ledger_immutable();
-- an approved close never changes
create or replace function bp_close_immutable() returns trigger language plpgsql as
$$ begin
  if old.status = 'approved' and (new.status <> 'approved' or new.counts is distinct from old.counts or new.deposit is distinct from old.deposit
                                  or new.report is distinct from old.report or new.keep is distinct from old.keep
                                  or new.deleted_at is distinct from old.deleted_at) then
    perform bp_raise('DAY_CLOSED');
  end if;
  return new;
end $$;
create or replace trigger day_closes_no_change before update on day_closes for each row execute function bp_close_immutable();

-- ============================================================================ rows with fixed ids (same as the PC)
insert into vaults(id, name, kind, counted, staff_visible, is_default, sort, active)
values (bp_uuid5('vault:main'), 'الخزنة الرئيسية', 'cash', true, true, true, 0, true)
on conflict (id) do nothing;
insert into categories(id, name_ar, name_en, color, sort)
select bp_uuid5('default-category:Recharge cards'), 'كروت الشحن', 'Recharge cards', '#0E9F6E', coalesce(max(sort), -1) + 1 from categories
on conflict (id) do nothing;
-- vaults count from the moment 1.6 reached the cloud (spec §1); a PC that already started keeps its own start
-- until it pulls this row
insert into settings(key, value, updated_at)
values ('vault_rules', jsonb_build_object('rules', '[]'::jsonb, 'card_vault_id', null, 'transfer_vault_id', null, 'start_at', bp_now_local())::text, '2000-01-01T00:00:00Z')
on conflict (key) do nothing;

-- ============================================================================ settings: vault_rules is a JSON object
create or replace function bp_setting_check(k text, v text) returns text language plpgsql immutable as $$
declare j jsonb;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules', 'device_types', 'vault_rules') then
    if v is null or length(v) > 8000 then perform bp_raise('TEMPLATE_INVALID'); end if;
    begin j := v::jsonb; exception when others then perform bp_raise('TEMPLATE_INVALID'); end;
    if jsonb_typeof(j) <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_template' then -- ZATCA: the QR code is always printed
      j := j || jsonb_build_object('show', (case when jsonb_typeof(j->'show') = 'object' then j->'show' else '{}' end) || '{"qr":true}');
    end if;
    if k = 'attendance_settings' then
      if (j ? 'auto_out_after_min' and (jsonb_typeof(j->'auto_out_after_min') <> 'number' or (j->>'auto_out_after_min')::numeric not between 0 and 720))
         or (j ? 'geofence_radius_m' and (jsonb_typeof(j->'geofence_radius_m') <> 'number' or (j->>'geofence_radius_m')::numeric not between 10 and 5000))
         or (j ? 'auto_out_time' and coalesce(j->>'auto_out_time', '') not in ('shift_end', 'last_activity'))
         or (j ? 'web_limit' and coalesce(j->>'web_limit', '') not in ('location', 'none', 'wifi'))
         or (j ? 'edit_roles' and jsonb_typeof(j->'edit_roles') <> 'array') then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'device_types' and jsonb_typeof(j->'types') <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'vault_rules' and jsonb_typeof(coalesce(j->'rules', '[]')) <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    return j::text;
  elsif k = 'invoice_logo' then
    v := coalesce(v, '');
    if v = '' then return ''; end if;
    if length(v) > 120000 then perform bp_raise('LOGO_TOO_LARGE'); end if;
    if v !~ '^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$' then perform bp_raise('TEMPLATE_INVALID'); end if;
    return v;
  end if;
  return v;
end $$;

-- ============================================================================ permissions (spec §7)
create or replace function bp_perm_areas() returns text[] language sql immutable as
$$ select array['pos','sales','purchases','expenses','products','reports','notes','settings','vaults','close','customers'] $$;

create or replace function bp_perm_unused(area text, action text) returns boolean language sql immutable as $$
  select (area = 'pos' and action = 'delete') or (area = 'reports' and action in ('add','edit','delete'))
      or (area = 'settings' and action in ('add','delete')) or (area = 'close' and action in ('edit','delete'))
$$;

create or replace function bp_perms_normalize(p jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare ar text; ac text; src jsonb; v jsonb; cell jsonb; areas jsonb := '{}'; lim jsonb; l jsonb := '{}'; any_w boolean; k text; n numeric;
  bools constant text[] := array['see_cost','edit_price','open_drawer','export','own_sales_only',
                                 'vault_match','vault_move_sale','vault_transfer','export_customers'];
begin
  if p is null or jsonb_typeof(p) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
  if jsonb_typeof(p->'areas') not in ('object','null') or jsonb_typeof(p->'limits') not in ('object','null') then perform bp_raise('INVALID_PERMS'); end if;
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
  foreach k in array array['max_discount_pct','refund_limit'] loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) not in ('number','null') then perform bp_raise('INVALID_PERMS'); end if;
    n := coalesce(round((v #>> '{}')::numeric), 0);
    if k = 'max_discount_pct' then n := least(greatest(n, 0), 100); else n := greatest(n, 0); end if;
    l := l || jsonb_build_object(k, n::bigint);
  end loop;
  l := l || jsonb_build_object('refunds', (areas->'sales'->>'add')::boolean, 'edit_invoices', (areas->'sales'->>'edit')::boolean,
                               'void', (areas->'sales'->>'delete')::boolean);
  return jsonb_build_object('v', 1, 'areas', areas, 'limits', l);
end $$;

-- shared/perms.json presets
create or replace function bp_perm_preset(name text) returns jsonb language plpgsql immutable set search_path = public as $$
begin
  return case name
    when 'cashier' then bp_perm_letters('{"pos":"vae","sales":"v","products":"v","notes":"va","close":"va","customers":"va"}',
      '{"max_discount_pct":0,"see_cost":false,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":false,"own_sales_only":true}')
    when 'supervisor' then bp_perm_letters('{"pos":"vae","sales":"vae","purchases":"va","expenses":"va","products":"vae","reports":"v","notes":"vaed","vaults":"va","close":"va","customers":"vae"}',
      '{"max_discount_pct":10,"see_cost":false,"edit_price":false,"refund_limit":50000,"open_drawer":true,"export":false,"own_sales_only":false}')
    when 'accountant' then bp_perm_letters('{"sales":"v","purchases":"vae","expenses":"vaed","products":"v","reports":"v","notes":"va","settings":"v","vaults":"v","close":"v","customers":"v"}',
      '{"max_discount_pct":0,"see_cost":true,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":true,"own_sales_only":false}')
    when 'owner' then bp_perm_letters('{"pos":"vaed","sales":"vaed","purchases":"vaed","expenses":"vaed","products":"vaed","reports":"vaed","notes":"vaed","settings":"vaed","vaults":"vaed","close":"vaed","customers":"vaed"}',
      '{"max_discount_pct":100,"see_cost":true,"edit_price":true,"refund_limit":0,"open_drawer":true,"export":true,"own_sales_only":false,"vault_match":true,"vault_move_sale":true,"vault_transfer":true,"export_customers":true}')
    when 'none' then bp_perms_normalize('{}')
    else bp_raise_jsonb('INVALID_PERMS') end;
end $$;

-- staff on a preset get the preset's cells of the new areas; everyone gets the new cells / limits (false)
update staff_access sa set
  perms = bp_perms_normalize(jsonb_set(coalesce(sa.perms, '{}'::jsonb), '{areas}',
            coalesce(sa.perms->'areas', '{}'::jsonb)
            || case when sa.preset in ('cashier','supervisor','accountant')
                    then (select jsonb_object_agg(k, bp_perm_preset(sa.preset)->'areas'->k) from unnest(array['vaults','close','customers']) k)
                    else '{}'::jsonb end)),
  updated_at = now()
where sa.perms ? 'areas' and sa.role = 'staff'
  and not (sa.perms->'areas' ? 'vaults' and sa.perms->'areas' ? 'close' and sa.perms->'areas' ? 'customers');

-- ============================================================================ vaults: helpers
-- {rules, card_vault_id, transfer_vault_id, start_at, main, active: [ids]}
create or replace function bp_vault_cfg() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb; m uuid;
begin
  select case when value is null or value = '' then '{}'::jsonb else value::jsonb end into v from settings where key = 'vault_rules';
  v := coalesce(v, '{}');
  if jsonb_typeof(v) <> 'object' then v := '{}'; end if;
  select id into m from vaults where deleted_at is null and active and is_default order by sort limit 1;
  return jsonb_build_object(
    'rules', case when jsonb_typeof(v->'rules') = 'array' then v->'rules' else '[]'::jsonb end,
    'card_vault_id', nullif(v->>'card_vault_id', ''), 'transfer_vault_id', nullif(v->>'transfer_vault_id', ''),
    'start_at', coalesce(nullif(v->>'start_at', ''), ''),
    'main', coalesce(m, bp_uuid5('vault:main')),
    'active', coalesce((select jsonb_agg(id::text) from vaults where deleted_at is null and active), '[]'));
end $$;

-- the vault a method's money goes to when no rule takes it (vault-split.js defaultVault)
create or replace function bp_vault_default(c jsonb, m text) returns uuid language sql immutable as $$
  select case m
    when 'cash' then (c->>'main')::uuid
    when 'card' then case when c->'active' ? coalesce(c->>'card_vault_id', '') then (c->>'card_vault_id')::uuid end
    else case when c->'active' ? coalesce(c->>'transfer_vault_id', '') then (c->>'transfer_vault_id')::uuid end
  end
$$;

-- the first rule whose every condition holds (vault-split.js pickVault)
create or replace function bp_vault_pick(c jsonb, m text, vouchers boolean, dev text, uid text) returns uuid language plpgsql immutable as $$
declare r jsonb;
begin
  for r in select x from jsonb_array_elements(coalesce(c->'rules', '[]')) x loop
    if jsonb_typeof(r) <> 'object' or coalesce(r->>'vault_id', '') = '' or not (c->'active' ? (r->>'vault_id')) then continue; end if;
    if coalesce((r->>'vouchers')::boolean, false) and not vouchers then continue; end if;
    if coalesce(r->>'method', '') <> '' and r->>'method' <> m then continue; end if;
    if coalesce(r->>'device_id', '') <> '' and r->>'device_id' is distinct from dev then continue; end if;
    if coalesce(r->>'user_id', '') <> '' and r->>'user_id' is distinct from uid then continue; end if;
    return (r->>'vault_id')::uuid;
  end loop;
  return bp_vault_default(c, m);
end $$;

-- M shared by weights w, largest remainder, ties to the earlier line (vault-split.js share)
create or replace function bp_vault_share(mm bigint, w bigint[]) returns bigint[] language plpgsql immutable as $$
declare n int := coalesce(array_length(w, 1), 0); s numeric := 0; ws bigint[] := '{}'; base bigint[] := '{}'; left_ bigint; i int; k int;
  ord int[];
begin
  if n = 0 then return '{}'; end if;
  for i in 1..n loop s := s + greatest(0, w[i]); end loop;
  for i in 1..n loop ws := ws || case when s > 0 then greatest(0, w[i]) else 1 end; end loop;
  if s <= 0 then s := n; end if;
  for i in 1..n loop base := base || floor((mm::numeric * ws[i]) / s)::bigint; end loop;
  left_ := mm - (select sum(x) from unnest(base) x);
  select array_agg(i0 order by rem desc, i0) into ord
    from (select g i0, (mm::numeric * ws[g]) % s rem from generate_series(1, n) g) z;
  k := 1;
  while left_ > 0 loop
    base[ord[k]] := base[ord[k]] + 1;
    left_ := left_ - 1;
    k := case when k >= n then 1 else k + 1 end;
  end loop;
  return base;
end $$;

-- money of a sale per method (vault-split.js methodAmounts)
create or replace function bp_vault_method_amount(total bigint, credit bigint, pm text, card_part bigint, m text) returns bigint language sql immutable as $$
  select case
    when greatest(0, coalesce(total, 0) - coalesce(credit, 0)) <= 0 or pm not in ('cash','card','transfer') then 0
    when m = 'card' and pm = 'cash' then least(greatest(0, coalesce(total, 0) - coalesce(credit, 0)), greatest(0, coalesce(card_part, 0)))
    when m = pm then greatest(0, coalesce(total, 0) - coalesce(credit, 0))
                     - case when pm = 'cash' then least(greatest(0, coalesce(total, 0) - coalesce(credit, 0)), greatest(0, coalesce(card_part, 0))) else 0 end
    else 0 end
$$;

-- {lines: [{amount, vouchers}], total, credit, method, card_part, device_id, user_id} -> [{vault_id, method, amount}]
-- (vault-split.js splitSale; test/v16-cloud checks both give the same answer)
create or replace function bp_vault_split(a jsonb, c jsonb) returns jsonb language plpgsql immutable as $$
declare m text; mm bigint; parts bigint[]; w bigint[]; vs boolean[]; i int; v uuid; acc jsonb := '{}'; k text; ord text[] := '{}';
  dev text := nullif(a->>'device_id', ''); uid text := nullif(a->>'user_id', ''); n int;
begin
  select coalesce(array_agg(greatest(0, round(coalesce((l->>'amount')::numeric, 0)))::bigint order by o), '{}'),
         coalesce(array_agg(coalesce((l->>'vouchers')::boolean, false) order by o), '{}')
    into w, vs from jsonb_array_elements(coalesce(a->'lines', '[]')) with ordinality x(l, o);
  n := coalesce(array_length(w, 1), 0);
  foreach m in array array['cash','card','transfer'] loop
    mm := bp_vault_method_amount(round((a->>'total')::numeric)::bigint, round(coalesce((a->>'credit')::numeric, 0))::bigint, a->>'method',
                                 round(coalesce((a->>'card_part')::numeric, 0))::bigint, m);
    if mm = 0 then continue; end if;
    parts := case when n > 0 then bp_vault_share(mm, w) else array[mm] end;
    for i in 1..coalesce(array_length(parts, 1), 0) loop
      if parts[i] = 0 then continue; end if;
      v := bp_vault_pick(c, m, case when n > 0 then vs[i] else false end, dev, uid);
      k := coalesce(v::text, '') || '|' || m;
      if not acc ? k then ord := ord || k; end if;
      acc := acc || jsonb_build_object(k, coalesce((acc->>k)::bigint, 0) + parts[i]);
    end loop;
  end loop;
  return coalesce((select jsonb_agg(jsonb_build_object('vault_id', nullif(split_part(x, '|', 1), ''), 'method', split_part(x, '|', 2), 'amount', (acc->>x)::bigint) order by o)
                   from unnest(ord) with ordinality u(x, o)), '[]');
end $$;

-- a web sale is split between vaults when its transaction commits (the lines exist by then). The PC sends the
-- rows of its own sales. Cash of the default vault needs no row (it is the default); no vault: not written.
create or replace function bp_sale_vaults_auto() returns trigger language plpgsql security definer set search_path = public as $$
declare s sales; c jsonb; p jsonb;
begin
  select * into s from sales where id = new.id;
  if s.id is null or s.device_code <> 'W' or s.status <> 'paid' or exists (select 1 from sale_vaults where sale_id = s.id) then return null; end if;
  c := bp_vault_cfg();
  for p in select x from jsonb_array_elements(bp_vault_split(jsonb_build_object(
      'lines', coalesce((select jsonb_agg(jsonb_build_object('amount', i.line_total, 'vouchers', pr.category_id = bp_uuid5('default-category:Recharge cards')) order by i.created_at, i.id)
                         from sale_items i left join products pr on pr.id = i.product_id where i.sale_id = s.id and i.deleted_at is null), '[]'),
      'total', s.total, 'credit', s.credit_applied, 'method', s.payment_method, 'card_part', s.card_part,
      'device_id', bp_header_device(), 'user_id', s.created_by), c)) x loop
    if p->>'vault_id' is null then continue; end if;
    if p->>'method' = 'cash' and (p->>'vault_id')::uuid = (c->>'main')::uuid then continue; end if;
    insert into sale_vaults(id, sale_id, vault_id, method, amount)
    values (bp_uuid5(s.id::text || ':' || (p->>'vault_id') || ':' || (p->>'method')), s.id, (p->>'vault_id')::uuid, p->>'method', (p->>'amount')::bigint)
    on conflict (id) do nothing;
  end loop;
  return null;
end $$;
drop trigger if exists sales_vaults_auto on sales;
create constraint trigger sales_vaults_auto after insert on sales deferrable initially deferred
  for each row when (new.device_code = 'W') execute function bp_sale_vaults_auto();

-- what came in / went out of every vault in [p_from, p_to) ('' = since the start). vault_id null: unlinked money.
-- (electron/vaults.js flows)
create or replace function bp_vault_flows(p_from text, p_to text)
returns table(vault_id uuid, sales bigint, refunds bigint, expenses bigint, moves bigint)
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_vault_cfg(); st text := coalesce(c->>'start_at', ''); f text; t text := coalesce(nullif(p_to, ''), '9999');
  mf text := coalesce(p_from, '');
begin
  f := case when coalesce(p_from, '') > st then p_from else st end;
  return query
  with ps as (select s.* from sales s where s.status = 'paid' and s.deleted_at is null and (f = '' or s.sold_at >= f) and s.sold_at < t),
  x(vid, k, a) as (
    select sv.vault_id, 'sales'::text, sv.amount from sale_vaults sv join ps on ps.id = sv.sale_id where sv.deleted_at is null
    union all
    select bp_vault_default(c, m.m), 'sales', sum(
             case m.m when 'cash' then case when ps.payment_method = 'cash' then ps.total - coalesce(ps.credit_applied, 0) - coalesce(ps.card_part, 0) else 0 end
                      when 'card' then case when ps.payment_method = 'card' then ps.total - coalesce(ps.credit_applied, 0) else coalesce(ps.card_part, 0) end
                      else case when ps.payment_method = 'transfer' then ps.total - coalesce(ps.credit_applied, 0) else 0 end end
             - coalesce((select sum(sv.amount) from sale_vaults sv where sv.sale_id = ps.id and sv.method = m.m and sv.deleted_at is null), 0))::bigint
      from ps cross join (values ('cash'), ('card'), ('transfer')) m(m) group by m.m
    union all
    select coalesce(r.vid, bp_vault_default(c, r.method)), 'refunds', r.a
      from (select ad.method, sum(case when ad.doc_type = 'CN' then -ad.paid else ad.paid end)::bigint a,
                   (select sv.vault_id from sale_vaults sv where sv.sale_id = ad.sale_id and sv.method = ad.method and sv.deleted_at is null
                     order by sv.amount desc limit 1) vid
              from adjustments ad join sales s on s.id = ad.sale_id
             where ad.deleted_at is null and ad.purpose in ('return','edit') and ad.method in ('cash','card','transfer') and s.status = 'paid'
               and (f = '' or ad.issued_at >= f) and ad.issued_at < t
             group by ad.method, vid) r
    union all
    select bp_vault_default(c, e.payment_method), 'expenses', -sum(e.amount)::bigint from expenses e
     where e.deleted_at is null and (f = '' or e.spent_at >= f) and e.spent_at < t group by e.payment_method
    union all
    select vm.vault_id, 'moves', sum(vm.amount)::bigint from vault_moves vm
     where vm.deleted_at is null and (mf = '' or vm.moved_at >= mf) and vm.moved_at < t group by vm.vault_id)
  select x.vid, coalesce(sum(x.a) filter (where x.k = 'sales'), 0)::bigint, coalesce(sum(x.a) filter (where x.k = 'refunds'), 0)::bigint,
         coalesce(sum(x.a) filter (where x.k = 'expenses'), 0)::bigint, coalesce(sum(x.a) filter (where x.k = 'moves'), 0)::bigint
    from x where x.a is not null and x.a <> 0 group by x.vid;
end $$;

-- {vault id: balance, "": unlinked} at a local time (default: now)
create or replace function bp_vault_balances(p_at text default null) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(coalesce(f.vault_id::text, ''), f.sales + f.refunds + f.expenses + f.moves), '{}')
    from bp_vault_flows('', coalesce(p_at, '9999')) f
$$;

create or replace function bp_vault_visible(v vaults) returns boolean language sql stable security definer set search_path = public as
$$ select bp_role() = 'owner' or v.staff_visible $$;

create or replace function bp_vault_json(v vaults, bal jsonb) returns jsonb language sql stable as
$$ select (to_jsonb(v) - 'sync_xid') || jsonb_build_object('balance', coalesce((bal->>(v.id::text))::bigint, 0)) $$;

create or replace function bp_vault_get(vid text) returns vaults language plpgsql stable security definer set search_path = public as $$
declare v vaults;
begin
  select * into v from vaults where id = bp_uuid_or_null(vid) and deleted_at is null;
  if v.id is null then perform bp_raise('NOT_FOUND'); end if;
  return v;
end $$;

create or replace function bp_actor_name() returns text language sql stable security definer set search_path = public as
$$ select coalesce((select display_name from profiles where user_id = auth.uid()), 'المالك') $$;

create or replace function bp_vault_move(p_id uuid, vid uuid, amt bigint, k text, ref uuid, lbl text, rsn text, at text) returns uuid
language plpgsql security definer set search_path = public as $$
declare mid uuid := coalesce(p_id, gen_random_uuid());
begin
  insert into vault_moves(id, vault_id, amount, kind, ref_id, ref_label, reason, moved_at, created_by, created_by_name)
  values (mid, vid, amt, k, ref, lbl, rsn, coalesce(at, bp_now_local()), auth.uid(), bp_actor_name());
  return mid;
end $$;

create or replace function bp_day_after(d text) returns text language sql immutable as
$$ select to_char(d::date + 1, 'YYYY-MM-DD') $$;

create or replace function bp_closed_day(d text) returns boolean language sql stable security definer set search_path = public as
$$ select exists (select 1 from day_closes where close_date = d and deleted_at is null and status = 'approved') $$;

create or replace function bp_last_count(vid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('amount', amount, 'moved_at', moved_at, 'created_by_name', created_by_name, 'ref_label', ref_label)
    from vault_moves where vault_id = vid and kind = 'count_diff' and deleted_at is null order by moved_at desc limit 1
$$;

-- ============================================================================ vaults: channels
-- {all?} -> {vaults: [vault + balance, today {sales, refunds, expenses, moves}, last_count], unlinked, rules, main_id}
create or replace function bp_vaults_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare bal jsonb; today text := bp_today(); c jsonb := bp_vault_cfg(); out jsonb;
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('vaults', 'view') or bp_can('close', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  bal := bp_vault_balances(null);
  select coalesce(jsonb_agg(bp_vault_json(v, bal) || jsonb_build_object(
           'today', coalesce((select jsonb_build_object('sales', f.sales, 'refunds', f.refunds, 'expenses', f.expenses, 'moves', f.moves)
                              from bp_vault_flows(today, bp_day_after(today)) f where f.vault_id = v.id),
                             '{"sales":0,"refunds":0,"expenses":0,"moves":0}'::jsonb),
           'last_count', bp_last_count(v.id)) order by v.is_default desc, v.sort, v.created_at), '[]')
    into out from vaults v
   where v.deleted_at is null and (coalesce((a->>'all')::boolean, false) or v.active) and bp_vault_visible(v);
  return jsonb_build_object('vaults', out,
    'unlinked', case when bp_role() = 'owner' or bp_can('vaults', 'view') then coalesce((bal->>'')::bigint, 0) else 0 end,
    'rules', jsonb_build_object('rules', c->'rules', 'card_vault_id', c->'card_vault_id', 'transfer_vault_id', c->'transfer_vault_id', 'start_at', c->>'start_at'),
    'main_id', c->>'main');
end $$;

-- {id?, name, kind, ref_no, counted, staff_visible, color, active, opening, client_id?}
create or replace function bp_vaults_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare nm text := nullif(trim(coalesce(a->>'name', '')), ''); k text := coalesce(nullif(a->>'kind', ''), 'cash'); old vaults; vid uuid;
  act boolean; op bigint;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('vaults', case when coalesce(a->>'id', '') = '' then 'add' else 'edit' end);
  if nm is null or length(nm) > 60 then perform bp_raise('NAME_REQUIRED'); end if;
  if k not in ('cash','bank','wallet') then perform bp_raise('INVALID_INPUT'); end if;
  if exists (select 1 from vaults where deleted_at is null and name = nm and id::text <> coalesce(a->>'id', '')) then perform bp_raise('DUPLICATE'); end if;
  if coalesce(a->>'id', '') <> '' then
    old := bp_vault_get(a->>'id');
    act := case when a ? 'active' and jsonb_typeof(a->'active') <> 'null' then (a->>'active')::boolean else old.active end;
    if not act and old.is_default then perform bp_raise('VAULT_DEFAULT'); end if;
    if not act and old.active and coalesce((bp_vault_balances(null)->>(old.id::text))::bigint, 0) <> 0 then perform bp_raise('VAULT_NOT_EMPTY'); end if;
    update vaults set name = nm, kind = k, ref_no = nullif(trim(coalesce(a->>'ref_no', '')), ''),
        counted = case when a ? 'counted' and jsonb_typeof(a->'counted') <> 'null' then (a->>'counted')::boolean else counted end,
        staff_visible = case when a ? 'staff_visible' and jsonb_typeof(a->'staff_visible') <> 'null' then (a->>'staff_visible')::boolean else staff_visible end,
        color = coalesce(nullif(a->>'color', ''), color), active = act, updated_by = auth.uid(), updated_at = now()
      where id = old.id;
    perform bp_log('vault.update', 'vault', 'vault', old.id::text, nm, jsonb_build_object('kind', k, 'active', act));
    return bp_vault_json((select v from vaults v where v.id = old.id), bp_vault_balances(null));
  end if;
  vid := coalesce(bp_uuid_or_null(a->>'client_id'), gen_random_uuid());
  insert into vaults(id, name, kind, ref_no, counted, staff_visible, is_default, sort, active, color, created_by, updated_by)
  values (vid, nm, k, nullif(trim(coalesce(a->>'ref_no', '')), ''),
          case when a ? 'counted' and jsonb_typeof(a->'counted') <> 'null' then (a->>'counted')::boolean else k = 'cash' end,
          coalesce((a->>'staff_visible')::boolean, true), false, (select coalesce(max(sort), 0) + 1 from vaults), true,
          nullif(a->>'color', ''), auth.uid(), auth.uid());
  op := coalesce(round(nullif(a->>'opening', '')::numeric), 0)::bigint;
  if op <> 0 then perform bp_vault_move(null, vid, op, 'opening', null, null, null, null); end if;
  perform bp_log('vault.create', 'vault', 'vault', vid::text, nm, jsonb_build_object('kind', k, 'opening', op));
  return bp_vault_json((select v from vaults v where v.id = vid), bp_vault_balances(null));
end $$;

-- {from, to, amount, reason}: two moves sharing ref_id, labelled TR-0001...
create or replace function bp_vaults_transfer(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare amt bigint := coalesce(round(nullif(a->>'amount', '')::numeric), 0)::bigint; f vaults; t vaults; ref uuid := gen_random_uuid();
  lbl text; rsn text := nullif(trim(coalesce(a->>'reason', '')), '');
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('vaults', 'add') or bp_lim_bool('vault_transfer')) then perform bp_raise('FORBIDDEN'); end if;
  if amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  if coalesce(a->>'from', '') = '' or coalesce(a->>'to', '') = '' or a->>'from' = a->>'to' then perform bp_raise('INVALID_INPUT'); end if;
  f := bp_vault_get(a->>'from'); t := bp_vault_get(a->>'to');
  if not f.active or not t.active then perform bp_raise('VAULT_INACTIVE'); end if;
  perform pg_advisory_xact_lock(hashtext('bp_vault_transfer'));
  lbl := 'TR-' || lpad(((select count(distinct ref_id) from vault_moves where kind = 'transfer' and ref_label like 'TR-%') + 1)::text, 4, '0');
  perform bp_vault_move(null, f.id, -amt, 'transfer', ref, lbl, coalesce(rsn, '→ ' || t.name), null);
  perform bp_vault_move(null, t.id, amt, 'transfer', ref, lbl, coalesce(rsn, '← ' || f.name), null);
  perform bp_log('vault.transfer', 'vault', 'vault', f.id::text, lbl, jsonb_build_object('from', f.name, 'to', t.name, 'amount', amt, 'reason', rsn));
  return jsonb_build_object('ref_id', ref, 'label', lbl);
end $$;

-- "مطابقة الرصيد": {vault_id, real, reason}: the difference becomes a count_diff move (owner, or the vault_match limit)
create or replace function bp_vaults_match(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v vaults; real_ bigint := coalesce(round(nullif(a->>'real', '')::numeric), 0)::bigint; before bigint; diff bigint; mid uuid;
  rsn text := nullif(trim(coalesce(a->>'reason', '')), '');
begin
  perform bp_require(array['owner','staff']);
  if not (bp_role() = 'owner' or bp_lim_bool('vault_match')) then perform bp_raise('FORBIDDEN'); end if;
  v := bp_vault_get(a->>'vault_id');
  before := coalesce((bp_vault_balances(null)->>(v.id::text))::bigint, 0);
  diff := real_ - before;
  if diff = 0 then return jsonb_build_object('vault_id', v.id, 'before', before, 'real', real_, 'diff', 0, 'move_id', null); end if;
  if rsn is null then perform bp_raise('REASON_REQUIRED'); end if;
  mid := bp_vault_move(null, v.id, diff, 'count_diff', null, 'مطابقة', rsn, null);
  perform bp_log('vault.match', 'vault', 'vault', v.id::text, v.name, jsonb_build_object('before', before, 'real', real_, 'diff', diff, 'reason', rsn));
  return jsonb_build_object('vault_id', v.id, 'before', before, 'real', real_, 'diff', diff, 'move_id', mid);
end $$;

-- the money of one sale per vault: its rows, plus what no row took in the default vault of the method, plus its
-- sale_move pairs (method 'move') (electron/vaults.js saleParts)
create or replace function bp_sale_parts(s sales, c jsonb) returns table(vault_id uuid, method text, amount bigint)
language plpgsql stable security definer set search_path = public as $$
declare m text; rest bigint; r record;
begin
  foreach m in array array['cash','card','transfer'] loop
    rest := bp_vault_method_amount(s.total, s.credit_applied, s.payment_method, s.card_part, m);
    for r in select sv.vault_id, sv.amount from sale_vaults sv where sv.sale_id = s.id and sv.method = m and sv.deleted_at is null order by sv.created_at, sv.id loop
      vault_id := r.vault_id; method := m; amount := r.amount; return next;
      rest := rest - r.amount;
    end loop;
    if rest <> 0 then vault_id := bp_vault_default(c, m); method := m; amount := rest; return next; end if;
  end loop;
  for r in select vm.vault_id, vm.amount from vault_moves vm where vm.ref_id = s.id and vm.kind = 'sale_move' and vm.deleted_at is null loop
    vault_id := r.vault_id; method := 'move'; amount := r.amount; return next;
  end loop;
end $$;

-- {sale_id, to, reason, from?}: the sale's money in \`from\` (default: the vault holding most of it) goes to \`to\`
create or replace function bp_vaults_move_sale(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s sales; t vaults; fv vaults; fid uuid := bp_uuid_or_null(a->>'from'); amt bigint; lbl text; rsn text := nullif(trim(coalesce(a->>'reason', '')), '');
  c jsonb := bp_vault_cfg();
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('vaults', 'edit') or bp_lim_bool('vault_move_sale')) then perform bp_raise('FORBIDDEN'); end if;
  if rsn is null then perform bp_raise('REASON_REQUIRED'); end if;
  select * into s from sales where id = bp_uuid_or_null(a->>'sale_id') and deleted_at is null;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if s.status <> 'paid' then perform bp_raise('SALE_VOID'); end if;
  if bp_closed_day(left(s.sold_at, 10)) then perform bp_raise('DAY_CLOSED'); end if;
  t := bp_vault_get(a->>'to');
  if not t.active then perform bp_raise('VAULT_INACTIVE'); end if;
  if fid is null then
    select p.vault_id into fid from (select x.vault_id, sum(x.amount) amt from bp_sale_parts(s, c) x where x.vault_id is not null group by x.vault_id) p
     where p.vault_id <> t.id and p.amt > 0 order by p.amt desc limit 1;
  end if;
  select coalesce(sum(x.amount), 0) into amt from bp_sale_parts(s, c) x where x.vault_id = fid;
  if fid is null or fid = t.id or amt <= 0 then perform bp_raise('NOTHING_TO_MOVE'); end if;
  fv := bp_vault_get(fid::text);
  lbl := coalesce(s.device_code, 'A') || '-' || s.invoice_no;
  perform bp_vault_move(null, fv.id, -amt, 'sale_move', s.id, lbl, rsn, s.sold_at);
  perform bp_vault_move(null, t.id, amt, 'sale_move', s.id, lbl, rsn, s.sold_at);
  perform bp_log('sale.vault_change', 'vault', 'sale', s.id::text, lbl, jsonb_build_object('from', fv.name, 'to', t.name, 'amount', amt, 'reason', rsn));
  return jsonb_build_object('sale_id', s.id, 'from', fv.id, 'to', t.id, 'amount', amt);
end $$;

-- {rules, card_vault_id, transfer_vault_id} (vaults.edit); start_at is kept
create or replace function bp_vaults_save_rules(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := bp_vault_cfg(); r jsonb; out jsonb := '[]'; one jsonb; v jsonb;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('vaults', 'edit');
  for r in select x from jsonb_array_elements(case when jsonb_typeof(a->'rules') = 'array' then a->'rules' else '[]' end) with ordinality y(x, o) where o <= 30 loop
    if jsonb_typeof(r) <> 'object' or not (c->'active' ? coalesce(r->>'vault_id', '')) then perform bp_raise('VAULT_INACTIVE'); end if;
    if coalesce(r->>'method', '') <> '' and r->>'method' not in ('cash','card','transfer') then perform bp_raise('INVALID_INPUT'); end if;
    one := jsonb_build_object('id', coalesce(nullif(r->>'id', ''), gen_random_uuid()::text), 'vault_id', r->>'vault_id');
    if coalesce((r->>'vouchers')::boolean, false) then one := one || '{"vouchers":true}'; end if;
    if coalesce(r->>'method', '') <> '' then one := one || jsonb_build_object('method', r->>'method'); end if;
    if coalesce(r->>'device_id', '') <> '' then one := one || jsonb_build_object('device_id', r->>'device_id'); end if;
    if coalesce(r->>'user_id', '') <> '' then one := one || jsonb_build_object('user_id', r->>'user_id'); end if;
    out := out || one;
  end loop;
  foreach r in array array[a->'card_vault_id', a->'transfer_vault_id'] loop
    if r is not null and jsonb_typeof(r) = 'string' and r #>> '{}' <> '' and not (c->'active' ? (r #>> '{}')) then perform bp_raise('VAULT_INACTIVE'); end if;
  end loop;
  v := jsonb_build_object('rules', out, 'card_vault_id', nullif(a->>'card_vault_id', ''), 'transfer_vault_id', nullif(a->>'transfer_vault_id', ''),
                          'start_at', coalesce(nullif(c->>'start_at', ''), bp_now_local()));
  insert into settings(key, value, updated_at) values ('vault_rules', v::text, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform bp_log('vault.rules', 'vault', 'setting', 'vault_rules', null, jsonb_build_object('rules', jsonb_array_length(out)));
  return v;
end $$;

-- {lines: [{vouchers}], method, device_id, user_id} -> lines with the vault the rules pick
create or replace function bp_vaults_try_rules(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := bp_vault_cfg();
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('vaults', 'view');
  return coalesce((select jsonb_agg(l || jsonb_build_object('vault_id', bp_vault_pick(c, coalesce(nullif(a->>'method', ''), 'cash'),
                     coalesce((l->>'vouchers')::boolean, false), nullif(a->>'device_id', ''), nullif(a->>'user_id', ''))) order by o)
                   from jsonb_array_elements(coalesce(a->'lines', '[]')) with ordinality x(l, o)), '[]');
end $$;

-- {vault_id, from, to (dates), group} -> {vault, from, to, opening, closing, rows, totals} (electron/vaults.js ledger)
create or replace function bp_vaults_ledger(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v vaults; f text := coalesce(nullif(a->>'from', ''), bp_today()); t text; c jsonb := bp_vault_cfg(); opening bigint;
  r record; rows_ jsonb := '[]'; last jsonb; n int; bal bigint; tot jsonb; grp boolean := coalesce((a->>'group')::boolean, true);
  i int; e jsonb; ins bigint := 0; outs bigint := 0; ts bigint := 0; tr bigint := 0; te bigint := 0; tt bigint := 0; td bigint := 0; by_ text;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('vaults', 'view');
  v := bp_vault_get(a->>'vault_id');
  if not bp_vault_visible(v) then perform bp_raise('FORBIDDEN'); end if;
  t := bp_day_after(coalesce(nullif(a->>'to', ''), f));
  opening := coalesce((bp_vault_balances(f)->>(v.id::text))::bigint, 0);
  for r in
    select * from (
      select s.sold_at at, 1 g, s.sold_at o2, 'sale'::text kind, s.payment_method method, coalesce(s.device_code, 'A') || '-' || s.invoice_no label,
             s.id::text ref, (select display_name from staff_access where id = s.created_by) by_, amt.a amount, null::text note, null::text mid
        from sales s cross join lateral (select coalesce(sum(p.amount), 0)::bigint a from bp_sale_parts(s, c) p where p.vault_id = v.id and p.method <> 'move') amt
       where s.status = 'paid' and s.deleted_at is null and s.sold_at >= f and s.sold_at < t and amt.a <> 0
      union all
      select ad.issued_at, 2, ad.issued_at, case when ad.doc_type = 'CN' then 'refund' else 'debit' end, ad.method,
             ad.doc_type || '-' || ad.device_code || '-' || lpad(ad.doc_no::text, 4, '0'), ad.sale_id::text, ad.created_by_name,
             case when ad.doc_type = 'CN' then -ad.paid else ad.paid end, ad.sale_label, null
        from adjustments ad join sales s on s.id = ad.sale_id
       where ad.deleted_at is null and ad.purpose in ('return','edit') and ad.method in ('cash','card','transfer') and s.status = 'paid'
         and ad.issued_at >= f and ad.issued_at < t and coalesce(ad.paid, 0) <> 0
         and coalesce((select sv.vault_id from sale_vaults sv where sv.sale_id = ad.sale_id and sv.method = ad.method and sv.deleted_at is null
                        order by sv.amount desc limit 1), bp_vault_default(c, ad.method)) = v.id
      union all
      select ex.spent_at, 3, ex.spent_at, 'expense', ex.payment_method, coalesce(ec.name_ar, ''), ex.id::text,
             (select display_name from staff_access where id = ex.created_by), -ex.amount, ex.description, null
        from expenses ex left join expense_categories ec on ec.id = ex.category_id
       where ex.deleted_at is null and ex.spent_at >= f and ex.spent_at < t and bp_vault_default(c, ex.payment_method) = v.id
      union all
      select vm.moved_at, 4, vm.created_at::text, vm.kind, null, coalesce(vm.ref_label, ''), vm.ref_id::text, vm.created_by_name, vm.amount, vm.reason, vm.id::text
        from vault_moves vm where vm.vault_id = v.id and vm.deleted_at is null and vm.moved_at >= f and vm.moved_at < t
    ) z order by z.at, z.g, z.o2
  loop
    n := jsonb_array_length(rows_);
    last := case when n > 0 then rows_->(n - 1) end;
    if grp and r.kind = 'sale' and last is not null and last->>'kind' = 'sale' and last->>'method' = r.method then
      by_ := last->>'by';
      if by_ is distinct from r.by_ then
        by_ := case when by_ is not null and r.by_ is not null
                    then (select string_agg(x, '، ' order by o) from (select x, min(o) o from unnest(string_to_array(by_ || '، ' || r.by_, '، ')) with ordinality u(x, o) group by x) q)
                    else coalesce(by_, r.by_) end;
      end if;
      rows_ := jsonb_set(rows_, array[(n - 1)::text], last || jsonb_build_object('amount', (last->>'amount')::bigint + r.amount,
                 'count', (last->>'count')::int + 1, 'to', r.at, 'last_label', r.label, 'by', by_));
    else
      e := jsonb_build_object('at', r.at, 'kind', r.kind, 'label', r.label, 'ref', r.ref, 'by', r.by_, 'amount', r.amount);
      if r.g <> 4 then e := e || jsonb_build_object('method', r.method); end if;
      if r.g <> 1 then e := e || jsonb_build_object('note', r.note); end if;
      if r.g = 4 then e := e || jsonb_build_object('id', r.mid); end if;
      if r.g = 1 and grp then e := e || jsonb_build_object('count', 1, 'from', r.at, 'to', r.at, 'first_label', r.label, 'last_label', r.label); end if;
      rows_ := rows_ || e;
    end if;
  end loop;
  bal := opening;
  for i in 0 .. jsonb_array_length(rows_) - 1 loop
    e := rows_->i;
    bal := bal + (e->>'amount')::bigint;
    rows_ := jsonb_set(rows_, array[i::text], e || jsonb_build_object('balance', bal));
    if (e->>'amount')::bigint > 0 then ins := ins + (e->>'amount')::bigint; else outs := outs - (e->>'amount')::bigint; end if;
    case e->>'kind'
      when 'sale' then ts := ts + (e->>'amount')::bigint;
      when 'refund' then tr := tr + (e->>'amount')::bigint;
      when 'debit' then tr := tr + (e->>'amount')::bigint;
      when 'expense' then te := te + (e->>'amount')::bigint;
      when 'transfer' then tt := tt + (e->>'amount')::bigint;
      when 'sale_move' then tt := tt + (e->>'amount')::bigint;
      when 'count_diff' then td := td + (e->>'amount')::bigint;
      else null;
    end case;
  end loop;
  tot := jsonb_build_object('in', ins, 'out', outs, 'sales', ts, 'refunds', tr, 'expenses', te, 'transfers', tt, 'diffs', td);
  return jsonb_build_object('vault', bp_vault_json(v, jsonb_build_object(v.id::text, bal)), 'from', f, 'to', to_char(t::date - 1, 'YYYY-MM-DD'),
                            'opening', opening, 'closing', bal, 'rows', rows_, 'totals', tot);
end $$;

-- ============================================================================ the end-of-day report and the close
create or replace function bp_close_get(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(d) - 'sync_xid' from day_closes d
   where d.close_date = coalesce(nullif(case when jsonb_typeof(a) = 'string' then a #>> '{}' else a->>'date' end, ''), bp_today()) and d.deleted_at is null
$$;

-- {date, device_code?, user_id?, full?} -> methods, vouchers, expenses, vaults, close (electron/vaults.js closeReport)
create or replace function bp_close_report(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare d text := coalesce(nullif(a->>'date', ''), bp_today()); t text; dc text := coalesce(a->>'device_code', ''); u text := coalesce(a->>'user_id', '');
  methods jsonb := '{}'; m text; r record; am bigint; inv record; credit bigint; vrows jsonb; ops jsonb; vmeth jsonb; vcards bigint; vtotal bigint;
  vinv bigint; vret bigint; exps jsonb; cash_exp bigint; cl jsonb; bal jsonb; vlist jsonb; trs jsonb; c jsonb := bp_vault_cfg(); net bigint := 0;
  gross bigint := 0; refs bigint := 0; vc uuid := bp_uuid5('default-category:Recharge cards');
begin
  perform bp_require(array['owner','staff']);
  if not (bp_can('close', 'view') or bp_can('reports', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  if d !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  t := bp_day_after(d);
  if not coalesce((a->>'full')::boolean, false) and bp_role() <> 'owner' and bp_lim_bool('own_sales_only') then u := auth.uid()::text; end if;
  foreach m in array array['cash','card','transfer'] loop
    methods := methods || jsonb_build_object(m, jsonb_build_object('count', 0, 'gross', 0, 'refunds', 0, 'refund_count', 0, 'net', 0, 'split', 0));
  end loop;
  for r in select s.payment_method, s.total, s.credit_applied, s.card_part from sales s
            where s.status = 'paid' and s.deleted_at is null and s.sold_at >= d and s.sold_at < t
              and (dc = '' or s.device_code = dc) and (u = '' or s.created_by::text = u) loop
    foreach m in array array['cash','card','transfer'] loop
      am := bp_vault_method_amount(r.total, r.credit_applied, r.payment_method, r.card_part, m);
      if am = 0 then continue; end if;
      methods := jsonb_set(methods, array[m], methods->m || jsonb_build_object('count', (methods->m->>'count')::bigint + 1,
                 'gross', (methods->m->>'gross')::bigint + am,
                 'split', (methods->m->>'split')::bigint + case when r.payment_method = 'cash' and coalesce(r.card_part, 0) > 0 then 1 else 0 end));
    end loop;
  end loop;
  for r in select ad.method, ad.doc_type, ad.paid from adjustments ad join sales s on s.id = ad.sale_id
            where ad.deleted_at is null and ad.purpose in ('return','edit') and ad.method in ('cash','card','transfer') and s.status = 'paid'
              and ad.issued_at >= d and ad.issued_at < t and (dc = '' or s.device_code = dc) and (u = '' or s.created_by::text = u) loop
    methods := jsonb_set(methods, array[r.method], methods->r.method || jsonb_build_object(
      'refunds', (methods->r.method->>'refunds')::bigint + case when r.doc_type = 'CN' then -1 else 1 end * coalesce(r.paid, 0),
      'refund_count', (methods->r.method->>'refund_count')::bigint + case when r.doc_type = 'CN' then 1 else 0 end));
  end loop;
  foreach m in array array['cash','card','transfer'] loop
    methods := jsonb_set(methods, array[m, 'net'], to_jsonb((methods->m->>'gross')::bigint + (methods->m->>'refunds')::bigint));
    net := net + (methods->m->>'net')::bigint; gross := gross + (methods->m->>'gross')::bigint; refs := refs + (methods->m->>'refunds')::bigint;
  end loop;
  select count(*) n, coalesce(sum(s.total), 0) tt, coalesce(sum(case when s.payment_method = 'cash' and s.card_part > 0 then 1 else 0 end), 0) split,
         max(s.sold_at) last, coalesce(sum(s.credit_applied), 0) credit
    into inv from sales s where s.status = 'paid' and s.deleted_at is null and s.sold_at >= d and s.sold_at < t
     and (dc = '' or s.device_code = dc) and (u = '' or s.created_by::text = u);
  -- vouchers
  select coalesce(jsonb_agg(jsonb_build_object('op', op, 'm', pm, 'cards', cards, 'total', tot)), '[]') into vrows from (
    select coalesce(nullif(pr.operator, ''), 'other') op, s.payment_method pm, sum(i.qty)::bigint cards, sum(i.line_total)::bigint tot
      from sale_items i join sales s on s.id = i.sale_id join products pr on pr.id = i.product_id
     where i.deleted_at is null and pr.category_id = vc and s.status = 'paid' and s.deleted_at is null and s.sold_at >= d and s.sold_at < t
       and (dc = '' or s.device_code = dc) and (u = '' or s.created_by::text = u)
     group by 1, 2) q;
  select coalesce(jsonb_agg(jsonb_build_object('operator', op, 'cards', cards, 'total', tot) order by tot desc, op), '[]') into ops
    from (select x->>'op' op, sum((x->>'cards')::bigint) cards, sum((x->>'total')::bigint) tot from jsonb_array_elements(vrows) x group by 1) q;
  select coalesce(jsonb_object_agg(pm, jsonb_build_object('cards', cards, 'total', tot)), '{}') into vmeth
    from (select x->>'m' pm, sum((x->>'cards')::bigint) cards, sum((x->>'total')::bigint) tot from jsonb_array_elements(vrows) x group by 1) q;
  select coalesce(sum((x->>'cards')::bigint), 0), coalesce(sum((x->>'total')::bigint), 0) into vcards, vtotal from jsonb_array_elements(vrows) x;
  select count(distinct s.id) into vinv from sale_items i join sales s on s.id = i.sale_id join products pr on pr.id = i.product_id
   where i.deleted_at is null and pr.category_id = vc and s.status = 'paid' and s.deleted_at is null and s.sold_at >= d and s.sold_at < t
     and (dc = '' or s.device_code = dc) and (u = '' or s.created_by::text = u);
  select coalesce(sum(ai.qty), 0) into vret from adjustment_items ai join adjustments ad on ad.id = ai.adjustment_id join sales s on s.id = ad.sale_id
    join products pr on pr.id = ai.product_id
   where ad.deleted_at is null and ad.doc_type = 'CN' and ad.purpose = 'return' and pr.category_id = vc and ad.issued_at >= d and ad.issued_at < t
     and (dc = '' or s.device_code = dc) and (u = '' or s.created_by::text = u);
  -- expenses of the day with their vault
  select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'amount', e.amount, 'payment_method', e.payment_method, 'description', e.description,
           'spent_at', e.spent_at, 'cat', ec.name_ar, 'who', (select display_name from staff_access where id = e.created_by),
           'vault_id', bp_vault_default(c, e.payment_method), 'vault_name', (select name from vaults where id = bp_vault_default(c, e.payment_method)))
           order by e.spent_at), '[]'),
         coalesce(sum(e.amount) filter (where e.payment_method = 'cash'), 0)
    into exps, cash_exp
    from expenses e left join expense_categories ec on ec.id = e.category_id where e.deleted_at is null and e.spent_at >= d and e.spent_at < t;
  cl := bp_close_get(jsonb_build_object('date', d));
  bal := bp_vault_balances(t);
  select coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'kind', v.kind, 'counted', v.counted,
           -- an approved close keeps the amounts it was counted against (its own count_diff and deposit moves come after)
           'expected', case when cl->>'status' = 'approved' and cl->'counts'->(v.id::text) ? 'expected'
                            then (cl->'counts'->(v.id::text)->>'expected')::bigint else coalesce((bal->>(v.id::text))::bigint, 0) end,
           'count', case when cl->'counts'->(v.id::text)->'counted' is not null and jsonb_typeof(cl->'counts'->(v.id::text)->'counted') <> 'null'
                         then (cl->'counts'->(v.id::text)->>'counted')::bigint end,
           'diff', case when cl->'counts'->(v.id::text)->'counted' is not null and jsonb_typeof(cl->'counts'->(v.id::text)->'counted') <> 'null'
                        then (cl->'counts'->(v.id::text)->>'counted')::bigint
                             - coalesce((cl->'counts'->(v.id::text)->>'expected')::bigint, (bal->>(v.id::text))::bigint, 0) end)
           order by v.is_default desc, v.sort), '[]')
    into vlist from vaults v where v.deleted_at is null and v.active and bp_vault_visible(v);
  select coalesce(jsonb_agg(jsonb_build_object('label', q.ref_label, 'at', q.at, 'by', q.by_, 'amount', q.amount,
           'from', coalesce((select name from vaults where id = q.f), ''), 'to', coalesce((select name from vaults where id = q.t), '')) order by q.at), '[]')
    into trs from (select vm.ref_id, max(vm.ref_label) ref_label, max(vm.created_by_name) by_, max(vm.moved_at) at,
                          sum(case when vm.amount > 0 then vm.amount else 0 end)::bigint amount,
                          (array_agg(vm.vault_id) filter (where vm.amount < 0))[1] f, (array_agg(vm.vault_id) filter (where vm.amount > 0))[1] t
                     from vault_moves vm where vm.kind = 'transfer' and vm.deleted_at is null and vm.moved_at >= d and vm.moved_at < t group by vm.ref_id) q;
  return jsonb_build_object(
    'date', d, 'open', not bp_closed_day(d), 'last_sale_at', inv.last,
    'total', jsonb_build_object('invoices', inv.n, 'net', net, 'gross', gross, 'refunds', refs, 'credit', inv.credit, 'split', inv.split),
    'methods', methods,
    'vouchers', jsonb_build_object('cards', vcards, 'invoices', vinv, 'total', vtotal, 'returned', vret, 'operators', ops, 'by_method', vmeth),
    'expenses', exps, 'cash_expenses', cash_exp,
    'cash', jsonb_build_object('net', methods->'cash'->'net', 'expenses', cash_exp, 'after', (methods->'cash'->>'net')::bigint - cash_exp),
    'vaults', vlist, 'unlinked', coalesce((bal->>'')::bigint, 0), 'transfers', trs,
    'close', cl);
end $$;

-- {limit} -> [{id, close_date, status, approved_by_name, approved_at, diff}]
create or replace function bp_close_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('close', 'view');
  return coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'close_date', d.close_date, 'status', d.status, 'approved_by_name', d.approved_by_name,
                     'approved_at', d.approved_at, 'diff', (select coalesce(sum((x->>'diff')::bigint), 0) from jsonb_each(d.counts) e(k, x)
                                                            where jsonb_typeof(x->'diff') = 'number')) order by d.close_date desc)
                   from (select * from day_closes where deleted_at is null order by close_date desc
                          limit least(366, coalesce(nullif(a->>'limit', '')::int, 60))) d), '[]');
end $$;

-- {date, counts: {vault_id: {counted?, notes?, reason?}}, keep?, deposit?: {vault_id, amount, from?}, note?}; approve:
-- reasons for every difference, one count_diff move per vault with a difference and the deposit as a transfer pair
create or replace function bp_close_write(a jsonb, approve boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d text := coalesce(nullif(a->>'date', ''), bp_today()); old day_closes; bal jsonb; merged jsonb; cnts jsonb := '{}'; k text; cin jsonb;
  prev jsonb; one jsonb; nt jsonb; dn text; q bigint; from_notes bigint; has_notes boolean; counted bigint; expd bigint; dep jsonb; dv vaults;
  fid uuid; keep_ bigint; rep jsonb; cid uuid := bp_uuid5('close:' || d); at text; lbl text; diffs bigint := 0; nm text := bp_actor_name();
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('close', 'add');
  if d !~ '^\\d{4}-\\d{2}-\\d{2}$' or d > bp_today() then perform bp_raise('INVALID_INPUT'); end if;
  perform pg_advisory_xact_lock(hashtext('bp_close:' || d));
  select * into old from day_closes where close_date = d and deleted_at is null;
  if old.status = 'approved' then perform bp_raise('DAY_CLOSED'); end if;
  bal := bp_vault_balances(bp_day_after(d));
  merged := coalesce(old.counts, '{}');
  for k, cin in select * from jsonb_each(case when jsonb_typeof(a->'counts') = 'object' then a->'counts' else '{}' end) loop
    prev := coalesce(merged->k, '{}');
    if jsonb_typeof(cin) = 'object' and (cin ? 'notes' and jsonb_typeof(cin->'notes') <> 'null' or cin ? 'counted') then
      one := jsonb_build_object('reason', prev->'reason') || cin;
      if cin ? 'notes' and jsonb_typeof(cin->'notes') <> 'null' and not cin ? 'counted' then one := one - 'counted'; end if;
    else
      one := prev || case when jsonb_typeof(cin) = 'object' then cin else '{}' end;
    end if;
    merged := merged || jsonb_build_object(k, one);
  end loop;
  for k, cin in select * from jsonb_each(merged) loop
    if jsonb_typeof(cin) <> 'object' then continue; end if;
    if not exists (select 1 from vaults where id = bp_uuid_or_null(k) and deleted_at is null) then perform bp_raise('NOT_FOUND'); end if;
    nt := '{}'; from_notes := 0; has_notes := false;
    for dn, q in select x.key, round((x.value #>> '{}')::numeric)::bigint from jsonb_each(case when jsonb_typeof(cin->'notes') = 'object' then cin->'notes' else '{}' end) x loop
      if dn not in ('500','200','100','50','20','10','5','2','1') or q is null or q < 0 or q > 100000 then perform bp_raise('INVALID_INPUT'); end if;
      if q > 0 then nt := nt || jsonb_build_object(dn, q); from_notes := from_notes + dn::bigint * 100 * q; has_notes := true; end if;
    end loop;
    counted := case when cin->'counted' is null or jsonb_typeof(cin->'counted') = 'null' or cin->>'counted' = '' then null
                    else round((cin->>'counted')::numeric)::bigint end;
    if counted is null and has_notes then counted := from_notes; end if;
    if counted is not null and counted < -100000000 then perform bp_raise('INVALID_INPUT'); end if;
    expd := coalesce((bal->>k)::bigint, 0);
    cnts := cnts || jsonb_build_object(k, jsonb_build_object('expected', expd, 'counted', counted, 'notes', nt,
                'diff', case when counted is null then null else counted - expd end, 'reason', nullif(trim(coalesce(cin->>'reason', '')), '')));
  end loop;
  dep := null;
  if jsonb_typeof(a->'deposit') = 'object' and coalesce(round(nullif(a->'deposit'->>'amount', '')::numeric), 0) > 0 then
    dv := bp_vault_get(a->'deposit'->>'vault_id');
    fid := coalesce(bp_uuid_or_null(a->'deposit'->>'from'), (bp_vault_cfg()->>'main')::uuid);
    if dv.id = fid then perform bp_raise('INVALID_INPUT'); end if;
    dep := jsonb_build_object('vault_id', dv.id, 'from', fid, 'amount', round((a->'deposit'->>'amount')::numeric)::bigint);
  end if;
  keep_ := case when a->'keep' is null or jsonb_typeof(a->'keep') = 'null' or a->>'keep' = '' then old.keep else round((a->>'keep')::numeric)::bigint end;
  if approve then
    for k, cin in select * from jsonb_each(cnts) loop
      if coalesce((cin->>'diff')::bigint, 0) <> 0 and cin->>'reason' is null then perform bp_raise('REASON_REQUIRED'); end if;
    end loop;
    -- the deposit leaves the counted drawer: it cannot be more than what is in it
    if dep is not null and (dep->>'amount')::bigint > coalesce((cnts->(dep->>'from')->>'counted')::bigint, (bal->>(dep->>'from'))::bigint, 0) then
      perform bp_raise('INVALID_AMOUNT');
    end if;
    rep := bp_close_report(jsonb_build_object('date', d, 'full', true)) - 'close';
  else
    rep := old.report;
  end if;
  if old.id is not null then
    update day_closes set status = case when approve then 'approved' else 'draft' end, counts = cnts, keep = keep_, deposit = dep, report = rep,
        note = coalesce(nullif(trim(coalesce(a->>'note', '')), ''), note), saved_by = auth.uid(), saved_by_name = nm,
        approved_by = case when approve then auth.uid() end, approved_by_name = case when approve then nm end,
        approved_at = case when approve then bp_now_local() end, updated_at = now()
      where id = old.id;
  else
    insert into day_closes(id, close_date, status, counts, keep, deposit, report, note, saved_by, saved_by_name, approved_by, approved_by_name, approved_at)
    values (cid, d, case when approve then 'approved' else 'draft' end, cnts, keep_, dep, rep, nullif(trim(coalesce(a->>'note', '')), ''),
            auth.uid(), nm, case when approve then auth.uid() end, case when approve then nm end, case when approve then bp_now_local() end);
  end if;
  if approve then
    at := case when d = bp_today() then bp_now_local() else d || ' 23:59:59' end;
    lbl := 'CL-' || right(replace(d, '-', ''), 6);
    for k, cin in select * from jsonb_each(cnts) loop
      if coalesce((cin->>'diff')::bigint, 0) = 0 then continue; end if;
      perform bp_vault_move(bp_uuid5('close:' || d || ':' || k), k::uuid, (cin->>'diff')::bigint, 'count_diff', cid, lbl, cin->>'reason', at);
      diffs := diffs + (cin->>'diff')::bigint;
    end loop;
    if dep is not null then
      perform bp_vault_move(bp_uuid5('close:' || d || ':deposit:out'), (dep->>'from')::uuid, -(dep->>'amount')::bigint, 'transfer', bp_uuid5('close:' || d || ':deposit'), lbl, 'إيداع الإقفال', at);
      perform bp_vault_move(bp_uuid5('close:' || d || ':deposit:in'), (dep->>'vault_id')::uuid, (dep->>'amount')::bigint, 'transfer', bp_uuid5('close:' || d || ':deposit'), lbl, 'إيداع الإقفال', at);
    end if;
    perform bp_log('close.approve', 'vault', 'close', coalesce(old.id, cid)::text, d,
                   jsonb_build_object('date', d, 'diff', diffs, 'vaults', (select count(*) from jsonb_object_keys(cnts)), 'deposit', dep->'amount'),
                   case when diffs <> 0 then 'alert' else 'info' end);
  else
    perform bp_log('close.save', 'vault', 'close', coalesce(old.id, cid)::text, d, jsonb_build_object('date', d, 'vaults', (select count(*) from jsonb_object_keys(cnts))));
  end if;
  return bp_close_get(jsonb_build_object('date', d));
end $$;

create or replace function bp_close_save(a jsonb) returns jsonb language sql security definer set search_path = public as
$$ select bp_close_write(a, false) $$;
create or replace function bp_close_approve(a jsonb) returns jsonb language sql security definer set search_path = public as
$$ select bp_close_write(a, true) $$;

-- ============================================================================ products: the operator of a voucher
create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := nullif(a->>'id','')::uuid; bc text := nullif(trim(coalesce(a->>'barcode','')),'');
  v_price bigint := round((a->>'price')::numeric); stk int := coalesce(round((a->>'stock')::numeric),0)::int;
  op text := nullif(a->>'operator', '');
begin
  perform bp_need('products', case when pid is null then 'add' else 'edit' end);
  if nullif(trim(coalesce(a->>'reason', '')), '') is not null then perform set_config('bp.reason', left(trim(a->>'reason'), 300), true); end if;
  if trim(coalesce(a->>'name','')) = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if v_price is null or v_price < 0 then perform bp_raise('INVALID_PRICE'); end if;
  if op is not null and op not in ('stc','mobily','zain','salam','lebara','virgin','friendi','redbull','other') then perform bp_raise('INVALID_INPUT'); end if;
  if bc is not null and exists (select 1 from products where barcode = bc and deleted_at is null and id is distinct from pid) then
    perform bp_raise('BARCODE_EXISTS'); end if;
  if pid is not null then
    update products set name = trim(a->>'name'), category_id = nullif(a->>'category_id','')::uuid, barcode = bc, price = v_price,
      cost = case when bp_see_cost() then coalesce(round((a->>'cost')::numeric),0) else cost end,
      track_stock = case when (a->>'track_stock')::boolean then 1 else 0 end,
      low_stock = coalesce(round((a->>'low_stock')::numeric),3), active = case when (a->>'active') = 'false' then 0 else 1 end,
      operator = case when a ? 'operator' then op else operator end,
      updated_at = now() where id = pid;
  else
    pid := gen_random_uuid();
    insert into products(id,name,category_id,barcode,price,cost,track_stock,stock,low_stock,active,operator)
    values (pid, trim(a->>'name'), nullif(a->>'category_id','')::uuid, bc, v_price, coalesce(round((a->>'cost')::numeric),0),
      case when (a->>'track_stock')::boolean then 1 else 0 end, 0, coalesce(round((a->>'low_stock')::numeric),3),
      case when (a->>'active') = 'false' then 0 else 1 end, op);
    if stk <> 0 then insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, stk, 'opening'); end if;
  end if;
  perform set_config('bp.reason', '', true);
  return to_jsonb(pid);
end $$;

-- ============================================================================ me: sync_rules 13
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 13,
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

-- ============================================================================ sync: + vaults, vault_moves, sale_vaults, day_closes (appended last), products.operator
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos','devices','vaults','vault_moves','sale_vaults','day_closes'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at']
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
  end $$;

-- bp_sync_push: as in 0011, plus
--  * attendance: a new punch as before (this PC's own, source pc); a punch the cloud already has takes only the
--    1.5 changes (undo, review, edit: local_at, method, needs_review, reviewed_by, reviewed_at, last_activity_at,
--    edit_reason, deleted_at) when newer (updated_at), whichever device made it (the owner reviews web punches on the PC)
--  * devices: last writer wins (name, type, blocked; the PC's own row with its last user)
-- and 1.6 (0013):
--  * products.operator; vaults last writer wins (the default vault stays the default)
--  * vault_moves, sale_vaults: inserted once (append-only). A split row of a web (W) sale is the cloud's own.
--  * day_closes: last writer wins while a draft; an approved close from the PC wins over a draft; an approved close
--    in the cloud never changes (its updated_at is moved on, so the PC takes it back)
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
                                when 'vaults' then array['counted','staff_visible','is_default','active'] else array[]::text[] end loop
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
      if t = 'devices' then
        r := r || jsonb_build_object('kind', case when r->>'kind' in ('pc','web') then r->>'kind' else 'pc' end,
                                     'type_id', coalesce(nullif(r->>'type_id', ''), 'personal'), 'blocked', coalesce((r->>'blocked')::boolean, false));
      end if;
      -- 1.6: ids of people the PC may not know as cloud users
      foreach c in array case t when 'vaults' then array['created_by','updated_by'] when 'vault_moves' then array['created_by']
                                when 'day_closes' then array['saved_by','approved_by'] else array[]::text[] end loop
        r := r || jsonb_build_object(c, bp_uuid_or_null(r->>c));
      end loop;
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

-- ============================================================================ grants
-- new client channels for signed-in users; helpers are not callable by clients. Functions replaced here keep
-- the grants earlier files gave them (create or replace keeps privileges); they are stated again for clarity.
do $$ declare f text; begin
  foreach f in array array['bp_ledger_immutable()','bp_close_immutable()','bp_vault_cfg()','bp_vault_default(jsonb, text)',
      'bp_vault_pick(jsonb, text, boolean, text, text)','bp_vault_share(bigint, bigint[])','bp_vault_method_amount(bigint, bigint, text, bigint, text)',
      'bp_vault_split(jsonb, jsonb)','bp_sale_vaults_auto()','bp_vault_flows(text, text)','bp_vault_balances(text)','bp_vault_visible(vaults)',
      'bp_vault_json(vaults, jsonb)','bp_vault_get(text)','bp_actor_name()','bp_vault_move(uuid, uuid, bigint, text, uuid, text, text, text)',
      'bp_day_after(text)','bp_closed_day(text)','bp_last_count(uuid)','bp_sale_parts(sales, jsonb)','bp_close_write(jsonb, boolean)',
      'bp_setting_check(text, text)','bp_perm_areas()','bp_perm_unused(text, text)','bp_perms_normalize(jsonb)','bp_perm_preset(text)',
      'bp_sync_tables()','bp_sync_cols(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_vaults_list(jsonb)','bp_vaults_save(jsonb)','bp_vaults_transfer(jsonb)','bp_vaults_match(jsonb)',
      'bp_vaults_move_sale(jsonb)','bp_vaults_save_rules(jsonb)','bp_vaults_try_rules(jsonb)','bp_vaults_ledger(jsonb)',
      'bp_close_get(jsonb)','bp_close_report(jsonb)','bp_close_list(jsonb)','bp_close_save(jsonb)','bp_close_approve(jsonb)',
      'bp_products_save(jsonb)','bp_me(jsonb)','bp_sync_push(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
