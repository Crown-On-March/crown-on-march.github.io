const e=`-- 2.3.0 release tidy-up: a fixed search_path on every bp_* function that has none (same as 0018 part 2).
-- Newer migrations (0051 access, 0064 remote support, 0065 uninstall protection) added helpers without one
-- (Supabase advisor function_search_path_mutable). Safe to run again.
do $$
declare r record;
begin
  for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'bp\\_%' and p.prokind = 'f'
              and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%') loop
    execute format('alter function %s set search_path = public, extensions', r.sig);
  end loop;
end $$;
`;export{e as default};
