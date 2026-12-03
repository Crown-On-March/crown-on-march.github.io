const e=`-- 1.9.8 (brand): Crown On March look of the sign-in pages (shared/brand.mjs).
--  * sales_rules.brand {logo auto|signin|invoice|none, size s|m|l, name bool, bg space|plain} checked by bp_brand_check
--  * new setting signin_logo: an optional light version of the shop logo for the dark sign-in page (same rules as invoice_logo)
-- Safe to run twice.

create or replace function bp_brand_check(b jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if b is null or jsonb_typeof(b) = 'null' then return; end if;
  if jsonb_typeof(b) <> 'object'
     or (b ? 'logo' and coalesce(b->>'logo', '') not in ('auto','signin','invoice','none'))
     or (b ? 'size' and coalesce(b->>'size', '') not in ('s','m','l'))
     or (b ? 'bg' and coalesce(b->>'bg', '') not in ('space','plain'))
     or (b ? 'name' and jsonb_typeof(b->'name') <> 'boolean') then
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
  perform bp_orders_check(j->'orders'); -- f2
  perform bp_calendar_check(j->'calendar'); -- f3
  perform bp_brand_check(j->'brand'); -- 1.9.8 brand
end $$;

create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text; old text; ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}';
  allowed constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width',
                                   'invoice_template','invoice_logo','report_templates','attendance_settings','card_settings','sales_rules','invoice_send',
                                   'repair_settings','signin_logo'];
begin
  perform bp_require(array['owner','staff']);
  if jsonb_typeof(a) <> 'object' or not exists (select 1 from jsonb_object_keys(a) x where x = any(allowed)) then
    return bp_settings_get(); -- e.g. only the (per-device) language
  end if;
  perform bp_need('settings', 'edit');
  perform set_config('bp.nolog', '1', true);
  for k, v in select * from jsonb_each_text(a) loop
    if not k = any(allowed) then continue; end if;
    v := bp_setting_check(case when k = 'signin_logo' then 'invoice_logo' else k end, v);
    select value into old from settings where key = k;
    if found and old is not distinct from v then continue; end if;
    insert into settings(key, value, updated_at) values (k, v, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
    ch := ch || k;
    b := b || jsonb_build_object(k, case when k in ('invoice_logo','signin_logo') and coalesce(old, '') <> '' then '[logo]' else old end);
    af := af || jsonb_build_object(k, case when k in ('invoice_logo','signin_logo') and coalesce(v, '') <> '' then '[logo]' else v end);
  end loop;
  perform set_config('bp.nolog', '', true);
  if array_length(ch, 1) > 0 then
    perform bp_log('settings.update', 'settings', 'settings', null, array_to_string(ch, ', '), jsonb_build_object('before', b, 'after', af));
  end if;
  return bp_settings_get();
end $$;
`;export{e as default};
