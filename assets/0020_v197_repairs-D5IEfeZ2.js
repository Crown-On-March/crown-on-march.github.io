const e=`-- 0020: Board Phone POS 1.9.7 — the maintenance board "الصيانة" (preview f5), mirror of electron/repairs.js.
--   * repairs: one ticket per device (R-A-0001 on the shop PC, R-W-0001 from the web), status booked / received /
--     waiting (approval or part) / repairing / ready / delivered / cancelled, its history as JSON text, the parts as
--     JSON text [{product_id, name, qty, price}], the labour price, and a random tracking token for r.html#<token>.
--   * Permissions use the customers area: view = the board; add = new tickets and moving them along; edit = change a
--     ticket, cancel it; delete = delete it.
--   * "Deliver + invoice": bp_sales_create takes repairId; the labour line (repair: true) sells at the ticket's
--     price without edit_price, and the ticket becomes delivered with the sale (parts leave the stock as sale lines).
--   * bp_repair_track (anon): the customer's tracking page, read-only, no names or phone.
--   * repair_settings (Settings › Maintenance) joins the shop settings.
--   The sync of repairs (bp_sync_tables / cols / push) and sync_rules 19 are in 0029_v197_sync.sql.
create table if not exists repairs (
  id uuid primary key,
  device_code text not null default 'W',
  repair_no int not null,
  contact_id uuid,
  customer_name text not null, customer_phone text,
  device text not null, issue text, serial text, passcode text, accessories text, device_condition text,
  status text not null default 'received' check (status in ('booked','received','waiting','repairing','ready','delivered','cancelled')),
  waiting_for text,
  estimate bigint, price bigint not null default 0,
  tech_id uuid, tech_name text,
  booked_at text, received_at text, ready_at text, delivered_at text,
  sale_id uuid,
  parts text not null default '[]', history text not null default '[]',
  note text, track text,
  created_by uuid, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id(),
  unique (device_code, repair_no));
create index if not exists repairs_sync_xid on repairs(sync_xid);
create index if not exists repairs_status on repairs(status);
create unique index if not exists repairs_track on repairs(track) where track is not null;
alter table repairs enable row level security;
revoke all on repairs from anon, authenticated;
create or replace trigger repairs_xid before update on repairs for each row execute function bp_touch_xid();
insert into invoice_counters values ('RW', 1) on conflict do nothing;

create or replace function bp_repair_label(dev text, no int) returns text language sql immutable set search_path = public as
$$ select 'R-' || coalesce(dev, 'A') || '-' || lpad(no::text, 4, '0') $$;
create or replace function bp_json_arr(v text) returns jsonb language plpgsql immutable set search_path = public as $$
declare j jsonb;
begin
  begin j := coalesce(v, '[]')::jsonb; exception when others then return '[]'::jsonb; end;
  return case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end;
end $$;
create or replace function bp_repair_json(r repairs) returns jsonb language sql stable set search_path = public as $$
  select (to_jsonb(r) - 'sync_xid') || jsonb_build_object('parts', bp_json_arr(r.parts), 'history', bp_json_arr(r.history),
           'label', bp_repair_label(r.device_code, r.repair_no), 'parts_total', pt.t, 'total', r.price + pt.t)
  from (select coalesce(sum((x->>'price')::bigint * (x->>'qty')::int), 0)::bigint t from jsonb_array_elements(bp_json_arr(r.parts)) x) pt
$$;
create or replace function bp_repair_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select case when value ~ '^\\s*\\{' then value::jsonb end from settings where key = 'repair_settings'), '{}'::jsonb)
$$;
create or replace function bp_me_name() returns text language sql stable security definer set search_path = public as $$
  select coalesce((select display_name from profiles where user_id = auth.uid()), 'المالك')
$$;

-- {status?, q?, all?} -> {repairs, stats}
create or replace function bp_repairs_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare st text := nullif(trim(coalesce(a->>'status', '')), ''); q text := nullif(trim(coalesce(a->>'q', '')), '');
  qd text; al boolean := coalesce((a->>'all')::boolean, false); today text := bp_today(); ms text := left(bp_today(), 7) || '-01';
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'view');
  qd := regexp_replace(coalesce(q, ''), '\\D', '', 'g');
  return jsonb_build_object(
    'repairs', coalesce((select jsonb_agg(bp_repair_json(r) order by r.created_at desc, r.id) from repairs r
       where r.deleted_at is null
         and (al or r.status in ('booked','received','waiting','repairing','ready'))
         and (st is null or r.status = st)
         and (q is null or bp_repair_label(r.device_code, r.repair_no) ilike '%' || q || '%' or r.customer_name ilike '%' || q || '%'
              or r.device ilike '%' || q || '%' or r.issue ilike '%' || q || '%' or r.serial ilike '%' || q || '%' or r.tech_name ilike '%' || q || '%'
              or (length(qd) >= 3 and (regexp_replace(coalesce(r.customer_phone, ''), '\\D', '', 'g') like '%' || qd || '%')))), '[]'::jsonb),
    'stats', (select jsonb_build_object(
        'in_shop', count(*) filter (where status in ('received','waiting','repairing','ready')),
        'ready', count(*) filter (where status = 'ready'),
        'booked_today', count(*) filter (where status = 'booked' and left(booked_at, 10) = today),
        'month_income', coalesce(sum(price) filter (where status = 'delivered' and left(delivered_at, 10) >= ms), 0),
        'month_count', count(*) filter (where status = 'delivered' and left(delivered_at, 10) >= ms))
      from repairs where deleted_at is null));
end $$;

create or replace function bp_repairs_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare rid uuid := bp_uuid_or_null(coalesce(a->>'id', a#>>'{}')); res jsonb;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'view');
  select bp_repair_json(r) into res from repairs r where r.id = rid and r.deleted_at is null;
  if res is null then perform bp_raise('NOT_FOUND'); end if;
  return res;
end $$;

-- [{product_id?, name, qty, price}] -> the clean list (a catalogue part sells at its catalogue price)
create or replace function bp_repair_parts(v jsonb) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare x jsonb; p products; out jsonb := '[]'; qty int; pr bigint; nm text;
begin
  if v is null or jsonb_typeof(v) = 'null' then return '[]'; end if;
  if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) > 30 then perform bp_raise('INVALID_INPUT'); end if;
  for x in select value from jsonb_array_elements(v) loop
    qty := round(bp_num_or(x->>'qty', 'INVALID_QTY'));
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    if nullif(x->>'product_id', '') is not null then
      select * into p from products where id = bp_uuid_or_null(x->>'product_id') and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      out := out || jsonb_build_object('product_id', p.id, 'name', p.name, 'qty', qty, 'price', p.price);
    else
      nm := nullif(trim(coalesce(x->>'name', '')), '');
      if nm is null then perform bp_raise('NAME_REQUIRED'); end if;
      pr := round(bp_num_or(x->>'price', 'INVALID_PRICE'));
      if pr is null or pr < 0 then perform bp_raise('INVALID_PRICE'); end if;
      out := out || jsonb_build_object('product_id', null, 'name', left(nm, 80), 'qty', qty, 'price', pr);
    end if;
  end loop;
  return out;
end $$;

create or replace function bp_repairs_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare rid uuid := bp_uuid_or_null(a->>'id'); old repairs; nm text := nullif(trim(coalesce(a->>'customer_name', '')), '');
  dv text := nullif(trim(coalesce(a->>'device', '')), ''); ph text; pr bigint; es bigint; st text; no int; parts jsonb; ba text; cfg jsonb := bp_repair_cfg();
begin
  perform bp_require(array['owner','staff']);
  if (a->>'id') is not null and rid is null then perform bp_raise('INVALID_ID'); end if;
  if rid is not null then
    select * into old from repairs where id = rid and deleted_at is null;
    if old.id is null then perform bp_raise('NOT_FOUND'); end if;
  end if;
  perform bp_need('customers', case when old.id is not null then 'edit' else 'add' end);
  if nm is null then perform bp_raise('NAME_REQUIRED'); end if;
  if dv is null then perform bp_raise('DEVICE_REQUIRED'); end if;
  ph := bp_phone_clean(a->>'customer_phone');
  if coalesce((cfg->>'require_phone')::boolean, false) and ph is null then perform bp_raise('PHONE_REQUIRED'); end if;
  pr := case when coalesce(a->>'price', '') = '' then coalesce(old.price, 0) else round(bp_num_or(a->>'price', 'INVALID_PRICE')) end;
  es := case when coalesce(a->>'estimate', '') = '' then null else round(bp_num_or(a->>'estimate', 'INVALID_PRICE')) end;
  if pr < 0 or es < 0 then perform bp_raise('INVALID_PRICE'); end if;
  ba := nullif(trim(coalesce(a->>'booked_at', '')), '');
  if ba is not null then
    if ba !~ '^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2})?)?' then perform bp_raise('INVALID_DATE'); end if;
    ba := left(replace(ba, ' ', 'T'), 16);
  end if;
  if length(coalesce(a->>'issue', '')) > 500 or length(coalesce(a->>'note', '')) > 500 or length(coalesce(a->>'accessories', '')) > 500
     or length(coalesce(a->>'device_condition', '')) > 500
     or length(coalesce(a->>'serial', '')) > 60 or length(coalesce(a->>'passcode', '')) > 60 or length(coalesce(a->>'tech_name', '')) > 60 then
    perform bp_raise('TOO_LONG');
  end if;
  parts := case when old.id is not null and not (a ? 'parts') then bp_json_arr(old.parts) else bp_repair_parts(a->'parts') end;
  if old.id is not null then
    if old.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
    update repairs set contact_id = bp_uuid_or_null(a->>'contact_id'), customer_name = left(nm, 80), customer_phone = ph, device = left(dv, 80),
      issue = nullif(trim(coalesce(a->>'issue', '')), ''), serial = nullif(trim(coalesce(a->>'serial', '')), ''),
      passcode = nullif(trim(coalesce(a->>'passcode', '')), ''), accessories = nullif(trim(coalesce(a->>'accessories', '')), ''),
      device_condition = nullif(trim(coalesce(a->>'device_condition', '')), ''),
      estimate = es, price = pr, tech_id = bp_uuid_or_null(a->>'tech_id'), tech_name = nullif(trim(coalesce(a->>'tech_name', '')), ''),
      booked_at = ba, note = nullif(trim(coalesce(a->>'note', '')), ''), parts = parts::text,
      updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = old.id;
  else
    st := case when a->>'status' = 'booked' then 'booked' else 'received' end;
    if st = 'booked' and ba is null then perform bp_raise('DATE_REQUIRED'); end if;
    update invoice_counters set next_no = next_no + 1 where device_code = 'RW' returning next_no - 1 into no;
    rid := coalesce(rid, gen_random_uuid());
    insert into repairs(id, device_code, repair_no, contact_id, customer_name, customer_phone, device, issue, serial, passcode, accessories, device_condition, status,
                        estimate, price, tech_id, tech_name, booked_at, received_at, parts, history, note, track, created_by, created_by_name)
    values (rid, 'W', no, bp_uuid_or_null(a->>'contact_id'), left(nm, 80), ph, left(dv, 80), nullif(trim(coalesce(a->>'issue', '')), ''),
            nullif(trim(coalesce(a->>'serial', '')), ''), nullif(trim(coalesce(a->>'passcode', '')), ''), nullif(trim(coalesce(a->>'accessories', '')), ''),
            nullif(trim(coalesce(a->>'device_condition', '')), ''), st, es, pr, bp_uuid_or_null(a->>'tech_id'), nullif(trim(coalesce(a->>'tech_name', '')), ''), ba,
            case when st = 'received' then bp_now_local() end, parts::text,
            jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'status', st, 'by', bp_me_name()))::text,
            nullif(trim(coalesce(a->>'note', '')), ''), encode(gen_random_bytes(12), 'base64'), auth.uid(), bp_me_name());
    -- base64url, as the PC makes it
    update repairs set track = translate(rtrim(track, '='), '+/', '-_') where id = rid;
  end if;
  return (select bp_repair_json(r) from repairs r where r.id = rid);
end $$;

-- {id, status, waiting_for?, note?} -> {repair}. Cancelling needs customers.edit; delivered comes with the sale.
create or replace function bp_repairs_status(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r repairs; st text := coalesce(a->>'status', ''); wf text; h jsonb; at text := bp_now_local();
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'add');
  select * into r from repairs where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if st not in ('booked','received','waiting','repairing','ready','delivered','cancelled') or st = r.status then perform bp_raise('INVALID_STATUS'); end if;
  if r.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  if st in ('delivered','cancelled') then perform bp_need('customers', 'edit'); end if;
  wf := case when st = 'waiting' then case when a->>'waiting_for' in ('approval','part') then a->>'waiting_for' else 'approval' end end;
  h := jsonb_strip_nulls(jsonb_build_object('at', at, 'status', st, 'by', bp_me_name(), 'waiting_for', wf, 'note', left(nullif(trim(coalesce(a->>'note', '')), ''), 200)));
  h := bp_json_arr(r.history) || jsonb_build_array(h);
  if jsonb_array_length(h) > 60 then h := (select jsonb_agg(x order by o) from jsonb_array_elements(h) with ordinality e(x, o) where o > jsonb_array_length(h) - 60); end if;
  update repairs set status = st, waiting_for = wf, history = h::text,
    received_at = case when st = 'received' then coalesce(received_at, at) else received_at end,
    ready_at = case when st = 'ready' then coalesce(ready_at, at) else ready_at end,
    delivered_at = case when st = 'delivered' then coalesce(delivered_at, at) else delivered_at end,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;

create or replace function bp_repairs_delete(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare rid uuid := bp_uuid_or_null(coalesce(a->>'id', a#>>'{}')); r repairs;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('customers', 'delete');
  select * into r from repairs where id = rid and deleted_at is null;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r.status = 'delivered' then perform bp_raise('REPAIR_CLOSED'); end if;
  update repairs set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = rid;
  return jsonb_build_object('id', rid, 'deleted', true);
end $$;

-- {id} -> {repair, lines}: what the POS sells for "deliver + invoice"
create or replace function bp_repairs_sale_lines(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; lines jsonb := '[]'; x jsonb;
begin
  perform bp_need('pos', 'add');
  select bp_repair_json(t) into r from repairs t where t.id = bp_uuid_or_null(coalesce(a->>'id', a#>>'{}')) and t.deleted_at is null;
  if r is null then perform bp_raise('NOT_FOUND'); end if;
  if r->>'status' in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  if (r->>'price')::bigint > 0 then
    lines := lines || jsonb_build_object('repair', true, 'name', 'صيانة ' || (r->>'device') || ' · ' || (r->>'label'), 'price', (r->>'price')::bigint, 'qty', 1);
  end if;
  for x in select value from jsonb_array_elements(r->'parts') loop
    lines := lines || jsonb_build_object('productId', x->'product_id', 'name', x->>'name', 'price', (x->>'price')::bigint, 'qty', (x->>'qty')::int, 'part', true);
  end loop;
  return jsonb_build_object('repair', r, 'lines', lines);
end $$;

-- the customer's tracking page (anon): the ticket's progress, without names, phone or passcode; null when unknown
-- or when the shop turned the tracking link off
create or replace function bp_repair_track(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare tok text := coalesce(a->>'token', ''); r repairs; cfg jsonb := bp_repair_cfg(); res jsonb;
begin
  if tok !~ '^[A-Za-z0-9_-]{16,32}$' then return null; end if;
  if coalesce((cfg->>'track_link')::boolean, true) = false then return null; end if;
  select * into r from repairs where track = tok and deleted_at is null;
  if r.id is null then return null; end if;
  select jsonb_build_object('label', bp_repair_label(r.device_code, r.repair_no), 'device', r.device, 'status', r.status, 'waiting_for', r.waiting_for,
           'booked_at', r.booked_at, 'received_at', r.received_at, 'ready_at', r.ready_at, 'delivered_at', r.delivered_at,
           'total', case when r.status in ('ready','delivered') then (bp_repair_json(r)->>'total')::bigint end,
           'history', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('at', x->>'at', 'status', x->>'status', 'waiting_for', x->>'waiting_for')) order by o)
                                from jsonb_array_elements(bp_json_arr(r.history)) with ordinality e(x, o)), '[]'::jsonb),
           'warranty_days', coalesce((cfg->>'warranty_days')::int, 30))
         -- the device receipt (Settings › Repairs show_receipt): what was handed over, never the passcode; IMEI masked
         || case when coalesce((cfg->>'show_receipt')::boolean, true) then jsonb_strip_nulls(jsonb_build_object(
              'receipt', true, 'issue', r.issue, 'accessories', r.accessories, 'device_condition', r.device_condition, 'estimate', r.estimate,
              'serial', case when length(r.serial) > 6 then left(r.serial, 5) || repeat('•', length(r.serial) - 9) || right(r.serial, 4) end,
              'tech_name', case when coalesce((cfg->>'show_tech')::boolean, false) then r.tech_name end,
              'terms', cfg->>'terms')) else '{}'::jsonb end
    into res;
  return jsonb_build_object('repair', res,
    'shop', (select coalesce(jsonb_object_agg(key, value), '{}') from settings where key in ('shop_name_ar','shop_name_en','phone','address')));
end $$;

-- ============================================================================ settings: repair_settings
create or replace function bp_setting_check(k text, v text) returns text language plpgsql immutable set search_path = public as $$
declare j jsonb; m record;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules', 'device_types', 'vault_rules', 'invoice_send', 'repair_settings') then
    if v is null or length(v) > 8000 then perform bp_raise('TEMPLATE_INVALID'); end if;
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
    if k = 'vault_rules' and jsonb_typeof(coalesce(j->'rules', '[]')) <> 'array' then perform bp_raise('TEMPLATE_INVALID'); end if;
    if k = 'invoice_send' then
      -- links are https only; the link validity is 1 day to 5 years
      if coalesce(j->>'maps_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'maps_url', '')) > 400
         or coalesce(j->>'review_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'review_url', '')) > 400
         or coalesce(j->>'base_url', '') !~ '^(https://[^[:space:]"<>]+)?$' or length(coalesce(j->>'base_url', '')) > 200
         or (j ? 'link_days' and (jsonb_typeof(j->'link_days') <> 'number' or (j->>'link_days')::numeric not between 1 and 1825)) then
        perform bp_raise('TEMPLATE_INVALID');
      end if;
    end if;
    if k = 'repair_settings' then
      -- 1.9.7: the same rules as shared/repairs.mjs checkRepairSettings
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

create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text; old text; ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}';
  allowed constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width',
                                   'invoice_template','invoice_logo','report_templates','attendance_settings','card_settings','sales_rules','invoice_send',
                                   'repair_settings'];
begin
  perform bp_require(array['owner','staff']);
  if jsonb_typeof(a) <> 'object' or not exists (select 1 from jsonb_object_keys(a) x where x = any(allowed)) then
    return bp_settings_get(); -- e.g. only the (per-device) language
  end if;
  perform bp_need('settings', 'edit');
  perform set_config('bp.nolog', '1', true);
  for k, v in select * from jsonb_each_text(a) loop
    if not k = any(allowed) then continue; end if;
    v := bp_setting_check(k, v);
    select value into old from settings where key = k;
    if found and old is not distinct from v then continue; end if;
    insert into settings(key, value, updated_at) values (k, v, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
    ch := ch || k;
    b := b || jsonb_build_object(k, case when k = 'invoice_logo' and coalesce(old, '') <> '' then '[logo]' else old end);
    af := af || jsonb_build_object(k, case when k = 'invoice_logo' and coalesce(v, '') <> '' then '[logo]' else v end);
  end loop;
  perform set_config('bp.nolog', '', true);
  if array_length(ch, 1) > 0 then
    perform bp_log('settings.update', 'settings', 'settings', null, array_to_string(ch, ', '), jsonb_build_object('before', b, 'after', af));
  end if;
  return bp_settings_get();
end $$;

-- ============================================================================ sales: deliver + invoice (0011 + repairId)
create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('pos', 'add');
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]'; n int := 0; ts timestamptz; pm text := coalesce(a->>'paymentMethod', '');
  can_price boolean := r = 'owner' or bp_lim_bool('edit_price'); pct bigint; appr uuid := bp_uuid_or_null(a->>'approvalId');
  card jsonb := null; cs jsonb; cr jsonb := a->'credit'; camt bigint := 0; bal bigint; cn adjustments;
  cash jsonb := a->'cash'; crec bigint; cchg bigint; cpart bigint := 0; due bigint;
  rp repairs; rp_used boolean := false; rp_line boolean;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  rate := bp_vat_rate();
  -- 1.9.7: "deliver + invoice" of a repair ticket
  if nullif(a->>'repairId', '') is not null then
    select * into rp from repairs where id = bp_uuid_or_null(a->>'repairId') and deleted_at is null for update;
    if rp.id is null then perform bp_raise('NOT_FOUND'); end if;
    if rp.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  end if;
  for it in select value from jsonb_array_elements(a->'items') with ordinality order by ordinality loop
    qty := round((it->>'qty')::numeric);
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    p := null; cost := 0; nm := it->>'name';
    -- the ticket's labour line sells at the ticket's price without edit_price (once, qty 1)
    rp_line := rp.id is not null and not rp_used and coalesce((it->>'repair')::boolean, false) and nullif(it->>'productId', '') is null
               and qty = 1 and round((it->>'price')::numeric) = rp.price;
    if rp_line then
      rp_used := true;
    elsif nullif(it->>'productId', '') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      nm := p.name; cost := p.cost;
    elsif not can_price then
      -- a custom item has a free price (spec 4.3: needs limits.edit_price)
      perform bp_raise('CUSTOM_ITEM_OWNER_ONLY');
    end if;
    price := coalesce(round((it->>'price')::numeric), p.price);
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    if not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm);
  end loop;
  disc := greatest(0, least(coalesce(round((a->>'discount')::numeric), 0), sub));
  if r <> 'owner' and disc > 0 then
    if not bp_can('pos', 'edit') then
      disc := 0; -- no discount right: ignored, as 1.2 did for staff
    else
      pct := bp_lim_int('max_discount_pct');
      if disc * 100 > sub * pct then
        if appr is null then
          return bp_need_approval('discount', disc, (sub * pct) / 100, jsonb_build_object('subtotal', sub, 'discount', disc));
        end if;
        perform bp_approval_use(appr, 'discount', disc, sid);
      end if;
    end if;
  end if;
  tot := sub - disc;
  if pm = 'card' then
    cs := bp_json_setting('card_settings');
    card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                     and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
  end if;
  if jsonb_typeof(cr) = 'object' and coalesce(bp_num_or(cr->>'amount', 'INVALID_INPUT'), 0) > 0 then
    camt := round(bp_num_or(cr->>'amount', 'INVALID_INPUT'));
    select * into cn from adjustments
     where id = bp_adj_find(cr->>'ref') and doc_type = 'CN' and method in ('store_credit','exchange') and deleted_at is null for update;
    if cn.id is null then perform bp_raise('CREDIT_NOT_FOUND'); end if;
    bal := cn.total - bp_credit_used(cn.id);
    if camt > least(bal, tot) then perform bp_raise('CREDIT_INSUFFICIENT'); end if;
  end if;
  -- 1.4 cash screen: the cash handed over and the change; with card_part the rest went on a card (split)
  if pm = 'cash' and jsonb_typeof(cash) = 'object' then
    due := tot - camt;
    crec := round(bp_num_or(cash->>'received', 'INVALID_INPUT'));
    cpart := coalesce(round(bp_num_or(cash->>'card_part', 'INVALID_INPUT')), 0);
    if crec is null or crec < 0 or crec > 100000000 or cpart < 0 then perform bp_raise('INVALID_INPUT'); end if;
    if cpart > 0 then
      if crec + cpart <> due then perform bp_raise('INVALID_INPUT'); end if;
      cs := bp_json_setting('card_settings');
      card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                       and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
      cchg := 0;
    else
      if crec < due then perform bp_raise('CASH_SHORT'); end if;
      cchg := crec - due;
    end if;
  end if;
  vat := bp_jsround(tot * rate / (100 + rate));
  update invoice_counters set next_no = next_no + 1 where device_code = 'W' returning next_no - 1 into no;
  insert into sales(id, device_code, invoice_no, customer_name, subtotal, discount, total, vat, vat_rate, cost_total, payment_method, status, note, sold_at, created_by,
                    card_provider, card_type, card_last4, card_approval, card_rrn, card_terminal, card_entry, credit_applied, credit_ref,
                    cash_received, cash_change, card_part)
  values (sid, 'W', no, nullif(a->>'customerName', ''), sub, disc, tot, vat, rate, ctot, pm, 'paid', nullif(a->>'note', ''), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, cn.id,
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc,
                                                      'card_last4', card->>'last4', 'credit', nullif(camt, 0),
                                                      'cash_received', crec, 'change', cchg, 'card_part', nullif(cpart, 0),
                                                      'credit_label', case when cn.id is not null then bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no) end,
                                                      'approval_id', appr,
                                                      'repair', case when rp.id is not null then bp_repair_label(rp.device_code, rp.repair_no) end)));
  if rp.id is not null then
    update repairs set status = 'delivered', waiting_for = null, sale_id = sid, delivered_at = bp_now_local(),
      history = (bp_json_arr(history) || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'status', 'delivered', 'by', bp_me_name(), 'sale_id', sid)))::text,
      updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = rp.id;
  end if;
  return bp_sale_json(sid, bp_see_cost());
end $$;


do $$ declare f text; begin
  foreach f in array array['bp_repair_label(text,integer)','bp_json_arr(text)','bp_repair_json(repairs)','bp_repair_cfg()','bp_me_name()',
                           'bp_repair_parts(jsonb)','bp_setting_check(text,text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_repairs_list(jsonb)','bp_repairs_get(jsonb)','bp_repairs_save(jsonb)','bp_repairs_status(jsonb)','bp_repairs_delete(jsonb)',
                           'bp_repairs_sale_lines(jsonb)','bp_settings_save(jsonb)','bp_sales_create(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
revoke all on function bp_repair_track(jsonb) from public;
grant execute on function bp_repair_track(jsonb) to anon, authenticated;
`;export{e as default};
