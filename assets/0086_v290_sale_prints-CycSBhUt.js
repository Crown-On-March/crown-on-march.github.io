const e=`-- 0086 (2.9 Tools › «مطبوعات العروض», approved previews sale-prints 1-3, 2026-12-09): the shop's own sale print PDFs
-- live in the attachments bucket at saleprints/<uuid>/<name>.pdf. The owner (and the shop PC, role device) uploads
-- them as before (owner / device: whole bucket); every staff member may now READ them, so the cashier can open and
-- print the shop's files on any device. Staff still cannot upload or list anything else. Their list (names, paths)
-- is the synced setting sales_rules.saleprints.files (no table, no change to sales_rules: the cloud keeps unknown keys).
-- Re-runnable (create or replace). Everything else is 0007's function unchanged.
create or replace function bp_private.attachment_ok(obj text, for_write boolean, obj_owner text default null) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role(); me profiles; top text; oid_txt text; v_id uuid; n int; mine boolean;
begin
  if r in ('owner', 'device') then return true; end if;
  if r is distinct from 'staff' then return false; end if;
  -- 2.9: the shop's sale print files, read only
  if obj ~* '^saleprints/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9._-]{1,90}\\.pdf$' then
    return not for_write;
  end if;
  -- staff: exactly <folder>/<uuid>/<file>
  top := split_part(obj, '/', 1); oid_txt := split_part(obj, '/', 2);
  if oid_txt !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or split_part(obj, '/', 3) = '' or split_part(obj, '/', 4) <> '' then return false; end if;
  v_id := oid_txt::uuid;
  select * into me from profiles where user_id = auth.uid();
  if top = 'expenses' then
    if for_write and not coalesce(me.can_expenses, false) then return false; end if;
    select count(*), bool_or(created_by = auth.uid() and deleted_at is null) into n, mine from expenses where id = v_id;
  elsif top = 'purchases' and to_regclass('public.purchases') is not null then
    if not coalesce((to_jsonb(me) ->> 'can_purchase')::boolean, false) then return false; end if;
    execute 'select count(*), bool_or(created_by = $2 and deleted_at is null) from public.purchases where id = $1'
      into n, mine using v_id, auth.uid();
  else
    return false;
  end if;
  -- a file for a row that doesn't exist yet may be uploaded (the app picks the id, uploads, then saves)
  -- and read back by its uploader only; once the row exists only its creator gets in.
  if n = 0 then return for_write or obj_owner = auth.uid()::text; end if;
  return coalesce(mine, false);
end $$;
revoke all on function bp_private.attachment_ok(text, boolean, text) from public, anon;
grant execute on function bp_private.attachment_ok(text, boolean, text) to authenticated;
`;export{e as default};
