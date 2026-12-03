const e=`-- 0010: Board Phone POS 1.3 (docs/spec-1.3.md): per-person permissions, PINs and owner approvals,
-- attendance, credit / debit notes (returns, invoice edits, void notes), store credit, card fields,
-- activity log, templates / rules settings, product and expense import, data export, shortcuts.
--
-- Re-runnable: only \`create ... if not exists\`, \`create or replace\`, \`alter table ... add column if not
-- exists\`, \`insert ... on conflict do nothing\` and grants. It never removes a table, a column, a row or a
-- function, so 1.2 apps keep working against it (old channels keep their names and shapes).
--
-- Rules worth knowing before reading the functions:
--   * permissions: staff_access.perms (spec 1.1) is the source of truth; profiles.can_expenses /
--     can_purchase are derived from it by triggers (and an old client changing them patches perms).
--     bp_can(area, action) / bp_need(area, action) replace the old role checks; the owner passes all.
--   * an RPC that must leave a trace in the activity log while refusing (wrong PIN, approval needed)
--     cannot raise (that would roll the log row back): it returns {"bp_error": CODE, ...} instead, which
--     src/cloud/api.js turns into the same thrown Error(CODE). Everything else raises with bp_raise.
--   * credit / debit notes are insert-once documents; the invoice row and its lines never change.
--   * activity_log is immutable (update / delete / truncate raise LOG_IMMUTABLE, even for the owner).

create extension if not exists pgcrypto with schema extensions;

-- ============================================================================ tables (spec 2.2)
create table if not exists staff_access (
  id uuid primary key references profiles(user_id) on delete cascade,
  display_name text not null, username text, email text,
  role text not null check (role in ('owner','staff','device')), active int not null default 1,
  preset text not null default 'custom' check (preset in ('cashier','supervisor','accountant','custom','owner')),
  perms jsonb not null default '{}', pin_hash text, pin_set_at timestamptz, phone text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists user_prefs (
  id uuid primary key, prefs jsonb not null default '{}',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists attendance (
  id uuid primary key, user_id uuid not null, user_name text not null,
  kind text not null check (kind in ('in','out')), local_at text not null, work_date text not null,
  shift_id text, device_code text not null, device_label text, source text not null check (source in ('pc','web')),
  lat double precision, lng double precision, accuracy_m int, distance_m int, created_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists attendance_day on attendance(work_date, user_id);

create table if not exists adjustments (
  id uuid primary key, doc_type text not null check (doc_type in ('CN','DN')),
  device_code text not null, doc_no int not null, sale_id uuid not null references sales(id), sale_label text not null,
  purpose text not null check (purpose in ('return','edit','void')), edit_id uuid,
  reason_code text, reason_text text, customer_name text,
  total bigint not null check (total >= 0), vat bigint not null, vat_rate numeric not null, cost_total bigint not null default 0,
  method text not null check (method in ('cash','card','transfer','store_credit','exchange')), paid bigint not null default 0,
  card_provider text, card_type text, card_last4 text, card_approval text, card_rrn text, card_terminal text, card_entry text,
  approval_id uuid, approved_by uuid, approved_by_name text, issued_at text not null,
  created_by uuid, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id(),
  unique (doc_type, device_code, doc_no));
create index if not exists adjustments_sale on adjustments(sale_id);
create index if not exists adjustments_issued on adjustments(issued_at);

create table if not exists adjustment_items (
  id uuid primary key, adjustment_id uuid not null references adjustments(id),
  ref_item_id uuid, product_id uuid references products(id), name text not null,
  qty int not null check (qty > 0), price bigint not null, cost bigint not null default 0, line_total bigint not null,
  restock text not null check (restock in ('stock','damaged','none')), reason_code text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists adjustment_items_adj on adjustment_items(adjustment_id);
create index if not exists adjustment_items_ref on adjustment_items(ref_item_id);

create table if not exists sale_edits (
  id uuid primary key, sale_id uuid not null references sales(id), version int not null,
  reason_code text not null, reason_text text, before jsonb not null, after jsonb not null,
  cn_id uuid, dn_id uuid, net bigint not null default 0, device_code text not null,
  created_by uuid, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists sale_edits_sale on sale_edits(sale_id);

create table if not exists approvals (
  id uuid primary key, kind text not null check (kind in ('discount','refund','return_window')),
  status text not null check (status in ('pending','approved','rejected','used')),
  requested_by uuid, requested_by_name text, device_code text not null,
  amount bigint not null default 0, limit_value bigint not null default 0, details jsonb not null default '{}',
  decided_by uuid, decided_by_name text, decided_at timestamptz, method text check (method in ('pin','remote')),
  used_ref uuid, expires_at timestamptz not null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());

create table if not exists activity_log (
  id uuid primary key, at timestamptz not null, local_at text not null,
  actor_id uuid, actor_name text not null, actor_role text,
  device_code text not null, device_label text, source text not null check (source in ('pc','web')),
  action text not null, category text not null, entity_type text, entity_id text, entity_label text,
  severity text not null default 'info' check (severity in ('info','alert')), ref_id uuid,
  details jsonb not null default '{}', created_at timestamptz not null default now(),
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists activity_log_at on activity_log(at desc, id);
create index if not exists activity_log_ref on activity_log(ref_id);

alter table sales add column if not exists card_provider text, add column if not exists card_type text,
  add column if not exists card_last4 text, add column if not exists card_approval text,
  add column if not exists card_rrn text, add column if not exists card_terminal text,
  add column if not exists card_entry text, add column if not exists credit_applied bigint not null default 0,
  add column if not exists credit_ref uuid;

do $$ declare t text; begin
  foreach t in array array['staff_access','user_prefs','attendance','adjustments','adjustment_items','sale_edits','approvals','activity_log'] loop
    execute format('create index if not exists %I on %I(sync_xid)', t || '_sync_xid', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
    if t <> 'activity_log' then
      execute format('create or replace trigger %I before update on %I for each row execute function bp_touch_xid()', t || '_xid', t);
    end if;
  end loop;
end $$;

insert into invoice_counters values ('CN-W', 1) on conflict do nothing;
insert into invoice_counters values ('DN-W', 1) on conflict do nothing;

-- ============================================================================ small helpers
-- {"bp_error": CODE, ...}: a refusal that keeps what the call logged (see the header)
create or replace function bp_fail(code text, extra jsonb default '{}') returns jsonb language sql immutable as
$$ select jsonb_build_object('bp_error', code) || coalesce(extra, '{}') $$;

create or replace function bp_adj_label(doc_type text, dev text, no int) returns text language sql immutable as
$$ select doc_type || '-' || dev || '-' || lpad(no::text, 4, '0') $$;

-- the shop VAT rate exactly like bp_sales_create since 0005 (missing -> 15, '' -> 0)
create or replace function bp_vat_rate() returns numeric language plpgsql stable security definer set search_path = public as $$
declare vr text;
begin
  select value into vr from settings where key = 'vat_rate';
  return case when not found then 15
              when coalesce(trim(vr), '') = '' then 0
              when trim(vr) ~ '^[0-9]+(\\.[0-9]+)?$' then trim(vr)::numeric
              else 15 end;
end $$;

-- defaults of the JSON settings of spec 2.6 (as JSON text, like the stored values)
create or replace function bp_settings_defaults() returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'invoice_template', '{"paper":"80","lang":"ar","font":"m","copies":1,"show":{"logo":true,"vat_no":true,"qr":true,"customer":true,"cashier":true,"barcode":false,"discount":true,"thanks":true,"policy":true,"social":true},"header_ar":"","header_en":"","footer_ar":"شكراً لزيارتكم","footer_en":"Thank you for your visit","policy_ar":"","policy_en":"","social":""}',
    'invoice_logo', '',
    'report_templates', '{"daily_sales":{"paper":"A4","format":"xlsx"},"pnl":{"paper":"A4","format":"pdf"},"inventory":{"paper":"A4L","format":"xlsx"},"staff":{"paper":"A4","format":"xlsx"},"purchases":{"paper":"A4","format":"pdf"}}',
    'attendance_settings', '{"shifts":[{"id":"am","name_ar":"الصباحية","name_en":"Morning","start":"09:00","end":"17:00","staff":[]},{"id":"pm","name_ar":"المسائية","name_en":"Evening","start":"15:00","end":"23:00","staff":[]}],"grace_min":10,"break_min":30,"day_cutoff":"03:00","allow_web":true,"save_location":true,"require_location":false,"shop_lat":null,"shop_lng":null}',
    'card_settings', '{"require_approval":true,"accepted":["mada","visa","mastercard","applepay"]}',
    'sales_rules', '{"edit_window_h":24,"return_days":7}')
$$;

-- a JSON setting as an object: stored value over the default (top-level keys)
create or replace function bp_json_setting(k text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v text; d jsonb := (bp_settings_defaults() ->> k)::jsonb; j jsonb;
begin
  select value into v from settings where key = k;
  begin j := v::jsonb; exception when others then j := null; end;
  if j is null or jsonb_typeof(j) <> 'object' then return coalesce(d, '{}'); end if;
  return coalesce(d, '{}') || j;
end $$;

create or replace function bp_sales_rules() returns jsonb language sql stable as $$ select bp_json_setting('sales_rules') $$;

-- numbers from import files / forms: '1,234.50', ' 12 ', Arabic-Indic digits; null when empty, error when not a number
create or replace function bp_parse_num(v text) returns numeric language plpgsql immutable as $$
declare s text := translate(coalesce(v, ''), '٠١٢٣٤٥٦٧٨٩٫', '0123456789.');
begin
  s := regexp_replace(bp_utrim(s), '[\\s,،]', '', 'g');
  if s = '' then return null; end if;
  if s !~ '^-?\\d+(\\.\\d+)?$' then raise exception 'BP_NAN' using errcode = 'P0001'; end if;
  return s::numeric;
end $$;

-- 'جوال · iPhone · Safari' from the caller's User-Agent (spec 5.1)
create or replace function bp_device_label() returns text language plpgsql stable as $$
declare ua text := ''; kind text; os text; br text;
begin
  begin ua := coalesce(nullif(current_setting('request.headers', true), '')::jsonb ->> 'user-agent', '');
  exception when others then ua := ''; end;
  if ua = '' then return 'ويب'; end if;
  kind := case when ua ~* 'ipad|tablet' then 'جهاز لوحي' when ua ~* 'iphone|android.*mobile|mobile' then 'جوال' else 'متصفح' end;
  os := case when ua ~* 'iphone' then 'iPhone' when ua ~* 'ipad' then 'iPad' when ua ~* 'android' then 'Android'
             when ua ~* 'windows' then 'Windows' when ua ~* 'mac os' then 'Mac' when ua ~* 'linux' then 'Linux' else null end;
  br := case when ua ~* 'edg/' then 'Edge' when ua ~* 'samsungbrowser' then 'Samsung' when ua ~* 'fxios|firefox' then 'Firefox'
             when ua ~* 'crios|chrome' then 'Chrome' when ua ~* 'safari' then 'Safari' else null end;
  return concat_ws(' · ', kind, os, br);
end $$;

-- ============================================================================ permissions (spec 1)
create or replace function bp_perm_areas() returns text[] language sql immutable as
$$ select array['pos','sales','purchases','expenses','products','reports','notes','settings'] $$;

-- cells drawn as a dash in the editor: always false
create or replace function bp_perm_unused(area text, action text) returns boolean language sql immutable as $$
  select (area = 'pos' and action = 'delete') or (area = 'reports' and action in ('add','edit','delete'))
      or (area = 'settings' and action in ('add','delete'))
$$;

-- spec 1.1 normalization (same rules as normalizePerms on the desktop)
create or replace function bp_perms_normalize(p jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare ar text; ac text; src jsonb; v jsonb; cell jsonb; areas jsonb := '{}'; lim jsonb; l jsonb := '{}'; any_w boolean; k text; n numeric;
  bools constant text[] := array['see_cost','edit_price','open_drawer','export','own_sales_only'];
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
  -- the matrix wins over limits sent alongside it
  l := l || jsonb_build_object('refunds', (areas->'sales'->>'add')::boolean, 'edit_invoices', (areas->'sales'->>'edit')::boolean,
                               'void', (areas->'sales'->>'delete')::boolean);
  return jsonb_build_object('v', 1, 'areas', areas, 'limits', l);
end $$;

-- {"pos":"vae"} letters (v view, a add, e edit, d delete) -> areas object
create or replace function bp_perm_letters(letters jsonb, limits jsonb) returns jsonb language sql immutable set search_path = public as $$
  select bp_perms_normalize(jsonb_build_object('areas', coalesce((
      select jsonb_object_agg(k, jsonb_build_object('view', strpos(v, 'v') > 0, 'add', strpos(v, 'a') > 0,
                                                     'edit', strpos(v, 'e') > 0, 'delete', strpos(v, 'd') > 0))
      from jsonb_each_text(letters) x(k, v)), '{}'), 'limits', limits))
$$;

-- spec 1.2 presets (same content as shared/perms.json), plus 'owner' (everything) and 'none'
create or replace function bp_perm_preset(name text) returns jsonb language plpgsql immutable set search_path = public as $$
begin
  return case name
    when 'cashier' then bp_perm_letters('{"pos":"vae","sales":"v","products":"v","notes":"va"}',
      '{"max_discount_pct":0,"see_cost":false,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":false,"own_sales_only":true}')
    when 'supervisor' then bp_perm_letters('{"pos":"vae","sales":"vae","purchases":"va","expenses":"va","products":"vae","reports":"v","notes":"vaed"}',
      '{"max_discount_pct":10,"see_cost":false,"edit_price":false,"refund_limit":50000,"open_drawer":true,"export":false,"own_sales_only":false}')
    when 'accountant' then bp_perm_letters('{"sales":"v","purchases":"vae","expenses":"vaed","products":"v","reports":"v","notes":"va","settings":"v"}',
      '{"max_discount_pct":0,"see_cost":true,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":true,"own_sales_only":false}')
    when 'owner' then bp_perm_letters('{"pos":"vaed","sales":"vaed","purchases":"vaed","expenses":"vaed","products":"vaed","reports":"vaed","notes":"vaed","settings":"vaed"}',
      '{"max_discount_pct":100,"see_cost":true,"edit_price":true,"refund_limit":0,"open_drawer":true,"export":true,"own_sales_only":false}')
    when 'none' then bp_perms_normalize('{}')
    else bp_raise_jsonb('INVALID_PERMS') end;
end $$;

create or replace function bp_raise_jsonb(code text) returns jsonb language plpgsql as
$$ begin perform bp_raise(code); return null; end $$;

-- 1.2 staff rights (spec 1.4): cashier + expenses "va" when can_expenses + purchases "va" when can_purchase
create or replace function bp_perms_for_flags(can_exp boolean, can_pur boolean) returns jsonb language sql immutable set search_path = public as $$
  select bp_perms_normalize(jsonb_set(jsonb_set(bp_perm_preset('cashier'),
    '{areas,expenses}', jsonb_build_object('view', coalesce(can_exp, false), 'add', coalesce(can_exp, false), 'edit', false, 'delete', false)),
    '{areas,purchases}', jsonb_build_object('view', coalesce(can_pur, false), 'add', coalesce(can_pur, false), 'edit', false, 'delete', false)))
$$;

create or replace function bp_perms_for_role(role text, can_exp boolean, can_pur boolean) returns jsonb language sql immutable set search_path = public as $$
  select case role when 'owner' then bp_perm_preset('owner') when 'staff' then bp_perms_for_flags(can_exp, can_pur) else bp_perm_preset('none') end
$$;

-- the caller's permissions (owner: everything; device / unknown: nothing)
create or replace function bp_perms() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); p jsonb;
begin
  if r = 'owner' then return bp_perm_preset('owner'); end if;
  if r = 'staff' then
    select perms into p from staff_access where id = auth.uid() and active = 1 and deleted_at is null;
    if p is not null and p ? 'areas' then return p; end if;
  end if;
  return bp_perm_preset('none');
end $$;

create or replace function bp_can(area text, action text) returns boolean language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role();
begin
  if r is null then return false; end if;
  if r = 'owner' then return true; end if;
  if r <> 'staff' then return false; end if;
  return coalesce((select (perms->'areas'->area->>action)::boolean from staff_access
                    where id = auth.uid() and active = 1 and deleted_at is null), false);
end $$;

create or replace function bp_need(area text, action text) returns text language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role();
begin
  if r is null or not bp_can(area, action) then perform bp_raise('FORBIDDEN'); end if;
  return r;
end $$;

create or replace function bp_limit(k text) returns jsonb language sql stable security definer set search_path = public as
$$ select coalesce(bp_perms()->'limits'->k, 'null'::jsonb) $$;
create or replace function bp_lim_bool(k text) returns boolean language sql stable as
$$ select coalesce((bp_limit(k) #>> '{}')::boolean, false) $$;
create or replace function bp_lim_int(k text) returns bigint language sql stable as
$$ select coalesce((bp_limit(k) #>> '{}')::bigint, 0) $$;
create or replace function bp_see_cost() returns boolean language sql stable as
$$ select bp_role() = 'owner' or bp_lim_bool('see_cost') $$;

-- ============================================================================ back-fill (spec 1.4)
insert into staff_access(id, display_name, username, email, role, active, preset, perms)
select p.user_id, p.display_name, p.username, u.email, p.role, case when p.active then 1 else 0 end,
       case when p.role = 'owner' then 'owner' else 'custom' end,
       bp_perms_for_role(p.role, p.can_expenses, p.can_purchase)
  from profiles p left join auth.users u on u.id = p.user_id
on conflict (id) do nothing;

-- ============================================================================ triggers
-- profiles -> staff_access (name, username, role, active; an old client toggling can_* patches perms)
create or replace function bp_profiles_to_access() returns trigger language plpgsql security definer set search_path = public as $$
declare em text; act int := case when new.active then 1 else 0 end; pm jsonb;
begin
  if not exists (select 1 from staff_access where id = new.user_id) then
    select email into em from auth.users where id = new.user_id;
    insert into staff_access(id, display_name, username, email, role, active, preset, perms)
    values (new.user_id, new.display_name, new.username, em, new.role, act,
            case when new.role = 'owner' then 'owner' else 'custom' end,
            bp_perms_for_role(new.role, new.can_expenses, new.can_purchase))
    on conflict (id) do nothing;
    return null;
  end if;
  update staff_access set display_name = new.display_name, username = new.username, role = new.role, active = act, updated_at = now()
   where id = new.user_id
     and (display_name, username, role, active) is distinct from (new.display_name, new.username, new.role, act);
  if tg_op = 'UPDATE' and new.role is distinct from old.role then
    update staff_access set preset = case when new.role = 'owner' then 'owner' else 'custom' end,
           perms = bp_perms_for_role(new.role, new.can_expenses, new.can_purchase), updated_at = now()
     where id = new.user_id;
  elsif tg_op = 'UPDATE' and pg_trigger_depth() = 1 and new.role = 'staff'
        and (new.can_expenses is distinct from old.can_expenses or new.can_purchase is distinct from old.can_purchase) then
    select perms into pm from staff_access where id = new.user_id;
    if pm is null or not pm ? 'areas' then pm := bp_perms_for_flags(old.can_expenses, old.can_purchase); end if;
    if new.can_expenses is distinct from old.can_expenses then
      pm := jsonb_set(jsonb_set(pm, '{areas,expenses,view}', to_jsonb(coalesce(new.can_expenses, false))), '{areas,expenses,add}', to_jsonb(coalesce(new.can_expenses, false)));
    end if;
    if new.can_purchase is distinct from old.can_purchase then
      pm := jsonb_set(jsonb_set(pm, '{areas,purchases,view}', to_jsonb(coalesce(new.can_purchase, false))), '{areas,purchases,add}', to_jsonb(coalesce(new.can_purchase, false)));
    end if;
    update staff_access set perms = bp_perms_normalize(pm), preset = 'custom', updated_at = now() where id = new.user_id;
  end if;
  return null;
end $$;
create or replace trigger profiles_to_access after insert or update on profiles for each row execute function bp_profiles_to_access();

-- staff_access.perms -> profiles.can_expenses / can_purchase (derived; spec 1.3)
create or replace function bp_access_to_profiles() returns trigger language plpgsql security definer set search_path = public as $$
declare ce boolean := coalesce((new.perms #>> '{areas,expenses,add}')::boolean, false);
  cp boolean := coalesce((new.perms #>> '{areas,purchases,add}')::boolean, false);
begin
  if pg_trigger_depth() = 1 and new.role = 'staff' then
    update profiles set can_expenses = ce, can_purchase = cp
     where user_id = new.id and (can_expenses, can_purchase) is distinct from (ce, cp);
  end if;
  return null;
end $$;
create or replace trigger staff_access_to_profiles after insert or update of perms on staff_access for each row execute function bp_access_to_profiles();

-- the activity log can never be changed, whoever asks
create or replace function bp_log_immutable() returns trigger language plpgsql as
-- raises directly (not through bp_raise): it must also stop roles that cannot execute the bp_* helpers (service_role)
$$ begin raise exception 'LOG_IMMUTABLE' using errcode = 'P0001'; end $$;
create or replace trigger activity_log_no_change before update or delete on activity_log for each row execute function bp_log_immutable();
create or replace trigger activity_log_no_truncate before truncate on activity_log for each statement execute function bp_log_immutable();

-- ============================================================================ activity log writer (spec 5)
create or replace function bp_log(p_action text, p_category text, p_entity_type text default null, p_entity_id text default null,
  p_entity_label text default null, p_details jsonb default '{}', p_severity text default 'info', p_ref uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare lid uuid := gen_random_uuid(); pr profiles;
begin
  select * into pr from profiles where user_id = auth.uid();
  insert into activity_log(id, at, local_at, actor_id, actor_name, actor_role, device_code, device_label, source, action, category,
                           entity_type, entity_id, entity_label, severity, ref_id, details)
  values (lid, clock_timestamp(), bp_now_local(), auth.uid(), coalesce(pr.display_name, 'النظام'), pr.role, 'W', bp_device_label(), 'web',
          p_action, p_category, p_entity_type, p_entity_id, p_entity_label, coalesce(p_severity, 'info'), p_ref, coalesce(p_details, '{}'));
  return lid;
end $$;

-- only the keys of \`keys\` that differ: {before:{..}, after:{..}} (null when nothing changed)
create or replace function bp_diff(o jsonb, n jsonb, keys text[]) returns jsonb language sql immutable as $$
  select case when count(*) = 0 then null else jsonb_build_object('before', jsonb_object_agg(k, o->k), 'after', jsonb_object_agg(k, n->k)) end
  from unnest(keys) k where (o->k) is distinct from (n->k)
$$;

-- RPCs that are not rewritten in 1.3 are logged by these AFTER triggers (spec 5.3). Skipped during sync
-- push (bp.sync), inside an RPC that logs itself (bp.nolog), and for writes without a signed-in caller.
create or replace function bp_log_row_change() returns trigger language plpgsql security definer set search_path = public as $$
declare n jsonb := to_jsonb(new); o jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) end; d jsonb;
  reason text := nullif(current_setting('bp.reason', true), ''); act text; cat text; et text; lbl text; det jsonb;
  deleted boolean := tg_op = 'UPDATE' and (o->>'deleted_at') is null and (n->>'deleted_at') is not null;
begin
  if coalesce(current_setting('bp.sync', true), '') = '1' or coalesce(current_setting('bp.nolog', true), '') = '1' or auth.uid() is null then
    return null;
  end if;
  if tg_table_name = 'products' then
    et := 'product'; lbl := n->>'name';
    if tg_op = 'INSERT' then act := 'product.create'; cat := 'stock'; det := jsonb_build_object('after', n - 'sync_xid' - 'created_at' - 'updated_at' - 'deleted_at');
    elsif deleted then act := 'product.delete'; cat := 'stock'; det := '{}';
    else
      d := bp_diff(o, n, array['name','price','cost','barcode','category_id','active','deleted_at']);
      if d is null then return null; end if;
      act := 'product.update'; cat := 'edit'; det := d;
    end if;
  elsif tg_table_name = 'expenses' then
    et := 'expense'; lbl := coalesce(n->>'description', (n->>'amount'));
    if tg_op = 'INSERT' then act := 'expense.create'; cat := 'expense';
      det := jsonb_build_object('after', jsonb_build_object('amount', n->'amount', 'category_id', n->'category_id', 'payment_method', n->'payment_method', 'spent_at', n->'spent_at'));
    elsif deleted then act := 'expense.delete'; cat := 'expense'; det := jsonb_build_object('before', jsonb_build_object('amount', o->'amount', 'description', o->'description'));
    else
      d := bp_diff(o, n, array['amount','category_id','description','payment_method','attachment','spent_at']);
      if d is null then return null; end if;
      act := 'expense.update'; cat := 'edit'; det := d;
    end if;
  elsif tg_table_name in ('categories', 'expense_categories') then
    et := case when tg_table_name = 'categories' then 'category' else 'expense_category' end; lbl := n->>'name_ar';
    d := case when tg_op = 'INSERT' then jsonb_build_object('after', jsonb_build_object('name_ar', n->'name_ar', 'name_en', n->'name_en'))
              else bp_diff(o, n, array['name_ar','name_en','kind','color','deleted_at']) end;
    if d is null then return null; end if;
    act := case when tg_table_name = 'categories' then 'category.save' else 'expense_category.save' end; cat := 'settings'; det := d;
  elsif tg_table_name = 'notes' then
    et := 'note'; lbl := coalesce(n->>'title', left(n->>'body', 40)); cat := 'note';
    if tg_op = 'INSERT' then act := 'note.create'; det := jsonb_build_object('after', jsonb_build_object('title', n->'title', 'visibility', n->'visibility'));
    elsif deleted then act := 'note.delete'; det := '{}';
    else
      d := bp_diff(o, n, array['title','color','pinned','done','remind_at','sale_id','visibility']);
      if (o->>'body') is distinct from (n->>'body') then d := coalesce(d, '{}') || '{"body_changed":true}'; end if;
      if d is null then return null; end if;
      act := 'note.update'; det := d;
    end if;
  elsif tg_table_name = 'settings' then
    if tg_op = 'UPDATE' and (o->>'value') is not distinct from (n->>'value') then return null; end if;
    et := 'settings'; lbl := n->>'key'; act := 'settings.update'; cat := 'settings';
    det := jsonb_build_object('before', jsonb_build_object(n->>'key', case when n->>'key' = 'invoice_logo' and coalesce(o->>'value', '') <> '' then to_jsonb('[logo]'::text) else o->'value' end),
                              'after', jsonb_build_object(n->>'key', case when n->>'key' = 'invoice_logo' and coalesce(n->>'value', '') <> '' then to_jsonb('[logo]'::text) else n->'value' end));
  elsif tg_table_name = 'purchases' then
    et := 'purchase'; lbl := bp_purchase_label(n->>'device_code', (n->>'purchase_no')::int);
    if tg_op = 'INSERT' then act := 'purchase.create'; cat := 'purchase'; det := jsonb_build_object('supplier', n->'supplier');
    elsif (o->>'status') = 'posted' and (n->>'status') = 'void' then act := 'purchase.void'; cat := 'void'; det := jsonb_build_object('total', n->'total');
    elsif (o->'photos') is distinct from (n->'photos') then act := 'purchase.photo'; cat := 'purchase'; det := jsonb_build_object('photos', jsonb_array_length(n->'photos'));
    else return null; end if;
  else
    return null;
  end if;
  if reason is not null then det := coalesce(det, '{}') || jsonb_build_object('reason', reason); end if;
  perform bp_log(act, cat, et, coalesce(n->>'id', n->>'key'), lbl, coalesce(det, '{}'));
  return null;
end $$;

do $$ declare t text; begin
  foreach t in array array['products','expenses','expense_categories','categories','notes','settings','purchases'] loop
    execute format('create or replace trigger %I after insert or update on %I for each row execute function bp_log_row_change()', t || '_log', t);
  end loop;
end $$;

-- ============================================================================ argument helpers
-- channel argument that is either an id string or {id}
create or replace function bp_id_arg(a jsonb) returns uuid language plpgsql immutable as $$
declare v text := case when jsonb_typeof(a) = 'object' then a->>'id' else a #>> '{}' end;
begin
  if v is null or v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then perform bp_raise('INVALID_INPUT'); end if;
  return v::uuid;
end $$;

create or replace function bp_uuid_or_null(v text) returns uuid language sql immutable as $$
  select case when v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v::uuid end
$$;

create or replace function bp_num_or(v text, code text) returns numeric language plpgsql immutable as $$
begin
  return bp_parse_num(v);
exception when sqlstate 'P0001' then
  if sqlerrm = 'BP_NAN' then perform bp_raise(code); end if;
  raise;
end $$;

-- ============================================================================ approvals (spec 4.4)
create or replace function bp_approval_json(ap approvals) returns jsonb language sql immutable as
$$ select to_jsonb(ap) - 'sync_xid' $$;

-- refusal that needs the owner: logs limit.exceeded (kept, see the header) and returns APPROVAL_REQUIRED
create or replace function bp_need_approval(p_kind text, p_amount bigint, p_limit bigint, p_details jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform bp_log('limit.exceeded', 'alert', 'approval', null, p_details->>'label',
                 jsonb_build_object('kind', p_kind, 'amount', p_amount, 'limit_value', p_limit) || coalesce(p_details, '{}'), 'alert');
  return bp_fail('APPROVAL_REQUIRED', jsonb_build_object('kind', p_kind, 'amount', p_amount, 'limit_value', p_limit));
end $$;

-- consume an approval for a new row (sales:create / sales:edit / returns:create)
create or replace function bp_approval_use(p_id uuid, p_kind text, p_needed bigint, p_ref uuid) returns approvals
language plpgsql security definer set search_path = public as $$
declare ap approvals;
begin
  update approvals set status = 'used', used_ref = p_ref, updated_at = now()
   where id = p_id and status = 'approved' and requested_by = auth.uid() and kind = p_kind
     and amount >= p_needed and expires_at > now() and deleted_at is null
  returning * into ap;
  if ap.id is null then perform bp_raise('APPROVAL_INVALID'); end if;
  return ap;
end $$;

create or replace function bp_approval_kind(k text) returns text language plpgsql immutable as $$
begin
  if k is null or k not in ('discount','refund','return_window') then perform bp_raise('INVALID_INPUT'); end if;
  return k;
end $$;

create or replace function bp_approvals_request(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); ap approvals;
  det jsonb := case when jsonb_typeof(a->'details') = 'object' then a->'details' else '{}' end;
begin
  insert into approvals(id, kind, status, requested_by, requested_by_name, device_code, amount, limit_value, details, expires_at)
  values (gen_random_uuid(), bp_approval_kind(a->>'kind'), 'pending', auth.uid(), (select display_name from profiles where user_id = auth.uid()), 'W',
          greatest(coalesce(round(bp_num_or(a->>'amount', 'INVALID_INPUT')), 0), 0), greatest(coalesce(round(bp_num_or(a->>'limit_value', 'INVALID_INPUT')), 0), 0),
          jsonb_strip_nulls(jsonb_build_object('label', left(det->>'label', 60), 'summary', left(det->>'summary', 300))), now() + interval '10 minutes')
  returning * into ap;
  perform bp_log('approval.request', 'alert', 'approval', ap.id::text, ap.details->>'label',
                 jsonb_strip_nulls(jsonb_build_object('kind', ap.kind, 'amount', ap.amount, 'limit_value', ap.limit_value, 'summary', ap.details->'summary')), 'alert');
  return bp_approval_json(ap);
end $$;

create or replace function bp_approvals_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); ap approvals;
begin
  select * into ap from approvals where id = bp_id_arg(a) and deleted_at is null;
  if ap.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r <> 'owner' and ap.requested_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
  return bp_approval_json(ap);
end $$;

create or replace function bp_approvals_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare st text := coalesce(a->>'status', '');
begin
  perform bp_require(array['owner']);
  return coalesce((select jsonb_agg(bp_approval_json(x) order by x.created_at desc, x.id desc) from (
    select * from approvals where deleted_at is null and (st = '' or status = st) order by created_at desc, id desc limit 100) x), '[]');
end $$;

create or replace function bp_approvals_decide(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ap approvals; ok boolean := coalesce((a->>'approve')::boolean, false); req uuid;
begin
  perform bp_require(array['owner']);
  select * into ap from approvals where id = bp_id_arg(a) and deleted_at is null for update;
  if ap.id is null then perform bp_raise('NOT_FOUND'); end if;
  if ap.status <> 'pending' then perform bp_raise('APPROVAL_DONE'); end if;
  update approvals set status = case when ok then 'approved' else 'rejected' end, decided_by = auth.uid(),
         decided_by_name = (select display_name from profiles where user_id = auth.uid()), decided_at = now(), method = 'remote',
         expires_at = greatest(expires_at, now() + interval '10 minutes'), updated_at = now()
   where id = ap.id returning * into ap;
  select id into req from activity_log where entity_type = 'approval' and entity_id = ap.id::text and action = 'approval.request' order by at limit 1;
  perform bp_log(case when ok then 'approval.approve' else 'approval.reject' end, 'alert', 'approval', ap.id::text, ap.details->>'label',
                 jsonb_strip_nulls(jsonb_build_object('kind', ap.kind, 'amount', ap.amount, 'method', 'remote', 'note', left(a->>'note', 300))), 'info', req);
  return bp_approval_json(ap);
end $$;

-- PIN failures of the caller in the last 10 minutes (spec 4.1)
create or replace function bp_pin_failures() returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from activity_log where actor_id = auth.uid() and action = 'auth.failed' and at > now() - interval '10 minutes'
$$;

-- a wrong PIN: log auth.failed (and auth.pin_locked on the 5th) and return the code to send back
create or replace function bp_pin_failed(p_method text, p_details jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform bp_log('auth.failed', 'auth', null, null, null, jsonb_build_object('method', p_method) || coalesce(p_details, '{}'));
  if bp_pin_failures() = 5 then
    perform bp_log('auth.pin_locked', 'alert', null, null, null, jsonb_build_object('method', p_method), 'alert');
  end if;
  return bp_fail('BAD_PIN');
end $$;

-- owner PIN at the counter -> an approval that is already approved (method pin)
create or replace function bp_auth_approve(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','staff']); k text := bp_approval_kind(a->>'kind'); pin text := coalesce(a->>'pin', '');
  oid uuid := bp_uuid_or_null(a->>'owner_id'); m staff_access; ap approvals;
  det jsonb := case when jsonb_typeof(a->'details') = 'object' then a->'details' else '{}' end;
begin
  if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
  if not exists (select 1 from staff_access where role = 'owner' and active = 1 and deleted_at is null and pin_hash is not null and (oid is null or id = oid)) then
    perform bp_raise('PIN_NOT_SET');
  end if;
  if pin ~ '^\\d{4,6}$' then
    select * into m from staff_access
     where role = 'owner' and active = 1 and deleted_at is null and pin_hash is not null and (oid is null or id = oid)
       and extensions.crypt(pin, pin_hash) = pin_hash
     order by created_at limit 1;
  end if;
  if m.id is null then return bp_pin_failed('approve', jsonb_build_object('kind', k)); end if;
  insert into approvals(id, kind, status, requested_by, requested_by_name, device_code, amount, limit_value, details,
                        decided_by, decided_by_name, decided_at, method, expires_at)
  values (gen_random_uuid(), k, 'approved', auth.uid(), (select display_name from profiles where user_id = auth.uid()), 'W',
          greatest(coalesce(round(bp_num_or(a->>'amount', 'INVALID_INPUT')), 0), 0), greatest(coalesce(round(bp_num_or(a->>'limit_value', 'INVALID_INPUT')), 0), 0),
          jsonb_strip_nulls(jsonb_build_object('label', left(det->>'label', 60), 'summary', left(det->>'summary', 300))),
          m.id, m.display_name, now(), 'pin', now() + interval '10 minutes')
  returning * into ap;
  perform bp_log('approval.approve', 'alert', 'approval', ap.id::text, ap.details->>'label',
                 jsonb_build_object('kind', ap.kind, 'amount', ap.amount, 'limit_value', ap.limit_value, 'method', 'pin', 'owner', m.display_name));
  return bp_approval_json(ap);
end $$;

-- ============================================================================ sales, credit / debit notes
create or replace function bp_card_clean(c jsonb, need_approval boolean) returns jsonb language plpgsql immutable as $$
declare o jsonb;
begin
  if c is null or jsonb_typeof(c) <> 'object' then c := '{}'; end if;
  o := jsonb_build_object(
    'provider', coalesce(nullif(lower(trim(c->>'provider')), ''), 'other'), 'type', nullif(lower(trim(c->>'type')), ''),
    'last4', nullif(trim(c->>'last4'), ''), 'approval', nullif(trim(c->>'approval'), ''), 'rrn', nullif(trim(c->>'rrn'), ''),
    'terminal', nullif(trim(c->>'terminal'), ''), 'entry', coalesce(nullif(trim(c->>'entry'), ''), 'manual'));
  if (o->>'provider') !~ '^[a-z0-9_-]{1,32}$'
     or coalesce(o->>'type', 'mada') not in ('mada','visa','mastercard','applepay','other')
     or coalesce(o->>'last4', '0000') !~ '^\\d{4}$'
     or coalesce(o->>'approval', 'AAAA') !~ '^[A-Za-z0-9]{4,12}$'
     or coalesce(o->>'rrn', '000000000000') !~ '^\\d{12}$'
     or length(coalesce(o->>'terminal', '')) > 64
     or (o->>'entry') not in ('manual','driver') then
    perform bp_raise('INVALID_CARD');
  end if;
  if need_approval and (o->>'approval') is null then perform bp_raise('CARD_APPROVAL_REQUIRED'); end if;
  return o;
end $$;

-- returnable lines of a sale (spec 4.3): its items + the items of its debit notes, with what is left
create or replace function bp_sale_lines(sid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  with s as (select * from sales where id = sid),
  lines as (
    select i.id ref_item_id, i.product_id, i.name, i.price, i.cost, i.qty sold_qty, i.created_at ord, 0 src,
           case when s.subtotal = 0 then i.price else bp_jsround(i.price::numeric * s.total / s.subtotal) end unit_credit
      from sale_items i, s where i.sale_id = s.id and i.deleted_at is null
    union all
    select ai.id, ai.product_id, ai.name, ai.price, ai.cost, ai.qty, ai.created_at, 1, ai.price
      from adjustment_items ai join adjustments d on d.id = ai.adjustment_id
     where d.sale_id = sid and d.doc_type = 'DN' and d.deleted_at is null and ai.deleted_at is null)
  select coalesce(jsonb_agg(jsonb_build_object('ref_item_id', l.ref_item_id, 'product_id', l.product_id, 'name', l.name, 'price', l.price,
           'cost', l.cost, 'unit_credit', l.unit_credit, 'sold_qty', l.sold_qty, 'returned_qty', r.q, 'remaining_qty', l.sold_qty - r.q,
           'track_stock', coalesce(p.track_stock, 0), 'from_dn', l.src = 1) order by l.src, l.ord, l.ref_item_id), '[]')
    from lines l left join products p on p.id = l.product_id
    cross join lateral (select coalesce(sum(ci.qty), 0)::int q from adjustment_items ci join adjustments c on c.id = ci.adjustment_id
                         where c.doc_type = 'CN' and c.sale_id = sid and ci.ref_item_id = l.ref_item_id and ci.deleted_at is null) r
$$;

-- effective state of an invoice after edits / returns
create or replace function bp_sale_current(sid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'customer_name', coalesce((select e.after->'customer_name' from sale_edits e where e.sale_id = s.id order by e.version desc limit 1), to_jsonb(s.customer_name)),
    'items', coalesce((select jsonb_agg(jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name',
                         'qty', l->'remaining_qty', 'price', l->'price', 'unit_credit', l->'unit_credit'))
                       from jsonb_array_elements(bp_sale_lines(s.id)) l where (l->>'remaining_qty')::int > 0), '[]'),
    'total', s.total
       - coalesce((select sum(total) from adjustments where sale_id = s.id and doc_type = 'CN' and purpose in ('return','edit') and deleted_at is null), 0)
       + coalesce((select sum(total) from adjustments where sale_id = s.id and doc_type = 'DN' and deleted_at is null), 0))
  from sales s where s.id = sid
$$;

create or replace function bp_sale_json(sid uuid, show_cost boolean) returns jsonb
language sql stable security definer set search_path = public as $$
  select (to_jsonb(s) - 'sync_xid' - 'customer_phone' - case when show_cost then 'x' else 'cost_total' end)
    || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
       'items', coalesce((select jsonb_agg((to_jsonb(i) - 'sync_xid' - case when show_cost then 'x' else 'cost' end) order by i.created_at, i.id)
                          from sale_items i where i.sale_id = s.id and i.deleted_at is null), '[]'),
       'seller_name', (select display_name from profiles where user_id = s.created_by),
       'adjustments', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'label', bp_adj_label(d.doc_type, d.device_code, d.doc_no),
                          'doc_type', d.doc_type, 'purpose', d.purpose, 'total', d.total, 'paid', d.paid, 'method', d.method, 'issued_at', d.issued_at)
                          order by d.issued_at, d.created_at, d.doc_type) from adjustments d where d.sale_id = s.id and d.deleted_at is null), '[]'),
       'edits', coalesce((select jsonb_agg(to_jsonb(e) - 'sync_xid' order by e.version) from sale_edits e where e.sale_id = s.id and e.deleted_at is null), '[]'),
       'edited', exists (select 1 from sale_edits e where e.sale_id = s.id and e.deleted_at is null),
       'current', bp_sale_current(s.id))
  from sales s where s.id = sid
$$;

create or replace function bp_credit_used(cn_id uuid) returns bigint language sql stable security definer set search_path = public as
$$ select coalesce(sum(credit_applied), 0)::bigint from sales where credit_ref = cn_id and status = 'paid' and deleted_at is null $$;

create or replace function bp_adj_json(aid uuid, show_cost boolean) returns jsonb
language sql stable security definer set search_path = public as $$
  select (to_jsonb(d) - 'sync_xid' - case when show_cost then 'x' else 'cost_total' end)
    || jsonb_build_object('label', bp_adj_label(d.doc_type, d.device_code, d.doc_no),
       'items', coalesce((select jsonb_agg((to_jsonb(i) - 'sync_xid' - case when show_cost then 'x' else 'cost' end) order by i.created_at, i.id)
                          from adjustment_items i where i.adjustment_id = d.id and i.deleted_at is null), '[]'),
       'credit_balance', case when d.doc_type = 'CN' and d.method in ('store_credit','exchange') then d.total - bp_credit_used(d.id) else 0 end)
  from adjustments d where d.id = aid
$$;

-- "CN-A-0012" (or an id) -> note id
create or replace function bp_adj_find(ref text) returns uuid language plpgsql stable security definer set search_path = public as $$
declare m text[] := regexp_match(upper(trim(coalesce(ref, ''))), '^#?(CN|DN)-([A-Z]{1,3})-0*(\\d{1,9})$'); v uuid := bp_uuid_or_null(trim(coalesce(ref, '')));
begin
  if v is not null then return v; end if;
  if m is null then return null; end if;
  return (select id from adjustments where doc_type = m[1] and device_code = m[2] and doc_no = m[3]::int and deleted_at is null);
end $$;

-- write a credit or debit note with its items and stock moves (W series). Lines: [{id?, ref_item_id, product_id,
-- name, qty, price, cost, line_total, restock, reason_code}]
create or replace function bp_adj_insert(p_id uuid, p_type text, s sales, p_purpose text, p_edit uuid, p_reason_code text, p_reason_text text,
  p_customer text, p_method text, p_paid bigint, p_card jsonb, p_approval approvals, p_lines jsonb) returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare no int; tot bigint; ctot bigint; l jsonb; iid uuid; n int := 0; ts timestamptz; trk int;
begin
  select coalesce(sum((x->>'line_total')::bigint), 0), coalesce(sum((x->>'cost')::bigint * (x->>'qty')::int), 0) into tot, ctot
    from jsonb_array_elements(p_lines) x;
  update invoice_counters set next_no = next_no + 1 where device_code = p_type || '-W' returning next_no - 1 into no;
  insert into adjustments(id, doc_type, device_code, doc_no, sale_id, sale_label, purpose, edit_id, reason_code, reason_text, customer_name,
                          total, vat, vat_rate, cost_total, method, paid, card_provider, card_type, card_last4, card_approval, card_rrn,
                          card_terminal, card_entry, approval_id, approved_by, approved_by_name, issued_at, created_by, created_by_name)
  values (p_id, p_type, 'W', no, s.id, s.device_code || '-' || s.invoice_no, p_purpose, p_edit, nullif(p_reason_code, ''), nullif(p_reason_text, ''), p_customer,
          tot, bp_jsround(tot * s.vat_rate / (100 + s.vat_rate)), s.vat_rate, ctot, p_method, p_paid,
          p_card->>'provider', p_card->>'type', p_card->>'last4', p_card->>'approval', p_card->>'rrn', p_card->>'terminal', p_card->>'entry',
          p_approval.id, p_approval.decided_by, p_approval.decided_by_name, bp_now_local(), auth.uid(),
          (select display_name from profiles where user_id = auth.uid()));
  for l in select value from jsonb_array_elements(p_lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    iid := coalesce(nullif(l->>'id', '')::uuid, gen_random_uuid());
    insert into adjustment_items(id, adjustment_id, ref_item_id, product_id, name, qty, price, cost, line_total, restock, reason_code, created_at, updated_at)
    values (iid, p_id, nullif(l->>'ref_item_id', '')::uuid, nullif(l->>'product_id', '')::uuid, l->>'name', (l->>'qty')::int,
            (l->>'price')::bigint, coalesce((l->>'cost')::bigint, 0), (l->>'line_total')::bigint, l->>'restock', nullif(l->>'reason_code', ''), ts, ts);
    if l->>'restock' = 'stock' and nullif(l->>'product_id', '') is not null then
      select track_stock into trk from products where id = (l->>'product_id')::uuid;
      if trk = 1 then
        insert into stock_moves(id, product_id, change, reason, ref_id)
        values (bp_uuid5(iid::text || ':stock'), (l->>'product_id')::uuid,
                case when p_type = 'CN' then (l->>'qty')::int else -(l->>'qty')::int end,
                case when p_type = 'CN' then 'return' else 'edit_out' end, p_id)
        on conflict (id) do nothing;
      end if;
    end if;
  end loop;
  return p_id;
end $$;

-- credit note lines: cumulative credit notes never exceed the invoice (+ its debit notes, + p_extra_dn written
-- in the same edit); the last line absorbs the cap
create or replace function bp_cn_cap(s sales, p_lines jsonb, p_extra_dn bigint default 0) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cap bigint; tot bigint; over bigint; n int := jsonb_array_length(p_lines); l jsonb; take bigint; i int;
begin
  if n = 0 then return p_lines; end if;
  cap := s.total + p_extra_dn
       + coalesce((select sum(total) from adjustments where sale_id = s.id and doc_type = 'DN' and deleted_at is null), 0)
       - coalesce((select sum(total) from adjustments where sale_id = s.id and doc_type = 'CN' and deleted_at is null), 0);
  select coalesce(sum((x->>'line_total')::bigint), 0) into tot from jsonb_array_elements(p_lines) x;
  over := tot - greatest(cap, 0);
  -- the excess comes off the lines from the last one backwards; no line goes below 0
  i := n - 1;
  while over > 0 and i >= 0 loop
    l := p_lines -> i;
    take := least(over, greatest((l->>'line_total')::bigint, 0));
    p_lines := jsonb_set(p_lines, array[i::text], jsonb_set(l, '{line_total}', to_jsonb((l->>'line_total')::bigint - take)));
    over := over - take;
    i := i - 1;
  end loop;
  return p_lines;
end $$;

create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('pos', 'add');
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]'; n int := 0; ts timestamptz; pm text := coalesce(a->>'paymentMethod', '');
  can_price boolean := r = 'owner' or bp_lim_bool('edit_price'); pct bigint; appr uuid := bp_uuid_or_null(a->>'approvalId');
  card jsonb := null; cs jsonb; cr jsonb := a->'credit'; camt bigint := 0; bal bigint; cn adjustments;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  rate := bp_vat_rate();
  for it in select value from jsonb_array_elements(a->'items') with ordinality order by ordinality loop
    qty := round((it->>'qty')::numeric);
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    p := null; cost := 0; nm := it->>'name';
    if nullif(it->>'productId', '') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      nm := p.name; cost := p.cost;
    elsif not can_price then
      -- a custom item has a free price (spec 4.3: needs limits.edit_price)
      perform bp_raise('CUSTOM_ITEM_OWNER_ONLY');
    end if;
    price := coalesce(round((it->>'price')::numeric), p.price);
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    if not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm);
  end loop;
  disc := greatest(0, least(coalesce(round((a->>'discount')::numeric), 0), sub));
  if r <> 'owner' and disc > 0 then
    if not bp_can('pos', 'edit') then
      disc := 0; -- no discount right: ignored, as 1.2 did for staff
    else
      pct := bp_lim_int('max_discount_pct');
      if disc * 100 > sub * pct then
        if appr is null then
          return bp_need_approval('discount', disc, (sub * pct) / 100, jsonb_build_object('subtotal', sub, 'discount', disc));
        end if;
        perform bp_approval_use(appr, 'discount', disc, sid);
      end if;
    end if;
  end if;
  tot := sub - disc;
  if pm = 'card' then
    cs := bp_json_setting('card_settings');
    card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                     and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
  end if;
  if jsonb_typeof(cr) = 'object' and coalesce(bp_num_or(cr->>'amount', 'INVALID_INPUT'), 0) > 0 then
    camt := round(bp_num_or(cr->>'amount', 'INVALID_INPUT'));
    select * into cn from adjustments
     where id = bp_adj_find(cr->>'ref') and doc_type = 'CN' and method in ('store_credit','exchange') and deleted_at is null for update;
    if cn.id is null then perform bp_raise('CREDIT_NOT_FOUND'); end if;
    bal := cn.total - bp_credit_used(cn.id);
    if camt > least(bal, tot) then perform bp_raise('CREDIT_INSUFFICIENT'); end if;
  end if;
  vat := bp_jsround(tot * rate / (100 + rate));
  update invoice_counters set next_no = next_no + 1 where device_code = 'W' returning next_no - 1 into no;
  insert into sales(id, device_code, invoice_no, customer_name, subtotal, discount, total, vat, vat_rate, cost_total, payment_method, status, note, sold_at, created_by,
                    card_provider, card_type, card_last4, card_approval, card_rrn, card_terminal, card_entry, credit_applied, credit_ref)
  values (sid, 'W', no, nullif(a->>'customerName', ''), sub, disc, tot, vat, rate, ctot, pm, 'paid', nullif(a->>'note', ''), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, cn.id);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc,
                                                      'card_last4', card->>'last4', 'credit', nullif(camt, 0),
                                                      'credit_label', case when cn.id is not null then bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no) end,
                                                      'approval_id', appr)));
  return bp_sale_json(sid, bp_see_cost());
end $$;

-- staff without reports.view see only today's invoices; own_sales_only: only their own
create or replace function bp_sale_visible(s sales) returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner'
      or ((bp_can('reports', 'view') or left(s.sold_at, 10) = bp_today())
          and (not bp_lim_bool('own_sales_only') or s.created_by is not distinct from auth.uid()))
$$;

create or replace function bp_sales_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('sales', 'view'); s sales;
begin
  select * into s from sales where id = bp_id_arg(a);
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if not bp_sale_visible(s) then perform bp_raise('FORBIDDEN'); end if;
  return bp_sale_json(s.id, bp_see_cost());
end $$;

create or replace function bp_sales_rows(f text, t text, q text, st text, seller uuid, own uuid, show_cost boolean, lim int) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'sold_at' desc, x->>'id'), '[]') from (
    select (to_jsonb(s) - 'sync_xid' - 'customer_phone' - case when show_cost then 'x' else 'cost_total' end)
      || jsonb_build_object('invoice_label', s.device_code || '-' || s.invoice_no,
        'summary', (select string_agg(i.name, '، ' order by i.created_at, i.id) from sale_items i where i.sale_id = s.id),
        'item_count', (select sum(i.qty) from sale_items i where i.sale_id = s.id),
        'seller_name', (select display_name from profiles where user_id = s.created_by),
        'edited', exists (select 1 from sale_edits e where e.sale_id = s.id and e.deleted_at is null),
        'returned_total', adj.cn, 'net_total', s.total - adj.cn + adj.dn) as x
    from sales s
    cross join lateral (select coalesce(sum(total) filter (where doc_type = 'CN' and purpose in ('return','edit')), 0)::bigint cn,
                               coalesce(sum(total) filter (where doc_type = 'DN'), 0)::bigint dn
                          from adjustments d where d.sale_id = s.id and d.deleted_at is null) adj
    where s.deleted_at is null
      and (f = '' or s.sold_at >= f) and (t = '' or s.sold_at < bp_add_days(t, 1))
      and (st = '' or s.status = st)
      and (seller is null or s.created_by = seller)
      and (own is null or s.created_by = own)
      and (q = '' or (s.device_code || '-' || s.invoice_no) ilike '%' || q || '%' or s.invoice_no::text like '%' || q || '%'
           or s.customer_name ilike '%' || q || '%'
           or exists (select 1 from sale_items i where i.sale_id = s.id and i.name ilike '%' || q || '%'))
    order by s.sold_at desc limit lim) z
$$;

create or replace function bp_sales_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('sales', 'view');
  f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', ''); q text := trim(coalesce(a->>'search', '')); st text := coalesce(a->>'status', '');
  own uuid := null;
begin
  if r <> 'owner' then
    if not bp_can('reports', 'view') then f := bp_today(); t := bp_today(); end if;
    if bp_lim_bool('own_sales_only') then own := auth.uid(); end if;
  end if;
  return bp_sales_rows(f, t, q, st, bp_uuid_or_null(a->>'seller'), own, bp_see_cost(), 500);
end $$;

-- void (ZATCA): status -> void, stock back (deterministic moves), one credit note purpose void
create or replace function bp_sales_void(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('sales', 'delete'); sid uuid := bp_id_arg(a); s sales; i sale_items; cnid uuid; lines jsonb := '[]'; l jsonb;
  rc text := case when jsonb_typeof(a) = 'object' then nullif(trim(a->>'reason_code'), '') end;
  rt text := case when jsonb_typeof(a) = 'object' then nullif(trim(a->>'reason_text'), '') end;
  tot bigint; n int; diff bigint;
begin
  select * into s from sales where id = sid for update;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if s.status <> 'void' then
    if exists (select 1 from adjustments where sale_id = sid and purpose in ('return','edit') and deleted_at is null) then
      perform bp_raise('HAS_ADJUSTMENTS');
    end if;
    update sales set status = 'void', updated_at = now() where id = sid;
    for i in select * from sale_items where sale_id = sid loop
      if i.product_id is not null and exists (select 1 from products where id = i.product_id and track_stock = 1) then
        insert into stock_moves(id, product_id, change, reason, ref_id) values (bp_void_move_id(i.id), i.product_id, i.qty, 'void', sid)
        on conflict (id) do nothing;
      end if;
    end loop;
    cnid := bp_uuid5(sid::text || ':void-cn');
    if not exists (select 1 from adjustments where id = cnid) then
      for l in select value from jsonb_array_elements(bp_sale_lines(sid)) where not (value->>'from_dn')::boolean loop
        lines := lines || jsonb_build_object('id', bp_uuid5((l->>'ref_item_id') || ':void-cn'), 'ref_item_id', l->'ref_item_id',
                   'product_id', l->'product_id', 'name', l->'name', 'qty', l->'sold_qty', 'price', l->'unit_credit', 'cost', l->'cost',
                   'line_total', (l->>'unit_credit')::bigint * (l->>'sold_qty')::int, 'restock', 'none', 'reason_code', rc);
      end loop;
      n := jsonb_array_length(lines);
      if n > 0 then
        -- the void note credits exactly the invoice total: the last line absorbs the rounding
        select sum((x->>'line_total')::bigint) into tot from jsonb_array_elements(lines) x;
        diff := s.total - tot;
        lines := jsonb_set(lines, array[(n - 1)::text, 'line_total'], to_jsonb(greatest(((lines -> (n - 1))->>'line_total')::bigint + diff, 0)));
        perform bp_adj_insert(cnid, 'CN', s, 'void', null, rc, rt, s.customer_name, s.payment_method, greatest(s.total - coalesce(s.credit_applied, 0), 0), null, null::approvals, lines);
      end if;
    end if;
    perform bp_log('sale.void', 'void', 'sale', sid::text, s.device_code || '-' || s.invoice_no,
                   jsonb_strip_nulls(jsonb_build_object('total', s.total, 'reason_code', rc, 'reason_text', rt,
                     'cn', (select bp_adj_label(doc_type, device_code, doc_no) from adjustments where id = cnid))));
  end if;
  return bp_sale_json(sid, bp_see_cost());
end $$;

create or replace function bp_sale_by_ref(a jsonb) returns sales language plpgsql stable security definer set search_path = public as $$
declare s sales; f jsonb; lbl text;
  sid uuid := bp_uuid_or_null(case when jsonb_typeof(a) = 'object' then coalesce(a->>'id', a->>'sale_id') else a #>> '{}' end);
begin
  lbl := nullif(trim(coalesce(case when jsonb_typeof(a) = 'object' then a->>'label' else a #>> '{}' end, '')), '');
  if sid is null and lbl is not null then
    f := bp_sales_find_label(jsonb_build_object('label', lbl));
    sid := bp_uuid_or_null(f->>'id');
  end if;
  select * into s from sales where id = sid and deleted_at is null;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  return s;
end $$;

create or replace function bp_hours_since(local_ts text) returns numeric language sql stable as
$$ select extract(epoch from ((now() at time zone 'Asia/Riyadh') - local_ts::timestamp)) / 3600 $$;

create or replace function bp_sales_returnable(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare s sales; rules jsonb := bp_sales_rules(); days int; lines jsonb; sc boolean := bp_see_cost();
begin
  if not (bp_can('sales', 'add') or bp_can('sales', 'edit')) then perform bp_raise('FORBIDDEN'); end if;
  s := bp_sale_by_ref(a);
  if s.status = 'void' then perform bp_raise('SALE_VOID'); end if;
  days := bp_today()::date - left(s.sold_at, 10)::date;
  lines := coalesce((select jsonb_agg(case when sc then l else l - 'cost' end) from jsonb_array_elements(bp_sale_lines(s.id)) l), '[]');
  return jsonb_build_object('sale', bp_sale_json(s.id, sc), 'lines', lines, 'days_since', days,
    'return_days', coalesce((rules->>'return_days')::int, 7), 'within_window', days <= coalesce((rules->>'return_days')::int, 7),
    'edit_window_ok', bp_hours_since(s.sold_at) <= coalesce((rules->>'edit_window_h')::numeric, 24));
end $$;

-- returns (q8): credit note purpose return
create or replace function bp_returns_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('sales', 'add'); rid uuid := coalesce(bp_uuid_or_null(a->>'id'), gen_random_uuid()); s sales;
  m text := coalesce(a->>'method', ''); rules jsonb := bp_sales_rules(); lines jsonb; it jsonb; l jsonb; q int; rs text;
  want jsonb := '{}'; outl jsonb := '[]'; tot bigint; days int; k text := null; lim bigint := 0; ap approvals;
  appr uuid := bp_uuid_or_null(a->>'approvalId'); card jsonb := null; nstock int := 0; ndmg int := 0; res jsonb;
begin
  if exists (select 1 from adjustments where id = rid) then -- retry after a lost answer
    if r <> 'owner' and not exists (select 1 from adjustments where id = rid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
    return bp_adj_json(rid, bp_see_cost());
  end if;
  s := bp_sale_by_ref(jsonb_build_object('id', a->>'sale_id'));
  if s.status = 'void' then perform bp_raise('SALE_VOID'); end if;
  if m not in ('cash','card','transfer','store_credit','exchange') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  lines := bp_sale_lines(s.id);
  for it in select value from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) loop
    q := round(bp_num_or(it->>'qty', 'INVALID_QTY'));
    if q is null or q <= 0 then continue; end if;
    rs := coalesce(nullif(it->>'restock', ''), 'stock');
    if rs not in ('stock','damaged') then perform bp_raise('INVALID_INPUT'); end if;
    l := (select value from jsonb_array_elements(lines) where value->>'ref_item_id' = it->>'ref_item_id' limit 1);
    if l is null then perform bp_raise('NOT_FOUND'); end if;
    want := jsonb_set(want, array[it->>'ref_item_id'], to_jsonb(coalesce((want->>(it->>'ref_item_id'))::int, 0) + q));
    if (want->>(it->>'ref_item_id'))::int > (l->>'remaining_qty')::int then perform bp_raise('RETURN_QTY'); end if;
    outl := outl || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', q,
                                     'price', l->'unit_credit', 'cost', l->'cost', 'line_total', (l->>'unit_credit')::bigint * q,
                                     'restock', rs, 'reason_code', nullif(it->>'reason_code', ''));
    if rs = 'stock' then nstock := nstock + q; else ndmg := ndmg + q; end if;
  end loop;
  if jsonb_array_length(outl) = 0 then perform bp_raise('NOTHING_TO_RETURN'); end if;
  outl := bp_cn_cap(s, outl);
  select coalesce(sum((x->>'line_total')::bigint), 0) into tot from jsonb_array_elements(outl) x;
  if r <> 'owner' then
    days := bp_today()::date - left(s.sold_at, 10)::date;
    if days > coalesce((rules->>'return_days')::int, 7) then k := 'return_window'; lim := coalesce((rules->>'return_days')::int, 7);
    elsif tot > bp_lim_int('refund_limit') then k := 'refund'; lim := bp_lim_int('refund_limit'); end if;
    if k is not null then
      if appr is null then
        return bp_need_approval(k, tot, lim, jsonb_build_object('label', s.device_code || '-' || s.invoice_no, 'days_since', days));
      end if;
      ap := bp_approval_use(appr, k, tot, rid);
    end if;
  end if;
  if m = 'card' then card := bp_card_clean(a->'card', false); end if;
  perform bp_adj_insert(rid, 'CN', s, 'return', null, coalesce(nullif(a->>'reason_code', ''), outl->0->>'reason_code'), a->>'note',
                        (bp_sale_current(s.id))->>'customer_name', m, case when m in ('cash','card','transfer') then tot else 0 end,
                        card, ap, outl);
  res := bp_adj_json(rid, bp_see_cost());
  perform bp_log('return.create', 'return', 'adjustment', rid::text, res->>'label',
                 jsonb_build_object('sale', s.device_code || '-' || s.invoice_no, 'total', tot, 'method', m,
                                    'restock', jsonb_build_object('stock', nstock, 'damaged', ndmg)));
  return res;
end $$;

-- invoice edit (q7): a credit note for removed / reduced lines and a debit note for added ones
create or replace function bp_sales_edit(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('sales', 'edit'); s sales; eid uuid := coalesce(bp_uuid_or_null(a->>'id'), gen_random_uuid());
  rules jsonb := bp_sales_rules(); can_price boolean := r = 'owner' or bp_lim_bool('edit_price'); sc boolean := bp_see_cost();
  items jsonb := case when jsonb_typeof(a->'items') = 'array' then a->'items' else null end;
  lines jsonb; l jsonb; inp jsonb; p products; q int; rem int; pr bigint; p0 bigint; c bigint; rs text; iid uuid;
  cn_l jsonb := '[]'; dn_l jsonb := '[]'; bef jsonb := '[]'; aft jsonb := '[]'; cur jsonb; cn_t bigint; dn_t bigint; net bigint;
  name_b text; name_a text; m text; cnid uuid := null; dnid uuid := null; ver int; appr uuid := bp_uuid_or_null(a->>'approvalId');
  ap approvals; card jsonb := null; cs jsonb; ed sale_edits;
begin
  if exists (select 1 from sale_edits where id = eid) then -- retry after a lost answer
    select * into ed from sale_edits where id = eid;
    if r <> 'owner' and ed.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
    return jsonb_build_object('sale', bp_sale_json(ed.sale_id, sc), 'edit', to_jsonb(ed) - 'sync_xid',
      'cn', case when ed.cn_id is not null then bp_adj_json(ed.cn_id, sc) end, 'dn', case when ed.dn_id is not null then bp_adj_json(ed.dn_id, sc) end);
  end if;
  if coalesce(trim(a->>'reason_code'), '') = '' then perform bp_raise('REASON_REQUIRED'); end if;
  s := bp_sale_by_ref(jsonb_build_object('id', a->>'sale_id'));
  if s.status = 'void' then perform bp_raise('SALE_VOID'); end if;
  if bp_hours_since(s.sold_at) > coalesce((rules->>'edit_window_h')::numeric, 24) then perform bp_raise('EDIT_WINDOW_PASSED'); end if;
  if items is null then perform bp_raise('INVALID_INPUT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  lines := coalesce((select jsonb_agg(x) from jsonb_array_elements(bp_sale_lines(s.id)) x where (x->>'remaining_qty')::int > 0), '[]');
  -- a ref that is not a current line (fully returned, or another invoice's) is refused
  if exists (select 1 from jsonb_array_elements(items) x where coalesce(x->>'ref_item_id', '') <> ''
              and not exists (select 1 from jsonb_array_elements(lines) y where y->>'ref_item_id' = x->>'ref_item_id')) then
    perform bp_raise('NOT_FOUND');
  end if;
  cur := bp_sale_current(s.id);
  name_b := cur->>'customer_name';
  name_a := case when a ? 'customer_name' then nullif(trim(a->>'customer_name'), '') else name_b end;

  -- the current lines against the desired list
  for l in select value from jsonb_array_elements(lines) loop
    rem := (l->>'remaining_qty')::int; c := (l->>'unit_credit')::bigint; p0 := (l->>'price')::bigint;
    bef := bef || jsonb_build_object('ref_item_id', l->'ref_item_id', 'name', l->'name', 'qty', rem, 'price', p0);
    inp := (select value from jsonb_array_elements(items) where value->>'ref_item_id' = l->>'ref_item_id' limit 1);
    q := case when inp is null then 0 else round(bp_num_or(inp->>'qty', 'INVALID_QTY')) end;
    rs := coalesce(nullif(inp->>'restock', ''), 'stock');
    if rs not in ('stock','damaged','none') then perform bp_raise('INVALID_INPUT'); end if;
    if q is null or q < 0 then perform bp_raise('INVALID_QTY'); end if;
    if q = 0 then
      cn_l := cn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', rem,
                                         'price', c, 'cost', l->'cost', 'line_total', c * rem, 'restock', rs);
      continue;
    end if;
    pr := coalesce(round(bp_num_or(inp->>'price', 'INVALID_PRICE')), p0);
    if pr < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if pr = p0 then
      if q < rem then
        cn_l := cn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', rem - q,
                                           'price', c, 'cost', l->'cost', 'line_total', c * (rem - q), 'restock', rs);
      elsif q > rem then
        dn_l := dn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', q - rem,
                                           'price', p0, 'cost', l->'cost', 'line_total', p0 * (q - rem), 'restock', 'stock');
      end if;
    else
      if not can_price then perform bp_raise('FORBIDDEN'); end if;
      -- old price fully credited, new price fully debited; only the quantity difference moves stock
      cn_l := cn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', least(rem, q),
                                         'price', c, 'cost', l->'cost', 'line_total', c * least(rem, q), 'restock', 'none');
      if rem > q then
        cn_l := cn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', rem - q,
                                           'price', c, 'cost', l->'cost', 'line_total', c * (rem - q), 'restock', 'stock');
      end if;
      dn_l := dn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', least(rem, q),
                                         'price', pr, 'cost', l->'cost', 'line_total', pr * least(rem, q), 'restock', 'none');
      if q > rem then
        dn_l := dn_l || jsonb_build_object('ref_item_id', l->'ref_item_id', 'product_id', l->'product_id', 'name', l->'name', 'qty', q - rem,
                                           'price', pr, 'cost', l->'cost', 'line_total', pr * (q - rem), 'restock', 'stock');
      end if;
    end if;
    aft := aft || jsonb_build_object('ref_item_id', l->'ref_item_id', 'name', l->'name', 'qty', q, 'price', pr);
  end loop;

  -- new lines: one debit note line each
  for inp in select value from jsonb_array_elements(items) where coalesce(value->>'ref_item_id', '') = '' loop
    q := round(bp_num_or(inp->>'qty', 'INVALID_QTY'));
    if q is null or q <= 0 then continue; end if;
    p := null;
    if nullif(inp->>'productId', '') is not null then
      select * into p from products where id = bp_uuid_or_null(inp->>'productId') and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
    elsif not can_price then perform bp_raise('CUSTOM_ITEM_OWNER_ONLY');
    end if;
    pr := coalesce(round(bp_num_or(inp->>'price', 'INVALID_PRICE')), p.price);
    if pr is null or pr < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if p.id is not null and pr <> p.price and not can_price then perform bp_raise('FORBIDDEN'); end if;
    if coalesce(p.name, trim(inp->>'name'), '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    iid := gen_random_uuid();
    dn_l := dn_l || jsonb_build_object('id', iid, 'ref_item_id', null, 'product_id', p.id, 'name', coalesce(p.name, trim(inp->>'name')), 'qty', q,
                                       'price', pr, 'cost', coalesce(p.cost, 0), 'line_total', pr * q, 'restock', 'stock');
    aft := aft || jsonb_build_object('ref_item_id', iid, 'name', coalesce(p.name, trim(inp->>'name')), 'qty', q, 'price', pr);
  end loop;

  select coalesce(sum((x->>'line_total')::bigint), 0) into dn_t from jsonb_array_elements(dn_l) x;
  cn_l := bp_cn_cap(s, cn_l, dn_t);
  select coalesce(sum((x->>'line_total')::bigint), 0) into cn_t from jsonb_array_elements(cn_l) x;
  if jsonb_array_length(cn_l) = 0 and jsonb_array_length(dn_l) = 0 and name_a is not distinct from name_b then perform bp_raise('NO_CHANGES'); end if;
  net := dn_t - cn_t;
  m := case when a->>'method' in ('cash','card','transfer') then a->>'method' else s.payment_method end;
  if r <> 'owner' and net < 0 and -net > bp_lim_int('refund_limit') then
    if appr is null then
      return bp_need_approval('refund', -net, bp_lim_int('refund_limit'), jsonb_build_object('label', s.device_code || '-' || s.invoice_no, 'purpose', 'edit'));
    end if;
    ap := bp_approval_use(appr, 'refund', -net, eid);
  end if;
  if m = 'card' and net <> 0 then
    cs := bp_json_setting('card_settings');
    card := bp_card_clean(a->'card', net > 0 and coalesce((cs->>'require_approval')::boolean, true)
                                     and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
  end if;
  ver := coalesce((select max(version) from sale_edits where sale_id = s.id), 0) + 1;
  if jsonb_array_length(dn_l) > 0 then
    dnid := bp_adj_insert(gen_random_uuid(), 'DN', s, 'edit', eid, a->>'reason_code', a->>'reason_text', name_a, m, greatest(net, 0),
                          case when net > 0 then card end, ap, dn_l);
  end if;
  if jsonb_array_length(cn_l) > 0 then
    cnid := bp_adj_insert(gen_random_uuid(), 'CN', s, 'edit', eid, a->>'reason_code', a->>'reason_text', name_a, m, greatest(-net, 0),
                          case when net < 0 then card end, ap, cn_l);
  end if;
  insert into sale_edits(id, sale_id, version, reason_code, reason_text, before, after, cn_id, dn_id, net, device_code, created_by, created_by_name)
  values (eid, s.id, ver, trim(a->>'reason_code'), nullif(trim(a->>'reason_text'), ''),
          jsonb_build_object('customer_name', name_b, 'items', bef, 'total', (cur->>'total')::bigint),
          jsonb_build_object('customer_name', name_a, 'items', aft, 'total', (cur->>'total')::bigint - cn_t + dn_t),
          cnid, dnid, net, 'W', auth.uid(), (select display_name from profiles where user_id = auth.uid()))
  returning * into ed;
  perform bp_log('sale.edit', 'edit', 'sale', s.id::text, s.device_code || '-' || s.invoice_no,
                 jsonb_strip_nulls(jsonb_build_object('version', ver, 'net', net, 'reason_code', ed.reason_code,
                   'cn', (select bp_adj_label(doc_type, device_code, doc_no) from adjustments where id = cnid),
                   'dn', (select bp_adj_label(doc_type, device_code, doc_no) from adjustments where id = dnid),
                   'before', case when name_a is distinct from name_b then jsonb_build_object('customer_name', name_b) end,
                   'after', case when name_a is distinct from name_b then jsonb_build_object('customer_name', name_a) end)));
  return jsonb_build_object('sale', bp_sale_json(s.id, sc), 'edit', to_jsonb(ed) - 'sync_xid',
    'cn', case when cnid is not null then bp_adj_json(cnid, sc) end, 'dn', case when dnid is not null then bp_adj_json(dnid, sc) end);
end $$;

create or replace function bp_returns_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('sales', 'view'); f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', ''); q text := trim(coalesce(a->>'search', ''));
  sc boolean := bp_see_cost(); own boolean := r <> 'owner' and bp_lim_bool('own_sales_only');
begin
  if r <> 'owner' and not bp_can('reports', 'view') then f := bp_today(); t := bp_today(); end if;
  return coalesce((select jsonb_agg(x order by x->>'issued_at' desc, x->>'label' desc) from (
    select (to_jsonb(d) - 'sync_xid' - case when sc then 'x' else 'cost_total' end)
           || jsonb_build_object('label', bp_adj_label(d.doc_type, d.device_code, d.doc_no),
                                 'item_count', (select sum(i.qty) from adjustment_items i where i.adjustment_id = d.id),
                                 'credit_balance', case when d.doc_type = 'CN' and d.method in ('store_credit','exchange') then d.total - bp_credit_used(d.id) else 0 end) x
      from adjustments d
     where d.deleted_at is null and (f = '' or d.issued_at >= f) and (t = '' or d.issued_at < bp_add_days(t, 1))
       and (not own or d.created_by = auth.uid())
       and (q = '' or bp_adj_label(d.doc_type, d.device_code, d.doc_no) ilike '%' || q || '%' or d.sale_label ilike '%' || q || '%'
            or d.customer_name ilike '%' || q || '%')
     order by d.issued_at desc limit 500) z), '[]');
end $$;

create or replace function bp_returns_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('sales', 'view'); d adjustments;
begin
  select * into d from adjustments
   where id = bp_adj_find(case when jsonb_typeof(a) = 'object' then coalesce(a->>'id', a->>'label') else a #>> '{}' end) and deleted_at is null;
  if d.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r <> 'owner' and bp_lim_bool('own_sales_only') and d.created_by is distinct from auth.uid() then perform bp_raise('FORBIDDEN'); end if;
  return bp_adj_json(d.id, bp_see_cost());
end $$;

create or replace function bp_credit_balance(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('pos', 'add'); cn adjustments; used bigint;
begin
  select * into cn from adjustments
   where id = bp_adj_find(case when jsonb_typeof(a) = 'object' then coalesce(a->>'label', a->>'id') else a #>> '{}' end)
     and doc_type = 'CN' and method in ('store_credit','exchange') and deleted_at is null;
  if cn.id is null then perform bp_raise('CREDIT_NOT_FOUND'); end if;
  used := bp_credit_used(cn.id);
  return jsonb_build_object('id', cn.id, 'label', bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no), 'total', cn.total, 'used', used,
                            'balance', cn.total - used, 'customer_name', cn.customer_name, 'sale_label', cn.sale_label);
end $$;

-- ============================================================================ attendance (spec 4.5)
create or replace function bp_hhmm_min(v text) returns int language sql immutable as $$
  select case when v ~ '^\\d{1,2}:\\d{2}' then split_part(v, ':', 1)::int * 60 + left(split_part(v, ':', 2), 2)::int end
$$;

create or replace function bp_attendance_clock(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','staff']); cfg jsonb := bp_json_setting('attendance_settings'); k text := a->>'kind';
  uid uuid := coalesce(bp_uuid_or_null(a->>'user_id'), auth.uid()); who staff_access; loc jsonb := a->'location';
  lat double precision; lng double precision; acc int; dist int; now_l text := bp_now_local(); wd text; last attendance; sh text;
  rw attendance; slat double precision; slng double precision; mins int; keep boolean := coalesce((cfg->>'save_location')::boolean, true);
begin
  if k is null or k not in ('in','out') then perform bp_raise('INVALID_INPUT'); end if;
  if not coalesce((cfg->>'allow_web')::boolean, true) then perform bp_raise('ATTENDANCE_WEB_OFF'); end if;
  if jsonb_typeof(loc) = 'object' then
    begin
      lat := (loc->>'lat')::double precision; lng := (loc->>'lng')::double precision; acc := round((loc->>'accuracy')::numeric);
    exception when others then perform bp_raise('INVALID_INPUT'); end;
    if lat not between -90 and 90 or lng not between -180 and 180 then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if coalesce((cfg->>'require_location')::boolean, false) and (lat is null or lng is null) then perform bp_raise('LOCATION_REQUIRED'); end if;
  if uid <> auth.uid() then
    -- another person at this device: only with that person's own PIN
    if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
    select * into who from staff_access where id = uid and active = 1 and role in ('owner','staff') and deleted_at is null;
    if who.id is null then perform bp_raise('NOT_FOUND'); end if;
    if who.pin_hash is null then perform bp_raise('PIN_NOT_SET'); end if;
    if coalesce(a->>'pin', '') !~ '^\\d{4,6}$' or extensions.crypt(a->>'pin', who.pin_hash) <> who.pin_hash then
      return bp_pin_failed('attendance', jsonb_build_object('user_id', uid));
    end if;
  else
    select * into who from staff_access where id = uid;
  end if;
  wd := to_char(now_l::timestamp - coalesce(bp_hhmm_min(cfg->>'day_cutoff'), 0) * interval '1 minute', 'YYYY-MM-DD');
  select * into last from attendance where user_id = uid and work_date = wd and deleted_at is null order by local_at desc, created_at desc limit 1;
  if k = 'in' and last.kind = 'in' then perform bp_raise('ALREADY_IN'); end if;
  if k = 'out' and (last.id is null or last.kind = 'out') then perform bp_raise('NOT_IN'); end if;
  if k = 'out' then sh := last.shift_id; end if;
  if sh is null then
    sh := (select x->>'id' from jsonb_array_elements(case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end) x
            where jsonb_typeof(x->'staff') = 'array' and (x->'staff') ? uid::text limit 1);
  end if;
  if sh is null then
    mins := bp_hhmm_min(substr(now_l, 12, 5));
    sh := (select x->>'id' from jsonb_array_elements(case when jsonb_typeof(cfg->'shifts') = 'array' then cfg->'shifts' else '[]' end) x
            where bp_hhmm_min(x->>'start') is not null
            -- a shift whose window (start - 60 min .. end) holds the punch first, then the nearest start
            order by case when (((mins - (bp_hhmm_min(x->>'start') - 60)) % 1440) + 1440) % 1440
                               < coalesce(nullif((((coalesce(bp_hhmm_min(x->>'end'), bp_hhmm_min(x->>'start') + 480) - (bp_hhmm_min(x->>'start') - 60)) % 1440) + 1440) % 1440, 0), 1440)
                          then 0 else 1 end,
                     least(abs(bp_hhmm_min(x->>'start') - mins), 1440 - abs(bp_hhmm_min(x->>'start') - mins)) limit 1);
  end if;
  begin slat := (cfg->>'shop_lat')::double precision; slng := (cfg->>'shop_lng')::double precision; exception when others then slat := null; end;
  if lat is not null and lng is not null and slat is not null and slng is not null then
    dist := round(2 * 6371000 * asin(sqrt(power(sin(radians(lat - slat) / 2), 2)
                                    + cos(radians(slat)) * cos(radians(lat)) * power(sin(radians(lng - slng) / 2), 2))));
  end if;
  insert into attendance(id, user_id, user_name, kind, local_at, work_date, shift_id, device_code, device_label, source, lat, lng, accuracy_m, distance_m, created_by)
  values (gen_random_uuid(), uid, coalesce(who.display_name, '?'), k, now_l, wd, sh, 'W', bp_device_label(), 'web',
          case when keep then lat end, case when keep then lng end, acc, dist, auth.uid())
  returning * into rw;
  perform bp_log('attendance.' || k, 'attendance', 'attendance', rw.id::text, rw.user_name,
                 jsonb_strip_nulls(jsonb_build_object('work_date', wd, 'shift_id', sh, 'distance_m', dist, 'user_id', case when uid <> auth.uid() then uid end)));
  return to_jsonb(rw) - 'sync_xid';
end $$;

create or replace function bp_attendance_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', '');
  target uuid := bp_uuid_or_null(a->>'user_id');
begin
  if r <> 'owner' then
    if target is not null and target <> auth.uid() then perform bp_raise('FORBIDDEN'); end if;
    target := auth.uid();
  end if;
  return coalesce((select jsonb_agg(to_jsonb(x) - 'sync_xid' order by x.local_at, x.created_at) from attendance x
                    where x.deleted_at is null and (f = '' or x.work_date >= f) and (t = '' or x.work_date <= t)
                      and (target is null or x.user_id = target)), '[]');
end $$;

-- ============================================================================ activity log channels (spec 4.6)
create or replace function bp_log_resolved(lid uuid) returns boolean language sql stable security definer set search_path = public as
$$ select exists (select 1 from activity_log x where x.ref_id = lid and x.action in ('alert.ack','approval.approve','approval.reject')) $$;

create or replace function bp_log_match(l activity_log, f text, t text, actor uuid, src text, cats text[], q text) returns boolean
language sql stable as $$
  select (f = '' or l.local_at >= f) and (t = '' or l.local_at < bp_add_days(t, 1))
     and (actor is null or l.actor_id = actor) and (src = '' or l.source = src) and (cats is null or l.category = any(cats))
     and (q = '' or l.entity_label ilike '%' || q || '%' or l.action ilike '%' || q || '%' or l.details::text ilike '%' || q || '%')
$$;

create or replace function bp_log_json(l activity_log) returns jsonb language sql stable security definer set search_path = public as $$
  select (to_jsonb(l) - 'sync_xid') || jsonb_build_object('resolved', bp_log_resolved(l.id))
      || case when l.entity_type = 'approval' and bp_uuid_or_null(l.entity_id) is not null then
           coalesce((select jsonb_build_object('approval', jsonb_build_object('id', ap.id, 'status', ap.status)) from approvals ap
                      where ap.id = bp_uuid_or_null(l.entity_id)), '{}') else '{}' end
$$;

create or replace function bp_log_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', ''); actor uuid := bp_uuid_or_null(a->>'actor_id');
  src text := coalesce(a->>'source', ''); q text := trim(coalesce(a->>'search', ''));
  cats text[] := case when jsonb_typeof(a->'categories') = 'array' and jsonb_array_length(a->'categories') > 0
                      then array(select jsonb_array_elements_text(a->'categories')) end;
  lim int := least(greatest(coalesce((a->>'limit')::int, 50), 1), 200);
  c_at timestamptz; c_id uuid; page jsonb; counts jsonb; nxt jsonb := null; n int;
begin
  perform bp_require(array['owner']);
  if jsonb_typeof(a->'cursor') = 'object' then
    c_at := (a->'cursor'->>'at')::timestamptz; c_id := bp_uuid_or_null(a->'cursor'->>'id');
  end if;
  select jsonb_build_object('total', count(*), 'edit', count(*) filter (where l.category = 'edit'),
           'return', count(*) filter (where l.category = 'return'), 'void', count(*) filter (where l.category = 'void'),
           'alert_open', count(*) filter (where l.severity = 'alert' and not bp_log_resolved(l.id)))
    into counts from activity_log l where bp_log_match(l, f, t, actor, src, cats, q);
  select coalesce(jsonb_agg(bp_log_json(x) order by x.at desc, x.id desc), '[]'), count(*) into page, n from (
    select * from activity_log l
     where bp_log_match(l, f, t, actor, src, cats, q)
       and (c_at is null or l.at < c_at or (l.at = c_at and l.id < c_id))
     order by l.at desc, l.id desc limit lim + 1) x;
  if n > lim then
    page := page - lim;
    nxt := jsonb_build_object('at', page->(lim - 1)->'at', 'id', page->(lim - 1)->'id');
  end if;
  return jsonb_build_object('rows', page, 'next_cursor', nxt, 'counts', counts);
end $$;

create or replace function bp_log_add(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); act text := a->>'action'; cat text; lid uuid;
begin
  cat := case act when 'print.reprint' then 'print' when 'auth.sign_in' then 'auth' when 'auth.sign_out' then 'auth' when 'export.file' then 'export'
                    when 'terminal.update' then 'settings' end;
  if cat is null then perform bp_raise('FORBIDDEN'); end if;
  -- web terminal profiles live in the browser (spec §4.6): their change is logged by the client
  if act = 'terminal.update' and not bp_can('settings', 'edit') then perform bp_raise('FORBIDDEN'); end if;
  lid := bp_log(act, cat, left(a->>'entity_type', 40), left(a->>'entity_id', 80), left(a->>'entity_label', 120),
                case when jsonb_typeof(a->'details') = 'object' and length((a->'details')::text) <= 4000
                     then (a->'details') - 'pin' - 'password' - 'mid' else '{}' end);
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

create or replace function bp_log_ack(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare tg activity_log; lid uuid;
begin
  perform bp_require(array['owner']);
  select * into tg from activity_log where id = bp_id_arg(a);
  if tg.id is null then perform bp_raise('NOT_FOUND'); end if;
  lid := bp_log('alert.ack', 'alert', tg.entity_type, tg.entity_id, tg.entity_label,
                jsonb_strip_nulls(jsonb_build_object('note', left(a->>'note', 300), 'of', tg.action)), 'info', tg.id);
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

-- ============================================================================ preferences / shortcuts (spec 8)
create or replace function bp_shortcut_defaults() returns jsonb language sql immutable as $$
  select '{"help":{"combo":"F1","scope":"global"},"shortcuts":{"combo":"?","scope":"global"},"search":{"combo":"Ctrl+K","scope":"global"},
    "switchUser":{"combo":"Ctrl+Shift+L","scope":"global"},"close":{"combo":"Esc","scope":"global"},"clockIn":{"combo":"Ctrl+Shift+I","scope":"global"},
    "clockOut":{"combo":"Ctrl+Shift+O","scope":"global"},"newPurchase":{"combo":"Ctrl+Shift+P","scope":"global"},"newExpense":{"combo":"Ctrl+Shift+E","scope":"global"},
    "newInvoice":{"combo":"F7","scope":"pos"},"productSearch":{"combo":"F2","scope":"pos"},"customer":{"combo":"F3","scope":"pos"},
    "discount":{"combo":"F4","scope":"pos"},"holdInvoice":{"combo":"F8","scope":"pos"},"checkout":{"combo":"F9","scope":"pos"},
    "cardPay":{"combo":"F10","scope":"pos"},"printLast":{"combo":"F12","scope":"pos"}}'::jsonb
$$;

-- "ctrl+shift+k" -> "Ctrl+Shift+K" (modifier order Ctrl, Shift, Alt; KeyL -> L)
create or replace function bp_combo_norm(c text) returns text language plpgsql immutable as $$
declare parts text[]; key text; ctrl boolean := false; shift boolean := false; alt boolean := false; p text; n int;
begin
  c := trim(coalesce(c, ''));
  if c = '' then perform bp_raise('INVALID_INPUT'); end if;
  if c = '+' then return '+'; end if;
  parts := string_to_array(c, '+'); n := array_length(parts, 1);
  if parts[n] = '' and n >= 3 and parts[n - 1] = '' then key := '+'; parts := parts[1:n - 2];
  else key := trim(parts[n]); parts := parts[1:n - 1]; end if;
  foreach p in array coalesce(parts, '{}') loop
    case lower(trim(p))
      when 'ctrl', 'control', 'cmd', 'meta', 'command' then ctrl := true;
      when 'shift' then shift := true;
      when 'alt', 'option' then alt := true;
      else perform bp_raise('INVALID_INPUT');
    end case;
  end loop;
  if key = '' then perform bp_raise('INVALID_INPUT'); end if;
  if key ~ '^Key[A-Z]$' then key := substr(key, 4);
  elsif key ~ '^Digit[0-9]$' then key := substr(key, 6);
  elsif lower(key) in ('esc', 'escape') then key := 'Esc';
  elsif key ~* '^f([1-9]|1[0-9]|2[0-4])$' then key := upper(key);
  elsif key = '؟' then key := '?';
  elsif length(key) = 1 then key := upper(key);
  else key := upper(left(key, 1)) || substr(key, 2);
  end if;
  return concat_ws('+', case when ctrl then 'Ctrl' end, case when shift then 'Shift' end, case when alt then 'Alt' end, key);
end $$;

create or replace function bp_prefs_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); p jsonb;
begin
  p := coalesce((select prefs from user_prefs where id = auth.uid() and deleted_at is null), '{}');
  return jsonb_build_object('shortcuts', coalesce(p->'shortcuts', '{}')) || case when p ? 'lang' then jsonb_build_object('lang', p->'lang') else '{}' end;
end $$;

create or replace function bp_prefs_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); cur jsonb; defs jsonb := bp_shortcut_defaults(); k text; v jsonb; nc text; ov jsonb := '{}';
  reserved constant text[] := array['Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+Y','Ctrl+A','Ctrl+P','Ctrl+R','F5','F11','Alt+F4','Ctrl+W','Tab','Enter'];
begin
  cur := coalesce((select prefs from user_prefs where id = auth.uid() and deleted_at is null), '{}');
  if a ? 'shortcuts' then
    if jsonb_typeof(a->'shortcuts') not in ('object', 'null') then perform bp_raise('INVALID_INPUT'); end if;
    for k, v in select * from jsonb_each(coalesce(nullif(a->'shortcuts', 'null'::jsonb), '{}')) loop
      if not defs ? k or jsonb_typeof(v) = 'null' or trim(coalesce(v #>> '{}', '')) = '' then continue; end if; -- unknown / back to default
      nc := bp_combo_norm(v #>> '{}');
      if nc = any(reserved) then perform bp_raise('SHORTCUT_RESERVED'); end if;
      if nc <> defs->k->>'combo' then ov := ov || jsonb_build_object(k, nc); end if;
    end loop;
    if exists (with eff as (select d.key, coalesce(ov->>d.key, d.value->>'combo') combo, d.value->>'scope' scope from jsonb_each(defs) d)
               select 1 from eff x join eff y on x.combo = y.combo and x.key < y.key
                where x.scope = y.scope or x.scope <> y.scope) then
      perform bp_raise('SHORTCUT_CONFLICT');
    end if;
    cur := cur || jsonb_build_object('shortcuts', ov);
  end if;
  if a ? 'lang' then
    if a->>'lang' in ('ar', 'en') then cur := cur || jsonb_build_object('lang', a->>'lang');
    elsif jsonb_typeof(a->'lang') = 'null' then cur := cur - 'lang';
    else perform bp_raise('INVALID_INPUT'); end if;
  end if;
  insert into user_prefs(id, prefs) values (auth.uid(), cur)
  on conflict (id) do update set prefs = excluded.prefs, updated_at = now(), deleted_at = null;
  perform bp_log('prefs.update', 'settings', 'prefs', auth.uid()::text, null,
                 jsonb_strip_nulls(jsonb_build_object('shortcuts', cur->'shortcuts', 'lang', cur->'lang')));
  return bp_prefs_get();
end $$;

-- ============================================================================ staff access and PINs (spec 4.2)
create or replace function bp_staff_row(uid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('user_id', sa.id, 'display_name', sa.display_name, 'username', sa.username, 'email', sa.email, 'role', sa.role,
    'active', sa.active = 1, 'preset', sa.preset, 'perms', sa.perms, 'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
    'last_sign_in_at', u.last_sign_in_at, 'can_expenses', p.can_expenses, 'can_purchase', p.can_purchase, 'created_at', p.created_at)
  from staff_access sa left join profiles p on p.user_id = sa.id left join auth.users u on u.id = sa.id where sa.id = uid
$$;

create or replace function bp_access_write(p_target uuid, p_preset text, p_perms jsonb, p_phone jsonb) returns staff_access
language plpgsql security definer set search_path = public as $$
declare t staff_access; pr text := nullif(trim(coalesce(p_preset, '')), ''); pm jsonb; ph text;
begin
  select * into t from staff_access where id = p_target and deleted_at is null for update;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if p_phone is not null then
    ph := nullif(trim(coalesce(p_phone #>> '{}', '')), '');
    if ph is not null and ph !~ '^\\+?[0-9 ]{5,20}$' then perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if t.role <> 'staff' then
    -- owner rows: only the phone (and name / PIN elsewhere); device accounts: nothing
    if t.role = 'device' or (pr is not null and pr <> 'owner') or (p_perms is not null and jsonb_typeof(p_perms) <> 'null') then
      perform bp_raise('CANNOT_CHANGE_OWNER');
    end if;
    update staff_access set phone = case when p_phone is not null then ph else phone end, updated_at = now() where id = t.id returning * into t;
    return t;
  end if;
  if pr in ('cashier', 'supervisor', 'accountant') then pm := bp_perm_preset(pr);
  elsif pr = 'custom' then
    if p_perms is null or jsonb_typeof(p_perms) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
    pm := bp_perms_normalize(p_perms);
  else perform bp_raise('INVALID_PERMS');
  end if;
  update staff_access set preset = pr, perms = pm, phone = case when p_phone is not null then ph else phone end, updated_at = now()
   where id = t.id returning * into t;
  return t;
end $$;

create or replace function bp_pin_write(p_target uuid, p_pin text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare pin text := nullif(trim(coalesce(p_pin, '')), '');
begin
  if pin is not null and pin !~ '^\\d{4,6}$' then perform bp_raise('PIN_FORMAT'); end if;
  update staff_access set pin_hash = case when pin is null then null else extensions.crypt(pin, extensions.gen_salt('bf', 10)) end,
         pin_set_at = case when pin is null then null else now() end, updated_at = now()
   where id = p_target and deleted_at is null;
  if not found then perform bp_raise('NOT_FOUND'); end if;
  return pin is not null;
end $$;

create or replace function bp_staff_save_access(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); b staff_access; t staff_access; d jsonb;
begin
  perform bp_require(array['owner']);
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
  perform bp_require(array['owner']);
  select * into t from staff_access where id = uid and deleted_at is null;
  if t.id is null then perform bp_raise('NOT_FOUND'); end if;
  if t.role = 'device' or (t.role = 'owner' and t.id <> auth.uid()) then perform bp_raise('CANNOT_CHANGE_OWNER'); end if;
  has := bp_pin_write(uid, a->>'pin');
  perform bp_log('staff.pin', 'settings', 'staff', uid::text, t.display_name, jsonb_build_object('has_pin', has));
  return jsonb_build_object('has_pin', has);
end $$;

create or replace function bp_auth_set_my_pin(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); has boolean;
begin
  has := bp_pin_write(auth.uid(), a->>'pin');
  perform bp_log('staff.pin', 'settings', 'staff', auth.uid()::text, (select display_name from profiles where user_id = auth.uid()),
                 jsonb_build_object('has_pin', has, 'self', true));
  return jsonb_build_object('has_pin', has);
end $$;

-- service role only (manage-staff \`create\` with access fields): no caller check, never granted to users
create or replace function bp_staff_apply_access(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); cur staff_access;
begin
  if uid is null then perform bp_raise('INVALID_INPUT'); end if;
  select * into cur from staff_access where id = uid;
  if cur.id is null then perform bp_raise('NOT_FOUND'); end if;
  if nullif(a->>'preset', '') is not null then
    perform bp_access_write(uid, a->>'preset', a->'perms', case when a ? 'phone' then coalesce(a->'phone', 'null'::jsonb) end);
  elsif a ? 'phone' then
    -- phone only: keep preset and perms (owner rows take the phone alone)
    perform bp_access_write(uid, case when cur.role = 'staff' then cur.preset end,
                            case when cur.role = 'staff' then cur.perms end, coalesce(a->'phone', 'null'::jsonb));
  end if;
  if nullif(a->>'pin', '') is not null then perform bp_pin_write(uid, a->>'pin'); end if;
  return bp_staff_row(uid);
end $$;

-- ============================================================================ settings (spec 2.6)
create or replace function bp_setting_check(k text, v text) returns text language plpgsql immutable as $$
declare j jsonb;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules') then
    if v is null or length(v) > 8000 then perform bp_raise('TEMPLATE_INVALID'); end if;
    begin j := v::jsonb; exception when others then perform bp_raise('TEMPLATE_INVALID'); end;
    if jsonb_typeof(j) <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_template' then -- ZATCA: the QR code is always printed
      j := j || jsonb_build_object('show', (case when jsonb_typeof(j->'show') = 'object' then j->'show' else '{}' end) || '{"qr":true}');
    end if;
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

create or replace function bp_settings_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb := jsonb_build_object(
  'shop_name_ar','بورد فون للاتصالات','shop_name_en','Board Phone','vat_number','','cr_number','','phone','',
  'address','','receipt_footer','شكراً لزيارتكم','vat_rate','15','receipt_width','80') || bp_settings_defaults();
begin
  perform bp_require(array['owner','staff','device']);
  select res || coalesce(jsonb_object_agg(key, value), '{}') into res from settings;
  return res || jsonb_build_object('next_invoice_no', (select 'W-' || next_no from invoice_counters where device_code = 'W'),
                                    'role', bp_role(),
                                    'can_expenses', (select can_expenses from profiles where user_id = auth.uid()),
                                    'can_purchase', (select can_purchase from profiles where user_id = auth.uid()));
end $$;

create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text; old text; ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}';
  allowed constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width',
                                   'invoice_template','invoice_logo','report_templates','attendance_settings','card_settings','sales_rules'];
begin
  perform bp_require(array['owner','staff']);
  if jsonb_typeof(a) <> 'object' or not exists (select 1 from jsonb_object_keys(a) x where x = any(allowed)) then
    return bp_settings_get(); -- e.g. only the (per-device) language
  end if;
  perform bp_need('settings', 'edit');
  perform set_config('bp.nolog', '1', true);
  for k, v in select * from jsonb_each_text(a) loop
    if not k = any(allowed) then continue; end if;
    v := bp_setting_check(k, v);
    select value into old from settings where key = k;
    if found and old is not distinct from v then continue; end if;
    insert into settings(key, value, updated_at) values (k, v, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
    ch := ch || k;
    b := b || jsonb_build_object(k, case when k = 'invoice_logo' and coalesce(old, '') <> '' then '[logo]' else old end);
    af := af || jsonb_build_object(k, case when k = 'invoice_logo' and coalesce(v, '') <> '' then '[logo]' else v end);
  end loop;
  perform set_config('bp.nolog', '', true);
  if array_length(ch, 1) > 0 then
    perform bp_log('settings.update', 'settings', 'settings', null, array_to_string(ch, ', '), jsonb_build_object('before', b, 'after', af));
  end if;
  return bp_settings_get();
end $$;

-- ============================================================================ existing channels: permissions (spec 4.9)
create or replace function bp_categories_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := nullif(a->>'id','')::uuid;
begin
  perform bp_need('products', 'edit');
  if coalesce(a->>'name_ar','') = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if cid is not null then
    update categories set name_ar = a->>'name_ar', name_en = coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      color = coalesce(nullif(a->>'color',''), '#2F55D4'), updated_at = now() where id = cid;
  else
    cid := gen_random_uuid();
    insert into categories(id,name_ar,name_en,color,sort) values (cid, a->>'name_ar', coalesce(nullif(a->>'name_en',''), a->>'name_ar'),
      coalesce(nullif(a->>'color',''), '#2F55D4'), (select coalesce(max(sort),0)+1 from categories));
  end if;
  return to_jsonb(cid);
end $$;

create or replace function bp_need_catalogue() returns text language plpgsql stable security definer set search_path = public as $$
begin
  if not (bp_can('products', 'view') or bp_can('pos', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  return bp_role();
end $$;

create or replace function bp_products_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need_catalogue(); sc boolean := bp_see_cost();
  s text := trim(coalesce(a->>'search','')); cat text := coalesce(a->>'categoryId','');
  inc boolean := coalesce((a->>'includeInactive')::boolean, false);
begin
  return coalesce((select jsonb_agg(bp_product_json(p, c, sc) order by p.name)
    from products p left join categories c on c.id = p.category_id
    where p.deleted_at is null and (inc or p.active = 1)
      and (cat = '' or p.category_id::text = cat)
      and (s = '' or p.name ilike '%' || s || '%' or p.barcode = s)), '[]');
end $$;

create or replace function bp_products_by_barcode(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need_catalogue(); code text := trim(a #>> '{}');
begin
  return (select bp_product_json(p, c, bp_see_cost()) from products p left join categories c on c.id = p.category_id
          where p.barcode = code and p.deleted_at is null and p.active = 1 limit 1);
end $$;

create or replace function bp_products_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := nullif(a->>'id','')::uuid; bc text := nullif(trim(coalesce(a->>'barcode','')),'');
  v_price bigint := round((a->>'price')::numeric); stk int := coalesce(round((a->>'stock')::numeric),0)::int;
begin
  perform bp_need('products', case when pid is null then 'add' else 'edit' end);
  if nullif(trim(coalesce(a->>'reason', '')), '') is not null then perform set_config('bp.reason', left(trim(a->>'reason'), 300), true); end if;
  if trim(coalesce(a->>'name','')) = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if v_price is null or v_price < 0 then perform bp_raise('INVALID_PRICE'); end if;
  if bc is not null and exists (select 1 from products where barcode = bc and deleted_at is null and id is distinct from pid) then
    perform bp_raise('BARCODE_EXISTS'); end if;
  if pid is not null then
    update products set name = trim(a->>'name'), category_id = nullif(a->>'category_id','')::uuid, barcode = bc, price = v_price,
      cost = case when bp_see_cost() then coalesce(round((a->>'cost')::numeric),0) else cost end,
      track_stock = case when (a->>'track_stock')::boolean then 1 else 0 end,
      low_stock = coalesce(round((a->>'low_stock')::numeric),3), active = case when (a->>'active') = 'false' then 0 else 1 end,
      updated_at = now() where id = pid;
  else
    pid := gen_random_uuid();
    insert into products(id,name,category_id,barcode,price,cost,track_stock,stock,low_stock,active)
    values (pid, trim(a->>'name'), nullif(a->>'category_id','')::uuid, bc, v_price, coalesce(round((a->>'cost')::numeric),0),
      case when (a->>'track_stock')::boolean then 1 else 0 end, 0, coalesce(round((a->>'low_stock')::numeric),3),
      case when (a->>'active') = 'false' then 0 else 1 end);
    if stk <> 0 then insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, stk, 'opening'); end if;
  end if;
  perform set_config('bp.reason', '', true);
  return to_jsonb(pid);
end $$;

create or replace function bp_products_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform bp_need('products', 'delete');
  update products set deleted_at = now(), updated_at = now() where id = (a #>> '{}')::uuid and deleted_at is null;
  return 'true';
end $$;

create or replace function bp_products_adjust_stock(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := (a->>'productId')::uuid; q int := round((a->>'change')::numeric); reason text := coalesce(a->>'reason','adjust');
  p products; ucost bigint := round(nullif(a->>'unitCost','')::numeric); cat uuid; amt bigint;
begin
  perform bp_need('products', 'edit');
  if q is null or q = 0 then perform bp_raise('INVALID_QTY'); end if;
  select * into p from products where id = pid;
  if p.id is null then perform bp_raise('NOT_FOUND'); end if;
  insert into stock_moves(id,product_id,change,reason) values (gen_random_uuid(), pid, q, reason);
  if reason = 'purchase' and ucost is not null then update products set cost = ucost, updated_at = now() where id = pid; end if;
  if coalesce((a->>'recordExpense')::boolean,false) and reason = 'purchase' and q > 0 then
    select id into cat from expense_categories where kind = 'stock' and deleted_at is null limit 1;
    amt := coalesce(ucost, p.cost) * q;
    if cat is not null and amt > 0 then
      insert into expenses(id,category_id,amount,description,payment_method,spent_at,created_by)
      values (gen_random_uuid(), cat, amt, p.name || ' × ' || q, coalesce(a->>'paymentMethod','cash'), bp_now_local(), auth.uid());
    end if;
  end if;
  perform bp_log('stock.adjust', 'stock', 'product', pid::text, p.name,
                 jsonb_build_object('change', q, 'reason', reason, 'before', jsonb_build_object('stock', p.stock), 'after', jsonb_build_object('stock', p.stock + q)));
  return 'true';
end $$;

create or replace function bp_expense_categories_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cid uuid := nullif(a->>'id','')::uuid; k text := case when a->>'kind' in ('fixed','variable','stock') then a->>'kind' else 'variable' end;
begin
  perform bp_need('expenses', 'edit');
  if coalesce(a->>'name_ar','') = '' then perform bp_raise('NAME_REQUIRED'); end if;
  if cid is not null then
    update expense_categories set name_ar = a->>'name_ar', name_en = coalesce(nullif(a->>'name_en',''), a->>'name_ar'), kind = k,
      color = coalesce(nullif(a->>'color',''), '#6B7088'), updated_at = now() where id = cid;
  else
    cid := gen_random_uuid();
    insert into expense_categories(id,name_ar,name_en,kind,color) values (cid, a->>'name_ar', coalesce(nullif(a->>'name_en',''), a->>'name_ar'), k,
      coalesce(nullif(a->>'color',''), '#6B7088'));
  end if;
  return to_jsonb(cid);
end $$;

create or replace function bp_expenses_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('expenses', 'view');
  f text := coalesce(a->>'from',''); t text := coalesce(a->>'to',''); cat text := coalesce(a->>'categoryId',''); q text := trim(coalesce(a->>'search',''));
begin
  return coalesce((select jsonb_agg(x order by x->>'spent_at' desc) from (
    select (to_jsonb(e) - 'sync_xid') || jsonb_build_object('cat_ar', c.name_ar, 'cat_en', c.name_en, 'cat_kind', c.kind, 'cat_color', c.color) as x
    from expenses e join expense_categories c on c.id = e.category_id
    where e.deleted_at is null
      and (r = 'owner' or e.created_by = auth.uid())
      and (f = '' or e.spent_at >= f) and (t = '' or e.spent_at < bp_add_days(t, 1))
      and (cat = '' or e.category_id::text = cat)
      and (q = '' or e.description ilike '%' || q || '%')
    order by e.spent_at desc limit 1000) z), '[]');
end $$;

-- as 0007 (staff attachment paths), with expenses.add / expenses.edit; staff edit only their own rows
create or replace function bp_expenses_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); eid uuid := nullif(a->>'id','')::uuid;
  amt bigint := round((a->>'amount')::numeric); spent text; att text := nullif(a->>'attachment','');
begin
  -- new rows: expenses.add; changes: expenses.edit, or the author with expenses.add (1.2 staff could edit their own rows)
  if eid is null or not (bp_can('expenses', 'edit')
                         or (bp_can('expenses', 'add') and exists (select 1 from expenses where id = eid and created_by = auth.uid()))) then
    perform bp_need('expenses', case when eid is null then 'add' else 'edit' end);
  end if;
  if nullif(trim(coalesce(a->>'reason', '')), '') is not null then perform set_config('bp.reason', left(trim(a->>'reason'), 300), true); end if;
  if amt is null or amt <= 0 then perform bp_raise('INVALID_AMOUNT'); end if;
  if nullif(a->>'category_id','') is null then perform bp_raise('CATEGORY_REQUIRED'); end if;
  if coalesce(a->>'payment_method','') not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  spent := case when coalesce(a->>'date','') <> '' then (a->>'date') || ' ' || substr(bp_now_local(), 12) else bp_now_local() end;
  if eid is not null then
    if r = 'staff' and not exists (select 1 from expenses where id = eid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  else
    eid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
  end if;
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
  perform set_config('bp.reason', '', true);
  return to_jsonb(eid);
end $$;

create or replace function bp_expenses_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_need('expenses', 'delete'); eid uuid := (a #>> '{}')::uuid;
begin
  if r <> 'owner' and not exists (select 1 from expenses where id = eid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  update expenses set deleted_at = now(), updated_at = now() where id = eid and deleted_at is null;
  return 'true';
end $$;

-- purchases: create = purchases.add (bp_can_purchase, used by 0009's bp_purchases_create), view, edit (photos), delete (void)
create or replace function bp_can_purchase() returns text language plpgsql stable security definer set search_path = public as
$$ begin return bp_need('purchases', 'add'); end $$;

create or replace function bp_purchases_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('purchases', 'view');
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
declare r text := bp_need('purchases', 'view'); pid uuid := (a #>> '{}')::uuid;
begin
  if r <> 'owner' and not exists (select 1 from purchases where id = pid and created_by = auth.uid()) then perform bp_raise('FORBIDDEN'); end if;
  return bp_purchase_json(pid);
end $$;

-- photos: purchases.edit, or the person who entered the invoice (as in 1.2)
create or replace function bp_purchases_add_photo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_role(); pid uuid := (a->>'id')::uuid; ph text := a->>'photo';
  own boolean := exists (select 1 from purchases where id = pid and created_by = auth.uid());
begin
  if not (bp_can('purchases', 'edit') or (own and bp_can('purchases', 'add'))) then perform bp_raise('FORBIDDEN'); end if;
  if ph is null or ph not like 'sb:purchases/' || pid::text || '/%' then perform bp_raise('INVALID_PHOTO'); end if;
  if r <> 'owner' and not own then perform bp_raise('FORBIDDEN'); end if;
  update purchases set photos = photos || to_jsonb(ph), updated_at = now() where id = pid and not photos ? ph;
  return bp_purchase_json(pid);
end $$;

create or replace function bp_purchases_void(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare pid uuid := (a #>> '{}')::uuid; p purchases; i purchase_items;
begin
  perform bp_need('purchases', 'delete');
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
  perform bp_need('purchases', 'view');
  return coalesce((select jsonb_agg(s order by n desc, s) from (
    select supplier s, count(*) n from purchases where supplier is not null and deleted_at is null group by supplier limit 200) z), '[]');
end $$;

-- product by code for the purchase screen: catalogue viewers; the cost only with see_cost or for people who
-- enter purchase invoices (they type costs and see them on their invoices anyway)
create or replace function bp_purchases_lookup(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare code text := trim(a #>> '{}'); buyer boolean := bp_can('purchases', 'add');
begin
  if not (buyer or bp_can('products', 'view') or bp_can('pos', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  return (select bp_product_json(p, c, buyer or bp_see_cost()) from products p left join categories c on c.id = p.category_id
          where (p.barcode = code or p.id::text = code) and p.deleted_at is null order by p.active desc limit 1);
end $$;

-- notes: view / add; others' shared notes need edit / delete; own notes always
create or replace function bp_notes_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('notes', 'view'); flt text := coalesce(a->>'filter','all');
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
    if n.created_by is distinct from auth.uid() then perform bp_need('notes', 'edit'); end if;
    update notes set title = nullif(trim(a->>'title'),''), body = nullif(trim(a->>'body'),''), color = col,
      pinned = case when (a->>'pinned')::boolean then 1 else 0 end, done = case when (a->>'done')::boolean then 1 else 0 end,
      remind_at = rem, sale_id = nullif(a->>'sale_id','')::uuid,
      visibility = case when n.created_by = auth.uid() then vis else n.visibility end, updated_at = now()
    where id = nid
    returning * into n;
  else
    perform bp_need('notes', 'add');
    nid := coalesce(nullif(a->>'new_id','')::uuid, gen_random_uuid());
    insert into notes(id, title, body, color, pinned, done, remind_at, sale_id, visibility, created_by, created_by_name)
    values (nid, nullif(trim(a->>'title'),''), nullif(trim(a->>'body'),''), col,
      case when (a->>'pinned')::boolean then 1 else 0 end, case when (a->>'done')::boolean then 1 else 0 end,
      rem, nullif(a->>'sale_id','')::uuid, vis, auth.uid(), (select display_name from profiles where user_id = auth.uid()))
    on conflict (id) do nothing
    returning * into n;
    if n.id is null then
      select * into n from notes where id = nid and created_by = auth.uid() and deleted_at is null;
      if n.id is null then perform bp_raise('FORBIDDEN'); end if;
    end if;
  end if;
  return to_jsonb(n) - 'sync_xid';
end $$;

create or replace function bp_notes_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); nid uuid := (a #>> '{}')::uuid; can_others boolean := bp_can('notes', 'delete');
begin
  update notes set deleted_at = now(), updated_at = now()
   where id = nid and deleted_at is null and (created_by = auth.uid() or (can_others and visibility = 'all'));
  if not found then perform bp_raise('FORBIDDEN'); end if;
  return 'true';
end $$;

-- ============================================================================ reports with returns (spec 6)
create or replace function bp_range_totals(f text, t text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare rs record; re record; ad record; ac record; v_sales bigint; v_vat bigint; v_cogs bigint; net_sales bigint; gross bigint;
begin
  select coalesce(sum(total),0) sales, coalesce(sum(vat),0) vat, coalesce(sum(cost_total),0) cogs, coalesce(sum(discount),0) discount, count(*) cnt
    into rs from sales where status = 'paid' and deleted_at is null and sold_at >= f and sold_at < bp_add_days(t, 1);
  select coalesce(sum(d.total) filter (where d.doc_type = 'CN'), 0) cn_total, coalesce(sum(d.total) filter (where d.doc_type = 'DN'), 0) dn_total,
         coalesce(sum(d.vat) filter (where d.doc_type = 'CN'), 0) cn_vat, coalesce(sum(d.vat) filter (where d.doc_type = 'DN'), 0) dn_vat,
         coalesce(sum(d.total) filter (where d.doc_type = 'CN' and d.purpose = 'return'), 0) returns,
         count(*) filter (where d.doc_type = 'CN' and d.purpose = 'return') returns_count
    into ad from adjustments d join sales s on s.id = d.sale_id
   where d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid' and d.issued_at >= f and d.issued_at < bp_add_days(t, 1);
  select coalesce(sum(i.cost * i.qty) filter (where d.doc_type = 'CN' and i.restock in ('stock','none')), 0) cn_cost,
         coalesce(sum(i.cost * i.qty) filter (where d.doc_type = 'DN'), 0) dn_cost,
         coalesce(sum(i.cost * i.qty) filter (where d.doc_type = 'CN' and i.restock = 'damaged'), 0) damaged
    into ac from adjustment_items i join adjustments d on d.id = i.adjustment_id join sales s on s.id = d.sale_id
   where i.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
     and d.issued_at >= f and d.issued_at < bp_add_days(t, 1);
  select coalesce(sum(case when c.kind <> 'stock' then e.amount end),0) opex,
         coalesce(sum(case when c.kind = 'stock' then e.amount end),0) stock,
         coalesce(sum(case when c.kind = 'fixed' then e.amount end),0) fixed,
         coalesce(sum(case when c.kind = 'variable' then e.amount end),0) variable,
         coalesce(sum(e.amount),0) total
    into re from expenses e join expense_categories c on c.id = e.category_id
    where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1);
  v_sales := rs.sales - ad.cn_total + ad.dn_total; v_vat := rs.vat - ad.cn_vat + ad.dn_vat; v_cogs := rs.cogs - ac.cn_cost + ac.dn_cost;
  net_sales := v_sales - v_vat; gross := net_sales - v_cogs;
  return jsonb_build_object('sales', v_sales, 'vat', v_vat, 'netSales', net_sales, 'cogs', v_cogs, 'discount', rs.discount, 'count', rs.cnt,
    'gross', gross, 'opex', re.opex, 'fixed', re.fixed, 'variable', re.variable, 'stockPurchases', re.stock, 'expensesTotal', re.total,
    'net', gross - re.opex, 'returns', ad.returns, 'returnsCount', ad.returns_count, 'damagedCost', ac.damaged);
end $$;

-- without see_cost the cost / profit fields are null
create or replace function bp_hide_cost(x jsonb, show boolean) returns jsonb language sql immutable as $$
  select case when show or x is null then x
              else x || jsonb_build_object('cogs', null, 'gross', null, 'net', null, 'damagedCost', null) end
$$;

create or replace function bp_by_payment(f text, t text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('payment_method', m, 'total', tot, 'count', cnt) order by m), '[]') from (
    select m, sum(amt)::bigint tot, sum(c)::int cnt from (
      select payment_method m, total - credit_applied amt, 1 c from sales
       where status = 'paid' and deleted_at is null and sold_at >= f and sold_at < bp_add_days(t, 1)
      union all
      select d.method, case when d.doc_type = 'CN' then -d.paid else d.paid end, 0 from adjustments d join sales s on s.id = d.sale_id
       where d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid' and d.issued_at >= f and d.issued_at < bp_add_days(t, 1)
    ) u where m in ('cash','card','transfer') group by m) z
$$;

create or replace function bp_by_terminal(f text, t text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('terminal', k, 'count', cnt, 'total', tot) order by tot desc), '[]') from (
    -- what was charged on the terminal: the store-credit part of a sale is not card money (as on the PC)
    select coalesce(nullif(card_terminal, ''), 'manual') k, count(*)::int cnt, sum(total - coalesce(credit_applied, 0))::bigint tot from sales
     where status = 'paid' and deleted_at is null and payment_method = 'card' and sold_at >= f and sold_at < bp_add_days(t, 1)
     group by 1) z
$$;

create or replace function bp_top_products(f text, t text, show boolean) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x order by (x->>'revenue')::bigint desc), '[]') from (
    select jsonb_build_object('name', min(name), 'qty', sum(qty), 'revenue', sum(rev), 'profit', case when show then sum(prof) end) x from (
      select coalesce(i.product_id::text, i.name) k, i.name, i.qty, i.line_total rev, i.line_total - i.cost * i.qty prof
        from sale_items i join sales s on s.id = i.sale_id
       where s.status = 'paid' and s.sold_at >= f and s.sold_at < bp_add_days(t, 1)
      union all
      select coalesce(ai.product_id::text, ai.name), ai.name,
             case when d.doc_type = 'CN' then -ai.qty else ai.qty end,
             case when d.doc_type = 'CN' then -ai.line_total else ai.line_total end,
             case when d.doc_type = 'CN' then -(ai.line_total - case when ai.restock in ('stock','none') then ai.cost * ai.qty else 0 end)
                  else ai.line_total - ai.cost * ai.qty end
        from adjustment_items ai join adjustments d on d.id = ai.adjustment_id join sales s on s.id = d.sale_id
       where ai.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
         and d.issued_at >= f and d.issued_at < bp_add_days(t, 1)
    ) u group by k order by sum(rev) desc limit 10) z
$$;

create or replace function bp_dashboard_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost(); today text := bp_today(); yest text; ms text; pme text; pms text; dom int; psd text;
  t jsonb; y jsonb; m jsonb; pm jsonb; week jsonb := '[]'; d text; rr jsonb; i int;
begin
  yest := bp_add_days(today, -1); ms := left(today, 8) || '01'; pme := bp_add_days(ms, -1); pms := left(pme, 8) || '01';
  dom := substr(today, 9)::int; psd := bp_add_days(pms, least(dom, substr(pme, 9)::int) - 1);
  t := bp_range_totals(today, today); y := bp_range_totals(yest, yest); m := bp_range_totals(ms, today); pm := bp_range_totals(pms, psd);
  for i in reverse 6..0 loop
    d := bp_add_days(today, -i); rr := bp_range_totals(d, d);
    week := week || jsonb_build_object('date', d, 'sales', rr->'sales', 'expenses', rr->'expensesTotal');
  end loop;
  return jsonb_build_object('today', bp_hide_cost(t, sc), 'yesterday', bp_hide_cost(y, sc), 'month', bp_hide_cost(m, sc),
    'change', jsonb_build_object('sales', bp_pct((t->>'sales')::bigint, (y->>'sales')::bigint),
                                 'expenses', bp_pct((t->>'expensesTotal')::bigint, (y->>'expensesTotal')::bigint),
                                 'net', case when sc then bp_pct((m->>'net')::bigint, (pm->>'net')::bigint) else 'null'::jsonb end),
    'week', week,
    'byCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', coalesce(c.name_ar,'أخرى'), 'name_en', coalesce(c.name_en,'Other'), 'color', coalesce(c.color,'#6B7088'),
                                  'total', sum(i.line_total)) x
        from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id left join categories c on c.id = p.category_id
        where s.status = 'paid' and s.sold_at >= ms group by c.id, c.name_ar, c.name_en, c.color) z), '[]'),
    'byTerminal', bp_by_terminal(today, today),
    'recentSales', case when bp_can('sales', 'view') then
        bp_sales_rows('', '', '', '', null, case when r <> 'owner' and bp_lim_bool('own_sales_only') then auth.uid() end, sc, 6) else '[]'::jsonb end,
    'recentExpenses', case when bp_can('expenses', 'view') then coalesce((select jsonb_agg(x order by x->>'spent_at' desc) from (
        select (to_jsonb(e) - 'sync_xid') || jsonb_build_object('cat_ar', c.name_ar, 'cat_en', c.name_en, 'cat_kind', c.kind, 'cat_color', c.color) x
          from expenses e join expense_categories c on c.id = e.category_id
         where e.deleted_at is null and (r = 'owner' or e.created_by = auth.uid()) order by e.spent_at desc limit 5) z), '[]') else '[]'::jsonb end,
    'lowStock', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'stock', stock, 'low_stock', low_stock) order by stock)
        from (select * from products where deleted_at is null and active = 1 and track_stock = 1 and stock <= low_stock order by stock limit 20) lp), '[]'));
end $$;

create or replace function bp_reports_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost();
  f text := a->>'from'; t text := a->>'to'; days int; series jsonb := '[]'; d text; rr jsonb; st text; nx text; aa text; bb text;
begin
  if f is null or t is null then perform bp_raise('RANGE_REQUIRED'); end if;
  days := (t::date - f::date) + 1;
  if days <= 62 then
    d := f;
    while d <= t loop
      rr := bp_range_totals(d, d);
      series := series || jsonb_build_object('label', d, 'sales', rr->'sales', 'expenses', rr->'expensesTotal', 'net', case when sc then rr->'net' end);
      d := bp_add_days(d, 1);
    end loop;
  else
    st := left(f, 8) || '01';
    while st <= t loop
      nx := to_char(st::date + interval '1 month', 'YYYY-MM-DD');
      aa := greatest(st, f); bb := least(bp_add_days(nx, -1), t);
      rr := bp_range_totals(aa, bb);
      series := series || jsonb_build_object('label', left(st, 7), 'sales', rr->'sales', 'expenses', rr->'expensesTotal', 'net', case when sc then rr->'net' end);
      st := nx;
    end loop;
  end if;
  return jsonb_build_object('from', f, 'to', t, 'totals', bp_hide_cost(bp_range_totals(f, t), sc), 'series', series,
    'topProducts', bp_top_products(f, t, sc),
    'expensesByCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', c.name_ar, 'name_en', c.name_en, 'kind', c.kind, 'color', c.color, 'total', sum(e.amount), 'count', count(*)) x
        from expenses e join expense_categories c on c.id = e.category_id
        where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1) group by c.id) z), '[]'),
    'byPayment', bp_by_payment(f, t),
    'byTerminal', bp_by_terminal(f, t),
    'salesByCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', coalesce(c.name_ar,'أخرى'), 'name_en', coalesce(c.name_en,'Other'), 'color', coalesce(c.color,'#6B7088'),
                                  'total', sum(i.line_total)) x
        from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id left join categories c on c.id = p.category_id
        where s.status = 'paid' and s.sold_at >= f and s.sold_at < bp_add_days(t, 1) group by c.id, c.name_ar, c.name_en, c.color) z), '[]'));
end $$;

-- ============================================================================ me
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 10,
           'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
           'preset', coalesce(sa.preset, case when p.role = 'owner' then 'owner' else 'custom' end),
           'has_pin', sa.pin_hash is not null, 'phone', sa.phone)
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p left join staff_access sa on sa.id = p.user_id where p.user_id = auth.uid() and p.active
$$;

-- ============================================================================ import (spec 4.8)
-- {"date":"YYYY-MM-DD","amount":<halalas>,"category_id":"<uuid>","description":<text|null>,"payment_method":"cash"}
-- exactly as JavaScript's JSON.stringify writes it; the PC hashes the same text (sha1, hex) so both sides
-- give an imported expense the same id
-- trim as JavaScript's String.prototype.trim does (every Unicode space, NBSP, BOM), so an imported cell gives
-- the same text, and the same id, on the PC and here
create or replace function bp_utrim(v text) returns text language sql immutable as $$
  select regexp_replace(v, '^[\\t\\n\\v\\f\\r    - \u2028\u2029  　\uFEFF]+|[\\t\\n\\v\\f\\r    - \u2028\u2029  　\uFEFF]+$', '', 'g') $$;

create or replace function bp_import_expense_key(d text, amt bigint, cid uuid, descr text, pm text) returns text
language sql immutable as $$
  select '{"date":' || to_json(d)::text || ',"amount":' || amt::text || ',"category_id":' || to_json(cid::text)::text
      || ',"description":' || coalesce(to_json(descr)::text, 'null') || ',"payment_method":' || to_json(pm)::text || '}'
$$;

create or replace function bp_import_expense_id(d text, amt bigint, cid uuid, descr text, pm text) returns uuid
language sql immutable set search_path = public, extensions as $$
  select bp_uuid5('import-expense:' || encode(extensions.digest(bp_import_expense_key(d, amt, cid, descr, pm), 'sha1'), 'hex'))
$$;

-- 'YYYY-MM-DD' or 'DD/MM/YYYY' (also D/M/YYYY, '-' or '.' separators) -> 'YYYY-MM-DD'; null when invalid
create or replace function bp_import_date(v text) returns text language plpgsql immutable as $$
declare s text := translate(bp_utrim(coalesce(v, '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'); m text[]; d date;
begin
  if s ~ '^\\d{4}-\\d{1,2}-\\d{1,2}' then m := regexp_match(s, '^(\\d{4})-(\\d{1,2})-(\\d{1,2})');
    m := array[m[3], m[2], m[1]];
  elsif s ~ '^\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{4}$' then m := regexp_match(s, '^(\\d{1,2})[/.-](\\d{1,2})[/.-](\\d{4})$');
  else return null; end if;
  begin d := make_date(m[3]::int, m[2]::int, m[1]::int); exception when others then return null; end;
  return to_char(d, 'YYYY-MM-DD');
end $$;

create or replace function bp_import_payment(v text) returns text language sql immutable as $$
  select case
    when coalesce(bp_utrim(v), '') = '' then 'cash'
    when lower(bp_utrim(v)) in ('cash','نقد','نقدي','نقداً','نقدا','كاش') then 'cash'
    when lower(bp_utrim(v)) in ('card','شبكة','بطاقة','مدى') then 'card'
    when lower(bp_utrim(v)) in ('transfer','تحويل','تحويل بنكي') then 'transfer'
  end
$$;

-- one products import pass; returns the counts (the caller rolls it back for a dry run)
create or replace function bp_import_products(rows jsonb, may_update boolean, may_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb; i int := 0; created int := 0; updated int := 0; unchanged int := 0; skipped int := 0;
  errs jsonb := '[]'; sample jsonb := '[]'; act text;
  nm text; bc text; catname text; v_price numeric; v_cost numeric; v_qty numeric; v_low numeric; fld text;
  p products; o jsonb; n jsonb; d jsonb; cid uuid; pid uuid; by_bc boolean; target int; diff int;
  seen_bc text[] := '{}'; seen_nm text[] := '{}'; seen_pid uuid[] := '{}'; show_cost boolean := bp_see_cost();
begin
  for r in select e from jsonb_array_elements(rows) e loop
    i := i + 1; act := null;
    nm := nullif(bp_utrim(coalesce(r->>'name', '')), ''); bc := nullif(bp_utrim(coalesce(r->>'barcode', '')), '');
    catname := nullif(bp_utrim(coalesce(r->>'category', '')), '');
    begin
      if nm is null then fld := 'name'; raise exception 'REQUIRED' using errcode = 'P0001'; end if;
      if nullif(bp_utrim(coalesce(r->>'price', '')), '') is null then fld := 'price'; raise exception 'REQUIRED' using errcode = 'P0001'; end if;
      fld := 'price'; v_price := bp_parse_num(r->>'price');
      fld := 'cost'; v_cost := bp_parse_num(r->>'cost');
      fld := 'qty'; v_qty := bp_parse_num(r->>'qty');
      fld := 'low_stock'; v_low := bp_parse_num(r->>'low_stock');
      if v_price < 0 then fld := 'price'; raise exception 'BP_NAN' using errcode = 'P0001'; end if;
      if v_cost < 0 then fld := 'cost'; raise exception 'BP_NAN' using errcode = 'P0001'; end if;
      if v_low < 0 then fld := 'low_stock'; raise exception 'BP_NAN' using errcode = 'P0001'; end if;
      if abs(coalesce(v_qty, 0)) > 1000000 or v_price > 100000000 then fld := case when v_price > 100000000 then 'price' else 'qty' end;
        raise exception 'BP_NAN' using errcode = 'P0001'; end if;
      if bc is not null and bc = any(seen_bc) then fld := 'barcode'; raise exception 'DUPLICATE_IN_FILE' using errcode = 'P0001'; end if;
      if bc is null and lower(nm) = any(seen_nm) then fld := 'name'; raise exception 'DUPLICATE_IN_FILE' using errcode = 'P0001'; end if;
      p := null; by_bc := false;
      if bc is not null then select * into p from products where barcode = bc and deleted_at is null order by created_at, id limit 1; by_bc := p.id is not null; end if;
      if p.id is null then select * into p from products where lower(bp_utrim(name)) = lower(nm) and deleted_at is null order by created_at, id limit 1; end if;
      if p.id is not null and p.id = any(seen_pid) then
        fld := case when by_bc then 'barcode' else 'name' end;
        raise exception '%', case when by_bc then 'BARCODE_EXISTS' else 'DUPLICATE_IN_FILE' end using errcode = 'P0001';
      end if;
    exception when raise_exception then
      skipped := skipped + 1;
      errs := errs || jsonb_build_object('row', i, 'field', fld, 'code', case when sqlerrm = 'BP_NAN' then 'INVALID_NUMBER' else sqlerrm end);
      if jsonb_array_length(sample) < 5 then sample := sample || jsonb_build_object('row', i, 'name', nm, 'barcode', bc, 'action', 'skip'); end if;
      continue;
    end;
    if bc is not null then seen_bc := seen_bc || bc; else seen_nm := seen_nm || lower(nm); end if;
    cid := null;
    if catname is not null then
      select id into cid from categories where deleted_at is null and (lower(bp_utrim(name_ar)) = lower(catname) or lower(bp_utrim(name_en)) = lower(catname))
        order by sort, created_at, id limit 1;
      if cid is null then
        cid := gen_random_uuid();
        insert into categories(id, name_ar, name_en, color, sort)
        values (cid, catname, catname, '#6B7088', coalesce((select max(sort) + 1 from categories), 0));
      end if;
    end if;
    if p.id is null then
      pid := gen_random_uuid();
      insert into products(id, name, category_id, barcode, price, cost, track_stock, stock, low_stock, active)
      values (pid, nm, cid, bc, bp_jsround(v_price * 100), coalesce(bp_jsround(v_cost * 100), 0), 1, 0, coalesce(bp_jsround(v_low), 3)::int, 1);
      if coalesce(bp_jsround(v_qty), 0) <> 0 then
        insert into stock_moves(id, product_id, change, reason) values (gen_random_uuid(), pid, bp_jsround(v_qty)::int, 'import');
      end if;
      created := created + 1; act := 'create'; seen_pid := seen_pid || pid;
    else
      seen_pid := seen_pid || p.id;
      o := to_jsonb(p);
      n := o || jsonb_build_object('name', nm, 'price', bp_jsround(v_price * 100))
             || case when bc is not null then jsonb_build_object('barcode', bc) else '{}' end
             || case when v_cost is not null and show_cost then jsonb_build_object('cost', bp_jsround(v_cost * 100)) else '{}' end
             || case when cid is not null then jsonb_build_object('category_id', cid) else '{}' end
             || case when v_low is not null then jsonb_build_object('low_stock', bp_jsround(v_low)) else '{}' end;
      d := bp_diff(o, n, array['name','price','barcode','cost','category_id','low_stock']);
      target := bp_jsround(v_qty)::int;
      diff := case when target is not null and p.track_stock = 1 then target - p.stock else 0 end;
      if d is null and diff = 0 then
        unchanged := unchanged + 1; act := 'unchanged';
      elsif not may_update then
        skipped := skipped + 1; act := 'skip';
      elsif not may_edit then
        skipped := skipped + 1; act := 'skip';
        errs := errs || jsonb_build_object('row', i, 'field', null, 'code', 'FORBIDDEN');
      else
        if d is not null then
          update products set name = n->>'name', price = (n->>'price')::bigint, barcode = n->>'barcode', cost = (n->>'cost')::bigint,
                 category_id = (n->>'category_id')::uuid, low_stock = (n->>'low_stock')::int, updated_at = now()
           where id = p.id;
          perform bp_log('product.update', 'edit', 'product', p.id::text, nm, d || '{"source":"import"}');
        end if;
        if diff <> 0 then
          insert into stock_moves(id, product_id, change, reason) values (gen_random_uuid(), p.id, diff, 'import');
        end if;
        updated := updated + 1; act := 'update';
      end if;
    end if;
    if jsonb_array_length(sample) < 5 then
      sample := sample || jsonb_strip_nulls(jsonb_build_object('row', i, 'name', nm, 'barcode', bc, 'price', bp_jsround(v_price * 100),
        'cost', case when show_cost then bp_jsround(v_cost * 100) end, 'qty', bp_jsround(v_qty), 'category', catname,
        'low_stock', bp_jsround(v_low), 'action', act));
    end if;
  end loop;
  return jsonb_build_object('created', created, 'updated', updated, 'unchanged', unchanged, 'skipped', skipped, 'errors', errs, 'sample', sample);
end $$;

create or replace function bp_import_expenses(rows jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r jsonb; i int := 0; created int := 0; unchanged int := 0; skipped int := 0; errs jsonb := '[]'; sample jsonb := '[]';
  d text; amt numeric; cid uuid; cat text; descr text; pm text; eid uuid; fld text; seen uuid[] := '{}'; act text;
begin
  for r in select e from jsonb_array_elements(rows) e loop
    i := i + 1;
    cat := nullif(bp_utrim(coalesce(r->>'category', '')), ''); descr := nullif(bp_utrim(coalesce(r->>'description', '')), '');
    begin
      if nullif(bp_utrim(coalesce(r->>'date', '')), '') is null then fld := 'date'; raise exception 'REQUIRED' using errcode = 'P0001'; end if;
      if nullif(bp_utrim(coalesce(r->>'amount', '')), '') is null then fld := 'amount'; raise exception 'REQUIRED' using errcode = 'P0001'; end if;
      if cat is null then fld := 'category'; raise exception 'REQUIRED' using errcode = 'P0001'; end if;
      fld := 'date'; d := bp_import_date(r->>'date');
      if d is null then raise exception 'INVALID_DATE' using errcode = 'P0001'; end if;
      fld := 'amount'; amt := bp_parse_num(r->>'amount');
      if amt <= 0 or amt > 100000000 then raise exception 'BP_NAN' using errcode = 'P0001'; end if;
      fld := 'payment_method'; pm := bp_import_payment(r->>'payment_method');
      if pm is null then raise exception 'INVALID_PAYMENT' using errcode = 'P0001'; end if;
      fld := 'category';
      select id into cid from expense_categories where deleted_at is null
        and (lower(bp_utrim(name_ar)) = lower(cat) or lower(bp_utrim(name_en)) = lower(cat)) order by created_at, id limit 1;
      if cid is null then raise exception 'CATEGORY_NOT_FOUND' using errcode = 'P0001'; end if;
      eid := bp_import_expense_id(d, bp_jsround(amt * 100), cid, descr, pm);
      if eid = any(seen) then fld := null; raise exception 'DUPLICATE_IN_FILE' using errcode = 'P0001'; end if;
    exception when raise_exception then
      skipped := skipped + 1;
      errs := errs || jsonb_build_object('row', i, 'field', fld, 'code', case when sqlerrm = 'BP_NAN' then 'INVALID_NUMBER' else sqlerrm end);
      if jsonb_array_length(sample) < 5 then sample := sample || jsonb_build_object('row', i, 'action', 'skip'); end if;
      continue;
    end;
    seen := seen || eid;
    if exists (select 1 from expenses where id = eid) then
      unchanged := unchanged + 1; act := 'unchanged';
    else
      insert into expenses(id, category_id, amount, description, payment_method, spent_at, created_by)
      values (eid, cid, bp_jsround(amt * 100), descr, pm, d || ' 00:00:00', auth.uid());
      created := created + 1; act := 'create';
    end if;
    if jsonb_array_length(sample) < 5 then
      sample := sample || jsonb_strip_nulls(jsonb_build_object('row', i, 'id', eid, 'date', d, 'amount', bp_jsround(amt * 100), 'category', cat,
        'category_id', cid, 'description', descr, 'payment_method', pm, 'action', act));
    end if;
  end loop;
  return jsonb_build_object('created', created, 'updated', 0, 'unchanged', unchanged, 'skipped', skipped, 'errors', errs, 'sample', sample);
end $$;

create or replace function bp_import_apply(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ent text := coalesce(a->>'entity', ''); rws jsonb := a->'rows'; dry boolean := coalesce((a->>'dry_run')::boolean, false);
  upd boolean := coalesce((a->'options'->>'update_existing')::boolean, true); res jsonb;
begin
  if ent = 'products' then perform bp_need('products', 'add');
  elsif ent = 'expenses' then perform bp_need('expenses', 'add');
  else perform bp_raise('INVALID_INPUT'); end if;
  if rws is null or jsonb_typeof(rws) <> 'array' or jsonb_array_length(rws) = 0 then perform bp_raise('IMPORT_EMPTY'); end if;
  if jsonb_array_length(rws) > 5000 then perform bp_raise('IMPORT_TOO_MANY'); end if;
  perform set_config('bp.nolog', '1', true);
  begin
    if ent = 'products' then res := bp_import_products(rws, upd, bp_can('products', 'edit'));
    else res := bp_import_expenses(rws); end if;
    -- a dry run does the same work and then undoes it (the counts stay in \`res\`)
    if dry then raise exception 'BP_DRY_RUN' using errcode = 'P0001'; end if;
  exception when raise_exception then
    if sqlerrm <> 'BP_DRY_RUN' then raise; end if;
  end;
  perform set_config('bp.nolog', '', true);
  if not dry then
    perform bp_log('import.apply', 'import', 'import', null, nullif(left(coalesce(a->>'file_name', ''), 200), ''),
                   jsonb_build_object('entity', ent, 'file_name', a->>'file_name', 'rows', jsonb_array_length(rws),
                                      'created', res->'created', 'updated', res->'updated', 'unchanged', res->'unchanged', 'skipped', res->'skipped'));
  end if;
  return res || jsonb_build_object('dry_run', dry);
end $$;

-- ============================================================================ export rows (spec 4.8)
create or replace function bp_col(k text, ar text, en text, typ text default 'text') returns jsonb language sql immutable as
$$ select jsonb_build_object('key', k, 'ar', ar, 'en', en, 'type', typ) $$;

create or replace function bp_data_rows(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); ent text := coalesce(a->>'entity', '');
  f text := coalesce(nullif(a->>'from', ''), '0000-01-01'); t text := coalesce(nullif(a->>'to', ''), '9999-12-30');
  showc boolean := bp_see_cost(); own uuid := null; cols jsonb; rws jsonb; brk int;
begin
  if r <> 'owner' and not bp_lim_bool('export') then perform bp_raise('FORBIDDEN'); end if;
  if ent in ('sales', 'sale_items', 'returns') then perform bp_need('sales', 'view');
    if r <> 'owner' and bp_lim_bool('own_sales_only') then own := auth.uid(); end if;
  elsif ent = 'expenses' then perform bp_need('expenses', 'view'); if r <> 'owner' then own := auth.uid(); end if;
  elsif ent = 'products' then perform bp_need('products', 'view');
  elsif ent = 'purchases' then perform bp_need('purchases', 'view');
  elsif ent = 'attendance' then if r <> 'owner' then own := auth.uid(); end if;
  elsif ent = 'staff_summary' then perform bp_need('reports', 'view');
  elsif ent = 'activity' then if r <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
  else perform bp_raise('INVALID_INPUT'); end if;

  if ent = 'sales' then
    cols := jsonb_build_array(bp_col('label','الفاتورة','Invoice'), bp_col('sold_at','التاريخ','Date','date'), bp_col('customer_name','العميل','Customer'),
      bp_col('seller_name','البائع','Seller'), bp_col('payment_method','الدفع','Payment'), bp_col('status','الحالة','Status'),
      bp_col('subtotal','المجموع','Subtotal','money'), bp_col('discount','الخصم','Discount','money'), bp_col('vat','الضريبة','VAT','money'),
      bp_col('total','الإجمالي','Total','money'), bp_col('returned_total','المرتجع','Returned','money'), bp_col('net_total','الصافي','Net','money'))
      || case when showc then jsonb_build_array(bp_col('cost_total','التكلفة','Cost','money')) else '[]' end;
    rws := (select coalesce(jsonb_agg(jsonb_build_object('label', x->>'invoice_label', 'sold_at', x->'sold_at', 'customer_name', x->'customer_name',
              'seller_name', x->'seller_name', 'payment_method', x->'payment_method', 'status', x->'status', 'subtotal', x->'subtotal',
              'discount', x->'discount', 'vat', x->'vat', 'total', x->'total', 'returned_total', x->'returned_total', 'net_total', x->'net_total')
              || case when showc then jsonb_build_object('cost_total', x->'cost_total') else '{}' end order by x->>'sold_at', x->>'id'), '[]')
            from jsonb_array_elements(bp_sales_rows(f, t, '', '', null, own, showc, 100000)) x);
  elsif ent = 'sale_items' then
    cols := jsonb_build_array(bp_col('label','الفاتورة','Invoice'), bp_col('sold_at','التاريخ','Date','date'), bp_col('name','الصنف','Item'),
      bp_col('qty','الكمية','Qty','int'), bp_col('price','السعر','Price','money'), bp_col('line_total','الإجمالي','Total','money'), bp_col('status','الحالة','Status'))
      || case when showc then jsonb_build_array(bp_col('cost','التكلفة','Cost','money')) else '[]' end;
    rws := (select coalesce(jsonb_agg(jsonb_build_object('label', s.device_code || '-' || s.invoice_no, 'sold_at', s.sold_at, 'name', i.name, 'qty', i.qty,
              'price', i.price, 'line_total', i.line_total, 'status', s.status) || case when showc then jsonb_build_object('cost', i.cost) else '{}' end
              order by s.sold_at, s.id, i.created_at, i.id), '[]')
            from sale_items i join sales s on s.id = i.sale_id
            where s.deleted_at is null and i.deleted_at is null and s.sold_at >= f and s.sold_at < bp_add_days(t, 1) and (own is null or s.created_by = own));
  elsif ent = 'returns' then
    cols := jsonb_build_array(bp_col('label','المستند','Document'), bp_col('doc_type','النوع','Type'), bp_col('purpose','السبب','Purpose'),
      bp_col('sale_label','الفاتورة','Invoice'), bp_col('issued_at','التاريخ','Date','date'), bp_col('method','الطريقة','Method'),
      bp_col('total','الإجمالي','Total','money'), bp_col('vat','الضريبة','VAT','money'), bp_col('paid','المدفوع','Paid','money'),
      bp_col('reason_code','رمز السبب','Reason'), bp_col('created_by_name','بواسطة','By'));
    rws := (select coalesce(jsonb_agg(jsonb_build_object('label', bp_adj_label(d.doc_type, d.device_code, d.doc_no), 'doc_type', d.doc_type, 'purpose', d.purpose,
              'sale_label', d.sale_label, 'issued_at', d.issued_at, 'method', d.method, 'total', d.total, 'vat', d.vat, 'paid', d.paid,
              'reason_code', d.reason_code, 'created_by_name', d.created_by_name) order by d.issued_at, d.id), '[]')
            from adjustments d where d.deleted_at is null and d.issued_at >= f and d.issued_at < bp_add_days(t, 1) and (own is null or d.created_by = own));
  elsif ent = 'expenses' then
    cols := jsonb_build_array(bp_col('spent_at','التاريخ','Date','date'), bp_col('category','الفئة','Category'), bp_col('description','الوصف','Description'),
      bp_col('payment_method','الدفع','Payment'), bp_col('amount','المبلغ','Amount','money'));
    rws := (select coalesce(jsonb_agg(jsonb_build_object('spent_at', e.spent_at, 'category', c.name_ar, 'description', e.description,
              'payment_method', e.payment_method, 'amount', e.amount) order by e.spent_at, e.id), '[]')
            from expenses e join expense_categories c on c.id = e.category_id
            where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1) and (own is null or e.created_by = own));
  elsif ent = 'products' then
    cols := jsonb_build_array(bp_col('name','الاسم','Name'), bp_col('barcode','الباركود','Barcode'), bp_col('category','الفئة','Category'),
      bp_col('price','السعر','Price','money'), bp_col('stock','المخزون','Stock','int'), bp_col('low_stock','حد التنبيه','Low stock','int'))
      || case when showc then jsonb_build_array(bp_col('cost','التكلفة','Cost','money')) else '[]' end;
    rws := (select coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'barcode', p.barcode, 'category', c.name_ar, 'price', p.price, 'stock', p.stock,
              'low_stock', p.low_stock) || case when showc then jsonb_build_object('cost', p.cost) else '{}' end order by p.name, p.id), '[]')
            from products p left join categories c on c.id = p.category_id where p.deleted_at is null);
  elsif ent = 'purchases' then
    cols := jsonb_build_array(bp_col('label','الرقم','No.'), bp_col('purchased_at','التاريخ','Date','date'), bp_col('supplier','المورد','Supplier'),
      bp_col('supplier_invoice','فاتورة المورد','Supplier invoice'), bp_col('payment_method','الدفع','Payment'), bp_col('item_count','الأصناف','Items','int'),
      bp_col('qty_total','الكمية','Qty','int'), bp_col('total','الإجمالي','Total','money'), bp_col('status','الحالة','Status'));
    rws := (select coalesce(jsonb_agg(jsonb_build_object('label', bp_purchase_label(p.device_code, p.purchase_no), 'purchased_at', p.purchased_at,
              'supplier', p.supplier, 'supplier_invoice', p.supplier_invoice, 'payment_method', p.payment_method, 'item_count', p.item_count,
              'qty_total', p.qty_total, 'total', p.total, 'status', p.status) order by p.purchased_at, p.id), '[]')
            from purchases p where p.deleted_at is null and p.purchased_at >= f and p.purchased_at < bp_add_days(t, 1));
  elsif ent = 'attendance' then
    cols := jsonb_build_array(bp_col('user_name','الموظف','Person'), bp_col('work_date','يوم العمل','Work date','date'), bp_col('kind','النوع','Kind'),
      bp_col('local_at','الوقت','Time','date'), bp_col('shift_id','الوردية','Shift'), bp_col('source','المصدر','Source'), bp_col('distance_m','المسافة (م)','Distance (m)','int'));
    rws := (select coalesce(jsonb_agg(jsonb_build_object('user_name', x.user_name, 'work_date', x.work_date, 'kind', x.kind, 'local_at', x.local_at,
              'shift_id', x.shift_id, 'source', x.source, 'distance_m', x.distance_m) order by x.local_at, x.id), '[]')
            from attendance x where x.deleted_at is null and x.work_date >= f and x.work_date <= t and (own is null or x.user_id = own));
  elsif ent = 'activity' then
    cols := jsonb_build_array(bp_col('local_at','الوقت','Time','date'), bp_col('actor_name','الشخص','Person'), bp_col('source','المصدر','Source'),
      bp_col('device_label','الجهاز','Device'), bp_col('action','الإجراء','Action'), bp_col('category','الفئة','Category'),
      bp_col('entity_label','المرجع','Reference'), bp_col('severity','الأهمية','Severity'), bp_col('details','التفاصيل','Details'));
    rws := (select coalesce(jsonb_agg(jsonb_build_object('local_at', l.local_at, 'actor_name', l.actor_name, 'source', l.source, 'device_label', l.device_label,
              'action', l.action, 'category', l.category, 'entity_label', l.entity_label, 'severity', l.severity, 'details', l.details::text)
              order by l.at, l.id), '[]')
            from activity_log l where l.local_at >= f and l.local_at < bp_add_days(t, 1));
  else -- staff_summary: invoices and net hours per person for the range
    brk := coalesce((bp_json_setting('attendance_settings')->>'break_min')::int, 30);
    cols := jsonb_build_array(bp_col('display_name','الموظف','Person'), bp_col('role','الدور','Role'), bp_col('sales_count','الفواتير','Invoices','int'),
      bp_col('sales_total','المبيعات','Sales','money'), bp_col('net_minutes','صافي الدقائق','Net minutes','int'), bp_col('days','أيام الحضور','Days','int'));
    rws := (select coalesce(jsonb_agg(jsonb_build_object('display_name', sa.display_name, 'role', sa.role,
              'sales_count', coalesce(sl.n, 0), 'sales_total', coalesce(sl.tot, 0), 'net_minutes', coalesce(att.mins, 0), 'days', coalesce(att.days, 0))
              order by case when sa.role = 'owner' then 0 else 1 end, sa.display_name), '[]')
            from staff_access sa
            left join lateral (select count(*) n, sum(s.total) tot from sales s where s.created_by = sa.id and s.status = 'paid'
                                and s.deleted_at is null and s.sold_at >= f and s.sold_at < bp_add_days(t, 1)) sl on true
            left join lateral (
              select sum(case when m >= 240 then m - brk else m end)::int mins, count(distinct wd) days from (
                select o.work_date wd, extract(epoch from (o.local_at::timestamp - i.local_at::timestamp))::int / 60 m
                from attendance o
                cross join lateral (select x.local_at from attendance x where x.user_id = o.user_id and x.work_date = o.work_date and x.kind = 'in'
                                      and x.local_at <= o.local_at and x.deleted_at is null order by x.local_at desc limit 1) i
                where o.user_id = sa.id and o.kind = 'out' and o.deleted_at is null and o.work_date >= f and o.work_date <= t) z) att on true
            where sa.role in ('owner','staff') and sa.deleted_at is null);
  end if;
  perform bp_log('export.data', 'export', 'export', ent, ent,
                 jsonb_strip_nulls(jsonb_build_object('entity', ent, 'from', nullif(a->>'from', ''), 'to', nullif(a->>'to', ''), 'format', a->>'format', 'rows', jsonb_array_length(rws))));
  return jsonb_build_object('columns', cols, 'rows', rws);
end $$;

-- ============================================================================ sync (spec 2.7)
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref']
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
    when 'attendance'         then array['id','user_id','user_name','kind','local_at','work_date','shift_id','device_code','device_label','source','lat','lng','accuracy_m','distance_m','created_by','created_at','updated_at','deleted_at']
    when 'approvals'          then array['id','kind','status','requested_by','requested_by_name','device_code','amount','limit_value','details','decided_by','decided_by_name','decided_at','method','used_ref','expires_at','created_at','updated_at','deleted_at']
    when 'activity_log'       then array['id','at','local_at','actor_id','actor_name','actor_role','device_code','device_label','source','action','category','entity_type','entity_id','entity_label','severity','ref_id','details','created_at']
  end $$;

create or replace function bp_approval_rank(s text) returns int language sql immutable as
$$ select case s when 'pending' then 0 when 'approved' then 1 when 'rejected' then 1 when 'used' then 2 else -1 end $$;

-- bp_sync_push: as in 0008, plus the eight 1.3 tables (rules of spec 2.7). Sync never writes web log rows:
-- log / attendance / new approval rows must be source 'pc' in the caller's own device series.
create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text; c text;
  applied int := 0; rejected jsonb := '[]';
  rank constant text[] := bp_sync_tables();
  rid uuid;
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
      -- JSON columns arrive as JSON text from SQLite
      foreach c in array case t when 'user_prefs' then array['prefs'] when 'sale_edits' then array['before','after']
                                 when 'approvals' then array['details'] when 'activity_log' then array['details'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        if (r->c) is null or jsonb_typeof(r->c) = 'null' then r := r || jsonb_build_object(c, '{}'::jsonb); end if;
      end loop;
      if t in ('sales','expenses','purchases','notes') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t = 'sales' and coalesce(r->>'credit_applied', '') = '' then r := r || '{"credit_applied":0}'; end if;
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
      -- log, attendance and approval rows come from this PC only: never a web row, never another device's
      -- series, never in another person's name (a web owner session cannot forge them through sync)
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
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', x), ',') from unnest(cols) x);

      if t in ('sale_items','stock_moves','purchase_items','adjustments','adjustment_items','sale_edits','attendance','activity_log') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        -- a paid sale only becomes void; the 1.3 card / store-credit columns are filled when the cloud copy has
        -- none (a sale pushed to a cloud without 0010 lost them; the PC sends it again after the upgrade)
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
                              updated_at = greatest(sales.updated_at, excluded.updated_at)
                          where (sales.status = ''paid'' and excluded.status = ''void'')
                             or (sales.credit_applied = 0 and excluded.credit_applied > 0)
                             or (sales.card_entry is null and excluded.card_entry is not null)', collist, collist) using r;
      elsif t = 'purchases' then
        execute format('insert into purchases (%s) select %s from jsonb_populate_record(null::purchases, $1) on conflict (id) do update
                          set status = case when excluded.status = ''void'' then ''void'' else purchases.status end,
                              photos = (select coalesce(jsonb_agg(distinct x), ''[]'') from jsonb_array_elements(purchases.photos || excluded.photos) x),
                              updated_at = greatest(purchases.updated_at, excluded.updated_at)
                          where (excluded.status = ''void'' and purchases.status <> ''void'')
                             or not (purchases.photos @> excluded.photos)', collist, collist) using r;
      elsif t = 'approvals' then
        -- status only moves forward; the first decision wins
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
-- client channels: execute for signed-in users only; every other bp_* function (helpers) is not callable
-- by clients. bp_staff_apply_access is for the manage-staff function (service role) only.
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'bp\\_%' loop
    execute format('revoke all on function %s from public, anon', f.sig);
    if f.proname in (
        -- 1.2 channels
        'bp_settings_get','bp_settings_save','bp_categories_list','bp_categories_save','bp_products_list','bp_products_by_barcode',
        'bp_products_save','bp_products_delete','bp_products_adjust_stock','bp_sales_get','bp_sales_list','bp_sales_create','bp_sales_void',
        'bp_expense_categories_list','bp_expense_categories_save','bp_expenses_list','bp_expenses_save','bp_expenses_delete',
        'bp_dashboard_get','bp_reports_get','bp_me','bp_role','bp_sync_push','bp_sync_pull',
        'bp_purchases_create','bp_purchases_list','bp_purchases_get','bp_purchases_add_photo','bp_purchases_void',
        'bp_suppliers_list','bp_purchases_lookup','bp_notes_list','bp_notes_save','bp_notes_delete','bp_sales_find_label',
        -- 1.3 channels
        'bp_auth_approve','bp_auth_set_my_pin','bp_prefs_get','bp_prefs_save','bp_staff_save_access','bp_staff_set_pin',
        'bp_sales_returnable','bp_sales_edit','bp_returns_create','bp_returns_list','bp_returns_get','bp_credit_balance',
        'bp_approvals_request','bp_approvals_get','bp_approvals_list','bp_approvals_decide',
        'bp_attendance_clock','bp_attendance_list','bp_log_list','bp_log_add','bp_log_ack','bp_import_apply','bp_data_rows') then
      execute format('grant execute on function %s to authenticated', f.sig);
    else
      execute format('revoke all on function %s from authenticated', f.sig);
    end if;
  end loop;
end $$;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function bp_staff_apply_access(jsonb) to service_role';
    -- manage-staff reads staff_access and writes activity_log with the service role (Supabase's default
    -- privileges already cover this; stated here so the function never depends on them)
    execute 'grant select on staff_access to service_role';
    execute 'grant select, insert on activity_log to service_role';
  end if;
end $$;
`;export{e as default};
