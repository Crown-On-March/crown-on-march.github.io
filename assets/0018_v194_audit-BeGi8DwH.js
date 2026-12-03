const e=`-- 1.9.4 (audit fixes, 2026-11-30)
-- 1) bp_close_get: day closes are read only by people who may see the day close (same rule as bp_close_list and
--    the PC channel close:get = can('close','view')). Before this any signed-in account could read them.
create or replace function bp_close_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('close', 'view');
  return (select to_jsonb(d) - 'sync_xid' from day_closes d
           where d.close_date = coalesce(nullif(case when jsonb_typeof(a) = 'string' then a #>> '{}' else a->>'date' end, ''), bp_today())
             and d.deleted_at is null);
end $$;

-- 2) Fixed search_path on every bp_* helper that has none (Supabase advisor function_search_path_mutable).
--    "extensions" stays reachable for uuid-ossp (bp_void_move_id).
do $$
declare r record;
begin
  for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'bp\\_%' and p.prokind = 'f'
              and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%') loop
    execute format('alter function %s set search_path = public, extensions', r.sig);
  end loop;
end $$;

-- 3) Indexes for foreign keys without one (advisor unindexed_foreign_keys).
create index if not exists adjustment_items_product on adjustment_items(product_id);
create index if not exists expenses_category on expenses(category_id);
create index if not exists sale_vaults_vault on sale_vaults(vault_id);
`;export{e as default};
