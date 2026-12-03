const e=`-- 1.9.8 (b10): supplier invoice scanning. Settings in sales_rules.scan (shared/scan.mjs checkScan), the
-- monthly count of AI reads (taken by the scan-invoice Edge Function as the caller, so the role and the
-- shop's limit are checked here) and each supplier's remembered item names (scan_memo).

-- sales_rules.scan (shared/scan.mjs checkScan)
create or replace function bp_scan_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'method' and coalesce(t->>'method', '') not in ('qr_ai','qr'))
     or (t ? 'who' and coalesce(t->>'who', '') not in ('owner_purchases','owner'))
     or (t ? 'unknown' and coalesce(t->>'unknown', '') not in ('create','ask'))
     or (t ? 'cost_update' and coalesce(t->>'cost_update', '') not in ('ask','always'))
     or exists (select 1 from unnest(array['on','need_total','keep_image','labels']) x where t ? x and jsonb_typeof(t->x) <> 'boolean')
     or exists (select 1 from (values ('markup', 0, 500), ('price_alert', 0, 100), ('month_limit', 0, 5000)) v(k, lo, hi)
                where t ? v.k and (jsonb_typeof(t->v.k) <> 'number' or (t->>v.k)::numeric not between v.lo and v.hi
                                   or (t->>v.k)::numeric <> round((t->>v.k)::numeric))) then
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
  perform bp_data_io_check(j->'data_io'); -- b9
  perform bp_scan_check(j->'scan'); -- b10
end $$;

create table if not exists scan_usage (
  month text primary key check (month ~ '^\\d{4}-\\d{2}$'),
  used int not null default 0 check (used >= 0),
  updated_at timestamptz not null default now());
alter table scan_usage enable row level security;
revoke all on scan_usage from anon, authenticated;

create table if not exists scan_memo (
  supplier_key text not null check (length(supplier_key) between 3 and 120),
  item_key text not null check (length(item_key) between 1 and 160),
  product_id uuid not null,
  updated_at timestamptz not null default now(),
  primary key (supplier_key, item_key));
alter table scan_memo enable row level security;
revoke all on scan_memo from anon, authenticated;

-- the scan settings as the app reads them (defaults filled in, shared/scan.mjs scanSettings)
create or replace function bp_scan_cfg() returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'on', coalesce((bp_sale_rules()->'scan'->>'on')::boolean, true),
    'method', coalesce(bp_sale_rules()->'scan'->>'method', 'qr_ai'),
    'who', coalesce(bp_sale_rules()->'scan'->>'who', 'owner_purchases'),
    'month_limit', coalesce((bp_sale_rules()->'scan'->>'month_limit')::int, 200))
$$;

-- who may scan: the owner; staff with "add purchases" when the shop allows staff; a paired PC (it checks the
-- person at the till itself, electron/ipc.js)
create or replace function bp_scan_gate() returns text language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff','device']); c jsonb := bp_scan_cfg();
begin
  if not (c->>'on')::boolean then perform bp_raise('SCAN_OFF'); end if;
  if r = 'staff' and (c->>'who' <> 'owner_purchases' or not bp_can('purchases', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  return r;
end $$;

create or replace function bp_scan_month() returns text language sql stable set search_path = public as
$$ select to_char(now() at time zone 'Asia/Riyadh', 'YYYY-MM') $$;

-- one AI read: counted before the call (a failed call gives it back with bp_scan_give_back)
create or replace function bp_scan_take(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c jsonb; m text := bp_scan_month(); lim int; n int;
begin
  perform bp_scan_gate();
  c := bp_scan_cfg();
  if c->>'method' <> 'qr_ai' then perform bp_raise('SCAN_QR_ONLY'); end if;
  lim := (c->>'month_limit')::int;
  insert into scan_usage(month, used) values (m, 0) on conflict (month) do nothing;
  update scan_usage set used = used + 1, updated_at = now() where month = m and used < lim returning used into n;
  if n is null then perform bp_raise('SCAN_LIMIT'); end if;
  return jsonb_build_object('month', m, 'used', n, 'limit', lim);
end $$;

create or replace function bp_scan_give_back(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare m text := coalesce(nullif(a->>'month', ''), bp_scan_month());
begin
  perform bp_scan_gate();
  update scan_usage set used = greatest(used - 1, 0), updated_at = now() where month = m;
  return jsonb_build_object('ok', true);
end $$;

create or replace function bp_scan_usage(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare m text := bp_scan_month();
begin
  perform bp_require(array['owner','staff','device']);
  return jsonb_build_object('month', m, 'used', coalesce((select used from scan_usage where month = m), 0), 'limit', (bp_scan_cfg()->>'month_limit')::int);
end $$;

-- a supplier's remembered names: {supplier_key} -> {item_key: product_id}
create or replace function bp_scan_memo_get(a jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_scan_gate();
  return coalesce((select jsonb_object_agg(item_key, product_id) from scan_memo where supplier_key = a->>'supplier_key'), '{}'::jsonb);
end $$;

-- {supplier_key, pairs: [{item_key, product_id}]} after a scanned invoice was saved
create or replace function bp_scan_memo_save(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare k text := a->>'supplier_key'; p jsonb; n int := 0;
begin
  perform bp_scan_gate();
  if not bp_can('purchases', 'add') and bp_role() <> 'device' then perform bp_raise('FORBIDDEN'); end if;
  if k is null or length(k) not between 3 and 120 or jsonb_typeof(a->'pairs') <> 'array' or jsonb_array_length(a->'pairs') > 200 then
    perform bp_raise('INVALID_INPUT');
  end if;
  for p in select * from jsonb_array_elements(a->'pairs') loop
    if length(coalesce(p->>'item_key', '')) between 1 and 160 and exists (select 1 from products where id::text = p->>'product_id' and deleted_at is null) then
      insert into scan_memo(supplier_key, item_key, product_id) values (k, p->>'item_key', (p->>'product_id')::uuid)
        on conflict (supplier_key, item_key) do update set product_id = excluded.product_id, updated_at = now();
      n := n + 1;
    end if;
  end loop;
  return jsonb_build_object('saved', n);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_scan_check(jsonb)','bp_scan_cfg()','bp_scan_gate()','bp_scan_month()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_scan_take(jsonb)','bp_scan_give_back(jsonb)','bp_scan_usage(jsonb)','bp_scan_memo_get(jsonb)','bp_scan_memo_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
