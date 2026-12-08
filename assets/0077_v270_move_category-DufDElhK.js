const e=`-- 2.7 (approved previews move-section 1-4, 2026-12-08): move products to another category / brand from the
-- Products page (details view). Mirror of electron/products200.js moveCategory / moveCategoryUndo.
-- Settings live in sales_rules.movecat (shared/movecat.mjs); the cloud keeps that key as it is.
-- Only two new functions: no table, column or sync change (sync_rules unchanged). Apply at go-live.

-- the owner and the supervisor always; other staff with products › edit when sales_rules.movecat.staff is on
create or replace function bp_movecat_gate() returns void
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); pre text;
begin
  if r = 'owner' then return; end if;
  if r <> 'staff' then perform bp_raise('FORBIDDEN'); end if;
  select preset into pre from staff_access where id = auth.uid() and active = 1 and deleted_at is null;
  if pre = 'supervisor' then return; end if;
  if coalesce((bp_sale_rules()->'movecat'->>'staff')::boolean, false) and bp_can('products', 'edit') then return; end if;
  perform bp_raise('FORBIDDEN');
end $$;

-- products:moveCategory {items: [{id, to}], set_brand} -> {moved, log_id}. A main product takes its variants.
create or replace function bp_products_move_category(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare it jsonb; c categories; p products; r products; br text; undo jsonb := '[]'; names jsonb := '[]'; n int := 0; lid uuid;
begin
  perform bp_movecat_gate();
  if jsonb_typeof(a->'items') <> 'array' or jsonb_array_length(a->'items') not between 1 and 2000 then perform bp_raise('INVALID_INPUT'); end if;
  for it in select * from jsonb_array_elements(a->'items') loop
    if bp_uuid_or_null(it->>'id') is null or bp_uuid_or_null(it->>'to') is null then perform bp_raise('INVALID_INPUT'); end if;
    select * into c from categories where id = bp_uuid_or_null(it->>'to') and deleted_at is null;
    if c.id is null then perform bp_raise('NOT_FOUND'); end if;
    select * into p from products where id = bp_uuid_or_null(it->>'id') and deleted_at is null for update;
    if p.id is null or p.parent_id is not null then perform bp_raise('NOT_FOUND'); end if;
    br := case when coalesce((a->>'set_brand')::boolean, false) and c.parent_id is not null then c.name_ar end;
    for r in select * from products x where (x.id = p.id or x.parent_id = p.id) and x.deleted_at is null for update loop
      if r.category_id is not distinct from c.id and (br is null or r.brand is not distinct from br) then continue; end if;
      undo := undo || jsonb_build_object('id', r.id, 'category_id', r.category_id, 'brand', r.brand);
      update products set category_id = c.id, brand = coalesce(br, brand),
        updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = r.id;
    end loop;
    n := n + 1;
    if jsonb_array_length(names) < 20 then names := names || to_jsonb(p.name); end if;
  end loop;
  if jsonb_array_length(undo) = 0 then return jsonb_build_object('moved', 0, 'log_id', null); end if;
  lid := bp_log('product.move_category', 'edit', 'category', c.id::text, c.name_ar,
    jsonb_build_object('moved', n, 'names', names, 'set_brand', coalesce((a->>'set_brand')::boolean, false), 'undo', undo));
  return jsonb_build_object('moved', n, 'log_id', lid);
end $$;

-- products:moveCategoryUndo {log_id} -> {restored} (within 7 days, once)
create or replace function bp_products_move_category_undo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l activity_log; it jsonb; n int := 0;
begin
  perform bp_movecat_gate();
  select * into l from activity_log where id = bp_uuid_or_null(a->>'log_id') and action = 'product.move_category';
  if l.id is null then perform bp_raise('NOT_FOUND'); end if;
  if l.at < now() - interval '7 days' then perform bp_raise('UNDO_EXPIRED'); end if;
  if exists (select 1 from activity_log x where x.action = 'product.move_category_undo' and x.ref_id = l.id) then perform bp_raise('UNDO_DONE'); end if;
  for it in select * from jsonb_array_elements(coalesce(l.details->'undo', '[]')) loop
    update products set category_id = nullif(it->>'category_id', '')::uuid, brand = it->>'brand',
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where id = bp_uuid_or_null(it->>'id') and deleted_at is null;
    if found then n := n + 1; end if;
  end loop;
  perform bp_log('product.move_category_undo', 'edit', 'category', l.entity_id, l.entity_label, jsonb_build_object('restored', n), 'info', l.id);
  return jsonb_build_object('restored', n);
end $$;

do $$ declare f text; begin
  foreach f in array array['bp_movecat_gate()','bp_products_move_category(jsonb)','bp_products_move_category_undo(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
