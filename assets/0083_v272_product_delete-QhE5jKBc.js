const e=`-- 2.7.2 fix (Hussain 2026-12-08: "some products can not be deleted, specially the ones with sub products").
-- Deleting a main product (variants) now takes its sub products with it, or with {keepKids: true} leaves them as
-- standalone products (parent_id / attrs cleared, like «إخراج»). Before, the main product went alone and its sub
-- products stayed pointing at a deleted parent. Still a soft delete (deleted_at): invoices, returns, reports and the
-- log keep the history. Accepts the old argument (the id as a JSON string) too.
-- Mirror of electron/repo.js deleteProduct. Safe to run twice. No sync change.
create or replace function bp_products_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid; keep boolean := false; n int := 0;
begin
  perform bp_need('products', 'delete');
  if jsonb_typeof(a) = 'object' then
    pid := nullif(a->>'id', '')::uuid;
    keep := coalesce((a->>'keepKids')::boolean, false);
  else
    pid := (a #>> '{}')::uuid;
  end if;
  if pid is null or not exists (select 1 from products where id = pid and deleted_at is null) then
    return jsonb_build_object('ok', true, 'kids', 0);
  end if;
  if keep then
    update products set parent_id = null, attrs = null, updated_at = now() where parent_id = pid and deleted_at is null;
  else
    update products set deleted_at = now(), updated_at = now() where parent_id = pid and deleted_at is null;
  end if;
  get diagnostics n = row_count;
  update products set deleted_at = now(), updated_at = now() where id = pid and deleted_at is null;
  return jsonb_build_object('ok', true, 'kids', n, 'kept', keep);
end $$;
revoke all on function bp_products_delete(jsonb) from public, anon;
grant execute on function bp_products_delete(jsonb) to authenticated;
`;export{e as default};
