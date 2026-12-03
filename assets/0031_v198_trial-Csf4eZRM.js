const e=`-- 0031: Board Phone POS 1.9.8 (b2) — the trial period and its reset.
--   * trial_resets: one row per reset and one 'official' row when the shop starts using the app for real. Rows are
--     never changed; they reach every PC with the sync (0039), and a PC that sees a reset it has not applied clears
--     the same things locally (electron/trial.js).
--   * bp_trial_reset (owner, owner PIN when one is set, the word تصفير, only inside the trial): clears what was picked,
--     keeps a copy of every cleared row in trial_backup, sets the numbering back, logs 'trial.reset'.
--   * bp_trial_official (owner): ends the trial for good ('trial.official').
--   * bp_trial_guard: a PC that was offline during the reset may still send rows made before it; they are dropped.
--   * the vault ledger stays append-only, except inside a reset (bp.trial_wipe).
--   * bp_sales_rules_check learns sales_rules.trial (start / days / remind / pick) and, for b7, sales_rules.labels.
create table if not exists trial_resets (
  id uuid primary key,
  kind text not null check (kind in ('reset', 'official')),
  at timestamptz not null default now(),
  picks jsonb not null default '[]',
  counts jsonb not null default '{}',
  by_id uuid, by_name text, note text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists trial_resets_sync_xid on trial_resets(sync_xid);
create table if not exists trial_backup (
  id bigint generated always as identity primary key,
  reset_id uuid not null references trial_resets(id),
  tbl text not null,
  row jsonb not null);
create index if not exists trial_backup_reset on trial_backup(reset_id, tbl);
alter table trial_resets enable row level security;
alter table trial_backup enable row level security;
revoke all on trial_resets from anon, authenticated;
revoke all on trial_backup from anon, authenticated;
create or replace trigger trial_resets_xid before update on trial_resets for each row execute function bp_touch_xid();
create or replace function bp_trial_resets_immutable() returns trigger language plpgsql set search_path = public as
$$ begin
  -- the reset writes its own counts once, in the same transaction
  if tg_op = 'UPDATE' and current_setting('bp.trial_wipe', true) = '1' and old.id = new.id and old.kind = new.kind and old.at = new.at then return new; end if;
  perform bp_raise('LEDGER_IMMUTABLE'); return null;
end $$;
create or replace trigger trial_resets_no_change before update or delete on trial_resets for each row execute function bp_trial_resets_immutable();

-- the ledger is append-only, except inside a trial reset
create or replace function bp_ledger_immutable() returns trigger language plpgsql set search_path = public as
$$ begin
  if current_setting('bp.trial_wipe', true) = '1' then return old; end if;
  perform bp_raise('LEDGER_IMMUTABLE'); return null;
end $$;

-- sales_rules.trial
create or replace function bp_trial_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'start' and jsonb_typeof(t->'start') <> 'null' and coalesce(t->>'start', '') !~ '^\\d{4}-\\d{2}-\\d{2}$')
     or (t ? 'days' and (jsonb_typeof(t->'days') <> 'number' or (t->>'days')::numeric not between 7 and 30 or (t->>'days')::numeric <> round((t->>'days')::numeric)))
     or (t ? 'remind' and (jsonb_typeof(t->'remind') <> 'number' or (t->>'remind')::numeric not between 0 and 14 or (t->>'remind')::numeric <> round((t->>'remind')::numeric)))
     or (t ? 'pick' and (jsonb_typeof(t->'pick') <> 'array'
                         or exists (select 1 from jsonb_array_elements(t->'pick') p where jsonb_typeof(p) <> 'string' or p #>> '{}' not in ('sales','numbers','vaults','stock','expenses')))) then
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
end $$;

-- b7: sales_rules.labels (shared/labels.mjs checkLabels)
create or replace function bp_labels_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'size' and coalesce(t->>'size', '') not in ('50x38','40x30','58x40','a4-3x7','a4-4x10','custom'))
     or (t ? 'code' and coalesce(t->>'code', '') not in ('code128','ean13','qr'))
     or (t ? 'price_size' and coalesce(t->>'price_size', '') not in ('m','l','xl'))
     or (t ? 'w' and (jsonb_typeof(t->'w') <> 'number' or (t->>'w')::numeric not between 20 and 120))
     or (t ? 'h' and (jsonb_typeof(t->'h') <> 'number' or (t->>'h')::numeric not between 15 and 100))
     or (t ? 'dx' and (jsonb_typeof(t->'dx') <> 'number' or (t->>'dx')::numeric not between -10 and 10))
     or (t ? 'dy' and (jsonb_typeof(t->'dy') <> 'number' or (t->>'dy')::numeric not between -10 and 10))
     or (t ? 'after_purchase' and jsonb_typeof(t->'after_purchase') <> 'boolean')
     or (t ? 'show' and (jsonb_typeof(t->'show') <> 'object' or exists (select 1 from jsonb_each(t->'show') e where jsonb_typeof(e.value) <> 'boolean'))) then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
end $$;

-- picks cleaned the same way as shared/trial.mjs normPicks
create or replace function bp_trial_picks(a jsonb) returns text[] language plpgsql immutable set search_path = public as $$
declare s text[] := array(select distinct p #>> '{}' from jsonb_array_elements(case when jsonb_typeof(a) = 'array' then a else '[]' end) p
                          where jsonb_typeof(p) = 'string' and p #>> '{}' in ('sales','numbers','vaults','stock','expenses'));
begin
  if 'numbers' = any (s) and not ('sales' = any (s)) then s := array_append(s, 'sales'); end if;
  if 'sales' = any (s) and not ('vaults' = any (s)) then s := array_append(s, 'vaults'); end if;
  if 'stock' = any (s) and not ('sales' = any (s) or 'expenses' = any (s)) then s := array_remove(s, 'stock'); end if;
  return array(select x from unnest(array['sales','numbers','vaults','stock','expenses']) x where x = any (s));
end $$;

-- the trial as the shop set it: in the trial today, not official
create or replace function bp_trial_open() returns boolean language plpgsql stable security definer set search_path = public as $$
declare t jsonb := bp_sale_rules()->'trial'; st text; d int;
begin
  if exists (select 1 from trial_resets where kind = 'official' and deleted_at is null) then return false; end if;
  st := t->>'start';
  if st is null or st !~ '^\\d{4}-\\d{2}-\\d{2}$' then return false; end if;
  d := case when jsonb_typeof(t->'days') = 'number' and (t->>'days')::numeric between 7 and 30 then (t->>'days')::int else 14 end;
  return bp_today() >= st and bp_today() < bp_add_days(st, d);
end $$;

-- rows made before the latest reset that covers them are dropped (a PC that was offline during the reset)
create or replace function bp_trial_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare cut timestamptz; pick text := tg_argv[0];
begin
  if current_setting('bp.trial_wipe', true) = '1' then return new; end if;
  if tg_table_name = 'stock_moves' then
    pick := case when new.reason in ('sale','void','return','edit','edit_in','edit_out') then 'sales:stock'
                 when new.reason in ('purchase','purchase_void') then 'expenses:stock' else null end;
    if pick is null then return new; end if;
    select max(at) into cut from trial_resets where kind = 'reset' and deleted_at is null
       and picks ? split_part(pick, ':', 1) and picks ? 'stock';
  else
    select max(at) into cut from trial_resets where kind = 'reset' and deleted_at is null and picks ? pick;
  end if;
  if cut is not null and new.created_at <= cut then return null; end if;
  return new;
end $$;
do $$ declare r record; begin
  for r in select * from (values ('sales','sales'),('sale_items','sales'),('adjustments','sales'),('adjustment_items','sales'),('sale_edits','sales'),
                                 ('sale_vaults','vaults'),('vault_moves','vaults'),('day_closes','vaults'),
                                 ('expenses','expenses'),('purchases','expenses'),('purchase_items','expenses'),('stock_moves','stock')) v(t, p) loop
    execute format('create or replace trigger %I before insert on %I for each row execute function bp_trial_guard(%L)', r.t || '_trial_guard', r.t, r.p);
  end loop;
end $$;

-- a: {picks: [...], confirm: 'تصفير', pin, note}
create or replace function bp_trial_reset(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p text[]; rid uuid := gen_random_uuid(); cut timestamptz := now(); m staff_access; pin text := coalesce(a->>'pin', '');
  cnt jsonb := '{}'; n int; sales_ids uuid[]; adj_ids uuid[]; edit_ids uuid[]; pur_ids uuid[]; exp_ids uuid[]; mv record;
begin
  perform bp_require(array['owner']);
  if coalesce(a->>'confirm', '') <> 'تصفير' then perform bp_raise('CONFIRM_REQUIRED'); end if;
  if not bp_trial_open() then perform bp_raise('TRIAL_OVER'); end if;
  p := bp_trial_picks(a->'picks');
  if cardinality(p) = 0 then perform bp_raise('INVALID_INPUT'); end if;
  if exists (select 1 from staff_access where role = 'owner' and active = 1 and deleted_at is null and pin_hash is not null) then
    if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
    if pin ~ '^\\d{4,6}$' then
      select * into m from staff_access where role = 'owner' and active = 1 and deleted_at is null and pin_hash is not null
         and extensions.crypt(pin, pin_hash) = pin_hash order by created_at limit 1;
    end if;
    if m.id is null then return bp_pin_failed('trial_reset'); end if;
  end if;
  perform set_config('bp.trial_wipe', '1', true);
  insert into trial_resets(id, kind, at, picks, by_id, by_name, note)
  values (rid, 'reset', cut, to_jsonb(p), auth.uid(), (select display_name from profiles where user_id = auth.uid()), left(nullif(trim(a->>'note'), ''), 200));

  if 'sales' = any (p) then
    sales_ids := array(select id from sales where created_at <= cut);
    adj_ids := array(select id from adjustments where created_at <= cut or sale_id = any (sales_ids));
    edit_ids := array(select id from sale_edits where created_at <= cut or sale_id = any (sales_ids));
  end if;
  if 'expenses' = any (p) then
    pur_ids := array(select id from purchases where created_at <= cut);
    exp_ids := array(select id from expenses where created_at <= cut);
  end if;

  -- a copy of everything that goes
  insert into trial_backup(reset_id, tbl, row)
  select rid, 'sales', to_jsonb(x) from sales x where x.id = any (sales_ids)
  union all select rid, 'sale_items', to_jsonb(x) from sale_items x where x.sale_id = any (sales_ids)
  union all select rid, 'adjustments', to_jsonb(x) from adjustments x where x.id = any (adj_ids)
  union all select rid, 'adjustment_items', to_jsonb(x) from adjustment_items x where x.adjustment_id = any (adj_ids)
  union all select rid, 'sale_edits', to_jsonb(x) from sale_edits x where x.id = any (edit_ids)
  union all select rid, 'purchases', to_jsonb(x) from purchases x where x.id = any (pur_ids)
  union all select rid, 'purchase_items', to_jsonb(x) from purchase_items x where x.purchase_id = any (pur_ids)
  union all select rid, 'expenses', to_jsonb(x) from expenses x where x.id = any (exp_ids);
  if 'vaults' = any (p) then
    insert into trial_backup(reset_id, tbl, row)
    select rid, 'vault_moves', to_jsonb(x) from vault_moves x where x.created_at <= cut
    union all select rid, 'sale_vaults', to_jsonb(x) from sale_vaults x where x.created_at <= cut or x.sale_id = any (sales_ids)
    union all select rid, 'day_closes', to_jsonb(x) from day_closes x where x.created_at <= cut;
  end if;

  -- stock back to what it was before those documents
  if 'stock' = any (p) then
    for mv in select product_id, sum(change) ch, count(*) c from stock_moves
               where deleted_at is null and ref_id = any (coalesce(sales_ids, '{}') || coalesce(adj_ids, '{}') || coalesce(edit_ids, '{}') || coalesce(pur_ids, '{}'))
               group by product_id loop
      update products set stock = stock - mv.ch, updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = mv.product_id;
    end loop;
    insert into trial_backup(reset_id, tbl, row)
    select rid, 'stock_moves', to_jsonb(x) from stock_moves x
     where x.ref_id = any (coalesce(sales_ids, '{}') || coalesce(adj_ids, '{}') || coalesce(edit_ids, '{}') || coalesce(pur_ids, '{}'));
    delete from stock_moves where ref_id = any (coalesce(sales_ids, '{}') || coalesce(adj_ids, '{}') || coalesce(edit_ids, '{}') || coalesce(pur_ids, '{}'));
    get diagnostics n = row_count; cnt := cnt || jsonb_build_object('stock_moves', n);
  end if;

  if 'vaults' = any (p) then
    delete from sale_vaults where created_at <= cut or sale_id = any (sales_ids);
    delete from vault_moves where created_at <= cut;
    get diagnostics n = row_count; cnt := cnt || jsonb_build_object('vault_moves', n);
    delete from day_closes where created_at <= cut;
    get diagnostics n = row_count; cnt := cnt || jsonb_build_object('day_closes', n);
  end if;

  if 'sales' = any (p) then
    delete from adjustment_items where adjustment_id = any (adj_ids);
    update sale_edits set cn_id = null, dn_id = null where id = any (edit_ids);
    delete from adjustments where id = any (adj_ids);
    delete from sale_edits where id = any (edit_ids);
    delete from sale_items where sale_id = any (sales_ids);
    delete from invoice_links where sale_id = any (sales_ids);
    update repairs set sale_id = null, updated_at = greatest(now(), updated_at + interval '1 millisecond') where sale_id = any (sales_ids);
    update notes set sale_id = null, updated_at = greatest(now(), updated_at + interval '1 millisecond') where sale_id = any (sales_ids);
    delete from sales where id = any (sales_ids);
    cnt := cnt || jsonb_build_object('sales', cardinality(sales_ids), 'total', (select coalesce(sum((row->>'total')::bigint), 0) from trial_backup where reset_id = rid and tbl = 'sales' and row->>'status' <> 'void'),
                                     'adjustments', cardinality(adj_ids));
  end if;
  if 'numbers' = any (p) then
    update invoice_counters set next_no = case when device_code = 'W' then 1001 else 1 end where device_code in ('W', 'CN-W', 'DN-W');
    if 'expenses' = any (p) then update invoice_counters set next_no = 1 where device_code = 'PW'; end if;
  end if;
  if 'expenses' = any (p) then
    delete from purchase_items where purchase_id = any (pur_ids);
    delete from purchases where id = any (pur_ids);
    delete from expenses where id = any (exp_ids);
    cnt := cnt || jsonb_build_object('purchases', cardinality(pur_ids), 'expenses', cardinality(exp_ids));
  end if;
  -- what is left (expenses kept, money moved after the reset point) is set to zero by one adjust move per vault,
  -- with the reset as its ref (a PC clearing its own copy keeps the moves of this reset)
  if 'vaults' = any (p) then
    for mv in select key::uuid vid, value::bigint b from jsonb_each_text(bp_vault_balances(null)) where key <> '' and value::bigint <> 0 loop
      perform bp_vault_move(null, mv.vid, -mv.b, 'adjust', rid, 'تصفير', 'تصفير فترة التجربة', null);
    end loop;
  end if;
  update trial_resets set counts = cnt where id = rid;
  perform set_config('bp.trial_wipe', '0', true);
  perform bp_log('trial.reset', 'reset', 'trial', rid::text, null, jsonb_build_object('picks', to_jsonb(p)) || cnt, 'alert');
  return (select to_jsonb(r) - 'sync_xid' from trial_resets r where id = rid);
end $$;

create or replace function bp_trial_official(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare rid uuid := gen_random_uuid();
begin
  perform bp_require(array['owner']);
  if exists (select 1 from trial_resets where kind = 'official' and deleted_at is null) then perform bp_raise('TRIAL_OVER'); end if;
  insert into trial_resets(id, kind, by_id, by_name) values (rid, 'official', auth.uid(), (select display_name from profiles where user_id = auth.uid()));
  perform bp_log('trial.official', 'reset', 'trial', rid::text, null, '{}', 'alert');
  return (select to_jsonb(r) - 'sync_xid' from trial_resets r where id = rid);
end $$;

create or replace function bp_trial_state(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner', 'staff']);
  return jsonb_build_object(
    'resets', coalesce((select jsonb_agg(to_jsonb(r) - 'sync_xid' order by at) from trial_resets r where deleted_at is null), '[]'),
    'counts', jsonb_build_object(
      'sales', (select count(*) from sales), 'total', (select coalesce(sum(total), 0) from sales where status <> 'void'),
      'next_w', (select next_no from invoice_counters where device_code = 'W'),
      'vaults', (select count(*) from vaults where deleted_at is null), 'vault_moves', (select count(*) from vault_moves),
      'balance', (select coalesce(sum(value::bigint), 0) from jsonb_each_text(bp_vault_balances(null)) where key <> ''),
      'expenses', (select count(*) from expenses where deleted_at is null), 'purchases', (select count(*) from purchases where deleted_at is null)));
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_trial_check(jsonb)','bp_labels_check(jsonb)','bp_trial_picks(jsonb)','bp_trial_open()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_trial_reset(jsonb)','bp_trial_official(jsonb)','bp_trial_state(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
