const e=`-- 3.4.3 fix (2026-12-11): sales_rules holds every feature's shop options and reached ~7 900 characters in 3.4, so any
-- Settings save that added to it (sale page customisation, roles, account...) passed the 8 000-character cap and
-- failed with TEMPLATE_INVALID. sales_rules may now be up to 64 000 characters (mirror of electron/repo.js
-- SETTING_MAX); every other JSON setting keeps 8 000 (repair_settings' device list relies on it). Same body as before
-- otherwise.
create or replace function bp_setting_check(k text, v text) returns text
language plpgsql immutable set search_path = public as $$
declare j jsonb; m record;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules', 'device_types', 'vault_rules', 'invoice_send', 'repair_settings') then
    if v is null or length(v) > (case when k = 'sales_rules' then 64000 else 8000 end) then perform bp_raise('TEMPLATE_INVALID'); end if;
    begin j := v::jsonb; exception when others then perform bp_raise('TEMPLATE_INVALID'); end;
    if jsonb_typeof(j) <> 'object' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_template' then -- ZATCA: the QR code is always printed
      j := j || jsonb_build_object('show', (case when jsonb_typeof(j->'show') = 'object' then j->'show' else '{}' end) || '{"qr":true}');
    end if;
    if k = 'attendance_settings' then
      if (j ? 'auto_out_after_min' and (jsonb_typeof(j->'auto_out_after_min') <> 'number' or (j->>'auto_out_after_min')::numeric not between 0 and 720))
         or (j ? 'geofence_radius_m' and (jsonb_typeof(j->'geofence_radius_m') <> 'number' or (j->>'geofence_radius_m')::numeric not between 10 and 5000))
         or (j ? 'auto_out_time' and coalesce(j->>'auto_out_time', '') not in ('shift_end', 'last_activity'))
         or (j ? 'web_limit' and coalesce(j->>'web_limit', '') not in ('location', 'none', 'wifi'))
         or (j ? 'edit_roles' and jsonb_typeof(j->'edit_roles') <> 'array') then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'device_types' and jsonb_typeof(j->'types') <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'sales_rules' then perform bp_sales_rules_check(j); end if; -- 1.9.8
    if k = 'vault_rules' and jsonb_typeof(coalesce(j->'rules', '[]')) <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_send' then
      if coalesce(j->>'maps_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'maps_url', '')) > 400
         or coalesce(j->>'review_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'review_url', '')) > 400
         or coalesce(j->>'base_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'base_url', '')) > 200
         or (j ? 'link_days' and (jsonb_typeof(j->'link_days') <> 'number' or (j->>'link_days')::numeric not between 1 and 1825)) then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'repair_settings' then
      if (j ? 'warranty_days' and (jsonb_typeof(j->'warranty_days') <> 'number' or (j->>'warranty_days')::numeric not between 0 and 730
                                    or (j->>'warranty_days')::numeric <> round((j->>'warranty_days')::numeric)))
         or (j ? 'old_days' and (jsonb_typeof(j->'old_days') <> 'number' or (j->>'old_days')::numeric not between 1 and 60
                                 or (j->>'old_days')::numeric <> round((j->>'old_days')::numeric)))
         or (j ? 'terms' and (jsonb_typeof(j->'terms') <> 'string' or length(j->>'terms') > 1500))
         or exists (select 1 from unnest(array['track_link','ask_whatsapp','require_phone','ask_passcode','ask_serial','ask_condition','show_receipt','show_tech']) x
                     where j ? x and jsonb_typeof(j->x) <> 'boolean')
         or (j ? 'notify' and jsonb_typeof(j->'notify') <> 'object')
         or (j ? 'messages' and jsonb_typeof(j->'messages') <> 'object') then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
      if jsonb_typeof(j->'messages') = 'object' then
        for m in select key, value from jsonb_each(j->'messages') loop
          if m.key not in ('booked','received','waiting','repairing','ready','delivered','cancelled')
             or jsonb_typeof(m.value) <> 'string' or length(m.value #>> '{}') > 600 then
            perform bp_raise('TEMPLATE_INVALID');
          end if;
        end loop;
      end if;
    end if;
    return j::text;
  elsif k = 'invoice_logo' then
    v := coalesce(v, '');
    if v = '' then return ''; end if;
    if length(v) > 120000 then perform bp_raise('LOGO_TOO_LARGE'); end if;
    if v !~ '^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$' then perform bp_raise('TEMPLATE_INVALID'); end if;
    return v;
  end if;
  return v;
end $$;
`;export{e as default};
