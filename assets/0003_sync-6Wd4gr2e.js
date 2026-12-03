const e=`-- Board Phone POS: PC <-> cloud sync.
-- bp_sync_push: the shop PC sends its outbox (rows as JSON). Each row is applied on its own, so one bad
--   row never blocks the rest; rejected rows come back with a reason.
--   * editable tables (settings, categories, products, expense_categories, expenses): last writer wins on
--     updated_at, and a timestamp in the future is clamped to the server clock.
--   * products.stock is never taken from the PC: the server derives stock from stock_moves.
--   * sales: inserted once; afterwards only paid -> void is accepted (one way).
--   * sale_items, stock_moves: append-only (insert, never overwrite).
--   * customer_phone is dropped: customer phones stay on the shop PC.
-- bp_sync_pull: commit-safe cursor. A page only contains rows written by transactions that had already
--   finished when the pull started (sync_xid < pg_snapshot_xmin), so a slow transaction can never be skipped.

create or replace function bp_sync_cols(t text) returns text[] language sql immutable as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
  end $$;

create or replace function bp_sync_tables() returns text[] language sql immutable as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items','stock_moves'] $$;

create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text;
  applied int := 0; rejected jsonb := '[]'; n int;
  rank constant text[] := bp_sync_tables();
begin
  perform bp_require(array['owner','device']);
  select * into me from profiles where user_id = auth.uid();

  for ch in
    select e from jsonb_array_elements(coalesce(a->'changes','[]')) e
    order by array_position(rank, e->>'table'), (e->'row'->>'created_at') nulls first
  loop
    t := ch->>'table';
    r := ch->'row';
    begin
      if t is null or not (t = any(rank)) then perform bp_raise('BAD_TABLE'); end if;
      cols := bp_sync_cols(t);
      key := case when t = 'settings' then 'key' else 'id' end;

      -- clamp the clock and fill server-owned fields
      r := r || jsonb_build_object('updated_at',
              to_jsonb(least(coalesce((r->>'updated_at')::timestamptz, now()), now())));
      if r ? 'created_at' then
        r := r || jsonb_build_object('created_at', to_jsonb(least((r->>'created_at')::timestamptz, now())));
      end if;
      if t in ('sales','expenses') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t = 'sales' then
        r := (r - 'customer_phone') || jsonb_build_object('device_code', coalesce(nullif(r->>'device_code',''), me.device_code, 'A'));
        if (r->>'device_code') = 'W' then perform bp_raise('RESERVED_SERIES'); end if;
      end if;

      collist := (select string_agg(format('%I', c), ',') from unnest(cols) c);

      if t in ('sale_items','stock_moves') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        execute format('insert into sales (%s) select %s from jsonb_populate_record(null::sales, $1) on conflict (id) do update
                          set status = ''void'', updated_at = excluded.updated_at
                          where sales.status = ''paid'' and excluded.status = ''void''', collist, collist) using r;
      else
        setlist := (select string_agg(format('%I = excluded.%I', c, c), ',') from unnest(cols) c where c not in ('id','key','created_at'));
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (%I) do update set %s
                          where excluded.updated_at > %I.updated_at',
                       t, collist, collist, t, key, setlist, t) using r;
      end if;
      get diagnostics n = row_count;
      applied := applied + 1;
    exception when others then
      rejected := rejected || jsonb_build_object('table', t, 'id', coalesce(r->>'id', r->>'key'), 'error', sqlerrm);
    end;
  end loop;

  insert into audit_log(user_id, action, detail)
    values (auth.uid(), 'sync_push', jsonb_build_object('applied', applied, 'rejected', jsonb_array_length(rejected)));
  return jsonb_build_object('applied', applied, 'rejected', rejected, 'server_time', now());
end $$;

-- cursor: {"lo": "<xid8>", "hi": "<xid8>", "t": <table index>, "x": "<xid8>", "k": "<last key>"}
-- returns {rows: [{table, row}], cursor, done}. Call again with the returned cursor until done = true,
-- then keep that cursor for the next sync.
create or replace function bp_sync_pull(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  cur jsonb := coalesce(a->'cursor', '{}');
  lim int := least(greatest(coalesce((a->>'limit')::int, 500), 1), 2000);
  lo xid8 := coalesce(cur->>'lo', '0')::xid8;
  hi xid8 := coalesce(cur->>'hi', pg_snapshot_xmin(pg_current_snapshot())::text)::xid8;
  ti int := coalesce((cur->>'t')::int, 1);
  px xid8 := coalesce(cur->>'x', '0')::xid8;
  pk text := coalesce(cur->>'k', '');
  tabs constant text[] := bp_sync_tables();
  t text; keycol text; acc jsonb := '[]'; page jsonb; got int; last jsonb;
begin
  perform bp_require(array['owner','device']);
  while ti <= array_length(tabs, 1) loop
    t := tabs[ti];
    keycol := case when t = 'settings' then 'key' else 'id' end;
    execute format(
      'select coalesce(jsonb_agg(jsonb_build_object(''table'', %L, ''row'', to_jsonb(s) - ''sync_xid'', ''x'', s.sync_xid::text, ''k'', s.%I::text) order by s.sync_xid, s.%I::text), ''[]'')
         from (select * from %I
                where sync_xid >= $1 and sync_xid < $2 and (sync_xid > $3 or (sync_xid = $3 and %I::text > $4))
                order by sync_xid, %I::text limit $5) s',
      t, keycol, keycol, t, keycol, keycol)
      into page using lo, hi, px, pk, lim - jsonb_array_length(acc);
    got := jsonb_array_length(page);
    acc := acc || page;
    if jsonb_array_length(acc) >= lim then
      last := page -> (got - 1);
      return jsonb_build_object(
        'rows', (select jsonb_agg(e - 'x' - 'k') from jsonb_array_elements(acc) e),
        'cursor', jsonb_build_object('lo', lo::text, 'hi', hi::text, 't', ti, 'x', last->>'x', 'k', last->>'k'),
        'done', false);
    end if;
    ti := ti + 1; px := '0'::xid8; pk := '';
  end loop;
  return jsonb_build_object(
    'rows', coalesce((select jsonb_agg(e - 'x' - 'k') from jsonb_array_elements(acc) e), '[]'),
    'cursor', jsonb_build_object('lo', hi::text),
    'done', true, 'server_time', now());
end $$;

-- ---------- grants: only signed-in users may call the API ----------
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'bp\\_%' loop
    execute format('revoke all on function %s from public, anon', f.sig);
    if f.proname in ('bp_settings_get','bp_settings_save','bp_categories_list','bp_categories_save','bp_products_list','bp_products_by_barcode',
                     'bp_products_save','bp_products_delete','bp_products_adjust_stock','bp_sales_get','bp_sales_list','bp_sales_create','bp_sales_void',
                     'bp_expense_categories_list','bp_expense_categories_save','bp_expenses_list','bp_expenses_save','bp_expenses_delete',
                     'bp_dashboard_get','bp_reports_get','bp_me','bp_role','bp_sync_push','bp_sync_pull') then
      execute format('grant execute on function %s to authenticated', f.sig);
    else
      execute format('revoke all on function %s from authenticated', f.sig);
    end if;
  end loop;
end $$;
`;export{e as default};
