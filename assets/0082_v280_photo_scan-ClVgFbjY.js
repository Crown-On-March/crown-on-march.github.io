const e=`-- 2.8 «البحث بالكاميرا والتصوير» (approved previews phone-lookup-photo 1-6, 2026-12-08). Mirror of shared/photoscan.mjs,
-- shared/perms.json and electron/photos.js saveProductPhoto. Safe to run twice. Paste after 0081.
--   * permissions: limits.prod_photo «تصوير المنتجات» (take / add a product photo) and limits.prod_photo_replace
--     «استبدال صورة موجودة» (replace or remove one that exists); both missing = allowed (as before). Cashier preset:
--     prod_photo on, prod_photo_replace off (asks a supervisor / owner PIN, per Settings › «قوالب الأدوار»).
--   * bp_product_photos_save checks them (approval kind 'repair', like the other switches) behind a wrapper.
--   * Settings: sales_rules.photo_scan (kept as it is by the cloud; no change needed here).

-- ============================================================================ permissions: the lists (in place)
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_perms_normalize(jsonb)'::regprocedure);
  if position('''prod_photo''' in d) = 0 then
    d := replace(d, '''var_hide'',''bal_see'']', '''var_hide'',''bal_see'',''prod_photo'',''prod_photo_replace'']');
    if position('''prod_photo''' in d) = 0 then raise exception 'bp_perms_normalize: the legacy list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_perm_preset(text)'::regprocedure);
  if position('prod_photo' in d) = 0 then
    d := replace(d, '"var_hide":true,"bal_see":true}', '"var_hide":true,"bal_see":true,"prod_photo":true,"prod_photo_replace":false}');
    d := replace(d, '"var_hide":true,"bal_topup":true,"bal_see":true}', '"var_hide":true,"bal_topup":true,"bal_see":true,"prod_photo":true,"prod_photo_replace":true}');
    if (length(d) - length(replace(d, '"prod_photo_replace"', ''))) / 20 <> 2 then raise exception 'bp_perm_preset: the presets were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_auth_approve(jsonb)'::regprocedure);
  if position('''prod_photo''' in d) = 0 then
    d := replace(d, '''var_many'',''bal_short'')', '''var_many'',''bal_short'',''prod_photo'',''prod_photo_replace'')');
    if position('''prod_photo''' in d) = 0 then raise exception 'bp_auth_approve: the actions list was not found'; end if;
    execute d;
  end if;
end $$;

-- staff on the cashier / supervisor preset: the two new switches of their preset
update staff_access sa set
  perms = bp_perms_normalize(jsonb_set(sa.perms, '{limits}', coalesce(sa.perms->'limits', '{}') || (select jsonb_object_agg(k, bp_perm_preset(sa.preset)->'limits'->k)
              from unnest(array['prod_photo','prod_photo_replace']) k where bp_perm_preset(sa.preset)->'limits' ? k))),
  updated_at = now()
where sa.role = 'staff' and sa.preset in ('cashier','supervisor') and sa.perms ? 'areas'
  and not (coalesce(sa.perms->'limits', '{}') ? 'prod_photo');

-- ============================================================================ the photo save checks the switches
do $$ begin
  if not exists (select 1 from pg_proc where proname = 'bp_product_photos_save_v280' and pronamespace = 'public'::regnamespace) then
    alter function public.bp_product_photos_save(jsonb) rename to bp_product_photos_save_v280;
  end if;
  revoke all on function public.bp_product_photos_save_v280(jsonb) from public, anon, authenticated;
end $$;

-- A switch that is off needs a PIN approval (kind 'repair') naming it; one approval covers the photos taken in its
-- 10 minutes (several products photographed in a row after one PIN), so a used one still counts while not expired.
create or replace function bp_product_photos_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); old text; keys text[] := array['prod_photo']; off text[]; ap approvals;
  appr uuid := bp_uuid_or_null(a->>'approvalId');
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('products', 'edit');
  if bp_role() <> 'owner' and a ? 'photo' then
    select photo into old from product_photos where id = pid and deleted_at is null;
    if nullif(a->>'photo', '') is distinct from old then
      if old is not null then keys := keys || 'prod_photo_replace'::text; end if;
      select coalesce(array_agg(k), '{}') into off from unnest(keys) k where not bp_rep_ok(k);
      if cardinality(off) > 0 then
        if appr is null then
          perform bp_log('limit.exceeded', 'alert', 'approval', null, null, jsonb_build_object('kind', 'repair', 'actions', to_jsonb(off)), 'alert');
          perform bp_raise('APPROVAL_REQUIRED');
        end if;
        select * into ap from approvals
         where id = appr and status in ('approved','used') and requested_by = auth.uid() and kind = 'repair' and expires_at > now() and deleted_at is null
           and coalesce(details->'actions', '[]'::jsonb) @> to_jsonb(off);
        if ap.id is null then perform bp_raise('APPROVAL_INVALID'); end if;
        if ap.status = 'approved' then update approvals set status = 'used', used_ref = pid, updated_at = now() where id = ap.id; end if;
      end if;
    end if;
  end if;
  return bp_product_photos_save_v280(a);
end $$;
revoke all on function bp_product_photos_save(jsonb) from public, anon;
grant execute on function bp_product_photos_save(jsonb) to authenticated;
`;export{e as default};
