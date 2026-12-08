const n=`-- 2.7: sub products (variants) for every product type (Hussain 2026-12-08: "keep allowing to add sub product in all
-- type of products"). The sub products of a service / «حسب الطلب» / «من رصيد» product take its type and settings
-- (products.kind, svc, xcfg) and have no stock of their own; a sub product already of that type keeps its own settings.
-- Mirror of electron/products199.js variantsSave. Paste after 0080. Safe to run twice. No sync change (sync_rules 31).
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_products_variants_save_v262' and pronamespace = 'public'::regnamespace) then
    alter function public.bp_products_variants_save(jsonb) rename to bp_products_variants_save_v262;
  end if;
  revoke all on function public.bp_products_variants_save_v262(jsonb) from public, anon, authenticated;
end $$;

create or replace function bp_products_variants_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare res jsonb; pid uuid; par products;
begin
  res := bp_products_variants_save_v262(a);
  pid := bp_uuid_or_null(res->>'id');
  if pid is not null then
    select * into par from products where id = pid;
    if par.kind is not null then
      update products set kind = par.kind, svc = par.svc, xcfg = par.xcfg, track_stock = 0,
        updated_at = greatest(now(), updated_at + interval '1 millisecond')
      where parent_id = pid and deleted_at is null and (kind is null or kind <> par.kind);
    end if;
  end if;
  return res;
end $$;
revoke all on function bp_products_variants_save(jsonb) from public, anon;
grant execute on function bp_products_variants_save(jsonb) to authenticated;
`;export{n as default};
