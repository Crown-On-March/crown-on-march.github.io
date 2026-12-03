const e=`-- 0014: Board Phone POS 1.7 — sending the invoice to the customer (WhatsApp tap-to-send) through a private link,
-- and the A4 templates. docs/spec-1.7.md.
--
-- Run after 0013_v16.sql. Re-runnable: only \`create ... if not exists\`, \`create or replace\`, \`insert ... on
-- conflict do nothing\` and grants. It never removes a table, a column, a row or a function, so 1.3 – 1.6 apps
-- keep working against it. (0010's grant loop revokes every bp_* function it does not list: if 0010 is ever run
-- again, run 0011, 0012, 0013 and then this file after it.)
--
--   * settings: \`invoice_send\` (JSON: maps / review links, message text, link validity, who may send) is saved
--     like the other JSON settings; \`invoice_link_key\` is a random secret made here once. It is never returned by
--     bp_settings_get and never accepted by bp_settings_save; PCs receive it through the sync pull only.
--   * invoice_links: one row per sale (cloud only, not synced): token = the first 22 characters of
--     base64url(sha256(key || ':' || sale id)). A PC computes the same token offline from the key
--     (electron/invoice-link.js), so the link it prints works once the sale has synced. revoked_at hides a link.
--   * bp_invoice_link: the token of one sale for a signed-in person who may see that sale.
--   * bp_invoice_link_revoke: owner only; hides / shows a link again (logged as invoice.link).
--   * bp_invoice_public: the only function callable without signing in. Given a token it returns that one
--     invoice (phone masked), the shop's details and the footer links; null when the token is unknown, revoked,
--     expired or the sale was deleted. It never lists anything.
--   * bp_log_add accepts the client action invoice.send (category print): "opened in WhatsApp" from a screen.
--   * bp_me reports sync_rules 14: a 1.7 PC holds the invoice_send setting until it sees 14.

-- ============================================================================ the secret of the links
insert into settings(key, value, updated_at)
values ('invoice_link_key', encode(extensions.gen_random_bytes(24), 'hex'), '2000-01-01T00:00:00Z')
on conflict (key) do nothing;

-- the key is made here and never changed by a client: a push or a save from any signed-in session keeps the
-- old value (a rotation, if ever needed, is run by hand without a signed-in user and makes every old link dead)
create or replace function bp_link_key_guard() returns trigger language plpgsql as $$
begin
  if auth.uid() is not null then
    if tg_op = 'DELETE' then return null; end if;
    new.value := old.value;
    new.updated_at := old.updated_at;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists settings_link_key_guard on settings;
create trigger settings_link_key_guard before update or delete on settings
  for each row when (old.key = 'invoice_link_key') execute function bp_link_key_guard();

create or replace function bp_share_token(sid uuid) returns text language sql stable security definer set search_path = public as $$
  select left(translate(encode(extensions.digest((select value from settings where key = 'invoice_link_key') || ':' || sid::text, 'sha256'), 'base64'), '+/', '-_'), 22)
$$;

-- ============================================================================ invoice_links (cloud only)
create table if not exists invoice_links (
  sale_id uuid primary key references sales(id),
  token text not null unique,
  revoked_at timestamptz, revoked_by uuid,
  created_at timestamptz not null default now());
alter table invoice_links enable row level security;
revoke all on invoice_links from anon, authenticated;

create or replace function bp_invoice_link_row() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into invoice_links(sale_id, token) values (new.id, bp_share_token(new.id)) on conflict (sale_id) do nothing;
  return new;
end $$;
create or replace trigger sales_invoice_link after insert on sales for each row execute function bp_invoice_link_row();

-- sales made before 1.7 (no update of sales: their sync cursor stays as it is)
insert into invoice_links(sale_id, token)
select s.id, bp_share_token(s.id) from sales s
where not exists (select 1 from invoice_links l where l.sale_id = s.id)
on conflict do nothing;

-- ============================================================================ shortcut: Ctrl+Shift+W sends the last invoice by WhatsApp
create or replace function bp_shortcut_defaults() returns jsonb language sql immutable as $$
  select '{"help":{"combo":"F1","scope":"global"},"shortcuts":{"combo":"?","scope":"global"},"search":{"combo":"Ctrl+K","scope":"global"},
    "switchUser":{"combo":"Ctrl+Shift+L","scope":"global"},"close":{"combo":"Esc","scope":"global"},"clockIn":{"combo":"Ctrl+Shift+I","scope":"global"},
    "clockOut":{"combo":"Ctrl+Shift+O","scope":"global"},"newPurchase":{"combo":"Ctrl+Shift+P","scope":"global"},"newExpense":{"combo":"Ctrl+Shift+E","scope":"global"},
    "newInvoice":{"combo":"F7","scope":"pos"},"productSearch":{"combo":"F2","scope":"pos"},"customer":{"combo":"F3","scope":"pos"},
    "discount":{"combo":"F4","scope":"pos"},"holdInvoice":{"combo":"F8","scope":"pos"},"checkout":{"combo":"F9","scope":"pos"},
    "cardPay":{"combo":"F10","scope":"pos"},"printLast":{"combo":"F12","scope":"pos"},"sendWhatsapp":{"combo":"Ctrl+Shift+W","scope":"pos"}}'::jsonb
$$;

-- ============================================================================ settings: + invoice_send; the key stays private
create or replace function bp_setting_check(k text, v text) returns text language plpgsql immutable as $$
declare j jsonb;
begin
  if k in ('invoice_template', 'report_templates', 'attendance_settings', 'card_settings', 'sales_rules', 'device_types', 'vault_rules', 'invoice_send') then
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

create or replace function bp_settings_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb := jsonb_build_object(
  'shop_name_ar','بورد فون للاتصالات','shop_name_en','Board Phone','vat_number','','cr_number','','phone','',
  'address','','receipt_footer','شكراً لزيارتكم','vat_rate','15','receipt_width','80') || bp_settings_defaults();
begin
  perform bp_require(array['owner','staff','device']);
  select res || coalesce(jsonb_object_agg(key, value), '{}') into res from settings where key <> 'invoice_link_key';
  return res || jsonb_build_object('next_invoice_no', (select 'W-' || next_no from invoice_counters where device_code = 'W'),
                                    'role', bp_role(),
                                    'can_expenses', (select can_expenses from profiles where user_id = auth.uid()),
                                    'can_purchase', (select can_purchase from profiles where user_id = auth.uid()));
end $$;

create or replace function bp_settings_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text; v text; old text; ch text[] := '{}'; b jsonb := '{}'; af jsonb := '{}';
  allowed constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address','receipt_footer','vat_rate','receipt_width',
                                   'invoice_template','invoice_logo','report_templates','attendance_settings','card_settings','sales_rules','invoice_send'];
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

-- ============================================================================ links for signed-in people
create or replace function bp_invoice_send_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select case when value ~ '^\\s*\\{' then value::jsonb end from settings where key = 'invoice_send'), '{}'::jsonb)
$$;

-- {id} -> {token, revoked, expires_on}. Who may see the sale may get its link; staff only when the owner allows
-- staff to send (invoice_send.staff_send, default true).
create or replace function bp_invoice_link(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); s sales; l invoice_links; days int;
begin
  if not (bp_can('sales', 'view') or bp_can('pos', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  if r <> 'owner' and coalesce((bp_invoice_send_cfg()->>'staff_send')::boolean, true) is false then perform bp_raise('FORBIDDEN'); end if;
  select * into s from sales where id = bp_id_arg(a) and deleted_at is null;
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  if not bp_sale_visible(s) then perform bp_raise('FORBIDDEN'); end if;
  select * into l from invoice_links where sale_id = s.id;
  if l.sale_id is null then
    insert into invoice_links(sale_id, token) values (s.id, bp_share_token(s.id)) returning * into l;
  end if;
  days := coalesce(nullif(bp_invoice_send_cfg()->>'link_days', '')::int, 365);
  return jsonb_build_object('token', l.token, 'revoked', l.revoked_at is not null,
                            'expires_on', bp_add_days(left(s.sold_at, 10), days));
end $$;

-- {id, revoked: true|false} (owner)
create or replace function bp_invoice_link_revoke(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s sales; on_ boolean := coalesce((a->>'revoked')::boolean, true);
begin
  perform bp_require(array['owner']);
  select * into s from sales where id = bp_id_arg(a);
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  insert into invoice_links(sale_id, token) values (s.id, bp_share_token(s.id)) on conflict (sale_id) do nothing;
  update invoice_links set revoked_at = case when on_ then now() end, revoked_by = case when on_ then auth.uid() end where sale_id = s.id;
  perform bp_log('invoice.link', 'print', 'sale', s.id::text, s.device_code || '-' || s.invoice_no, jsonb_build_object('revoked', on_));
  return bp_invoice_link(jsonb_build_object('id', s.id));
end $$;

-- ============================================================================ the public invoice page
-- {token} -> the invoice or null. Callable without signing in (the page that opens from the customer's link).
create or replace function bp_invoice_public(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare tok text := coalesce(a->>'token', ''); l invoice_links; s sales; cfg jsonb; days int; st jsonb; tpl jsonb;
  pick constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address'];
begin
  if tok !~ '^[A-Za-z0-9_-]{22}$' then return null; end if;
  select * into l from invoice_links where token = tok;
  if l.sale_id is null or l.revoked_at is not null then return null; end if;
  select * into s from sales where id = l.sale_id and deleted_at is null;
  if s.id is null then return null; end if;
  cfg := bp_invoice_send_cfg();
  days := coalesce(nullif(cfg->>'link_days', '')::int, 365);
  if bp_add_days(left(s.sold_at, 10), days) < left(bp_now_local(), 10) then return null; end if;
  select coalesce(jsonb_object_agg(key, value), '{}') into st from settings where key = any(pick);
  tpl := coalesce((select case when value ~ '^\\s*\\{' then value::jsonb end from settings where key = 'invoice_template'), '{}'::jsonb);
  return jsonb_build_object(
    'shop', st,
    'send', jsonb_build_object('maps_url', cfg->>'maps_url', 'review_url', cfg->>'review_url'),
    'template', jsonb_build_object('policy_ar', tpl->>'policy_ar', 'policy_en', tpl->>'policy_en', 'footer_ar', tpl->>'footer_ar'),
    'sale', (select jsonb_object_agg(k, v) from jsonb_each(to_jsonb(s)) e(k, v)
              where k = any(array['sold_at','status','customer_name','subtotal','discount','total','vat','vat_rate','payment_method',
                                  'card_part','card_last4','cash_received','cash_change','credit_applied']))
            || jsonb_build_object(
                 'invoice_label', s.device_code || '-' || s.invoice_no,
                 'customer_phone', case when length(coalesce(s.customer_phone, '')) >= 6
                                        then left(s.customer_phone, 2) || repeat('•', length(s.customer_phone) - 5) || right(s.customer_phone, 3) end,
                 'seller_name', (select display_name from profiles where user_id = s.created_by),
                 'items', coalesce((select jsonb_agg(jsonb_build_object('name', i.name, 'qty', i.qty, 'price', i.price, 'line_total', i.line_total)
                                                      order by i.created_at, i.id)
                                     from sale_items i where i.sale_id = s.id and i.deleted_at is null), '[]'),
                 'returned_total', coalesce((select sum(total) from adjustments d where d.sale_id = s.id and d.doc_type = 'CN' and d.deleted_at is null), 0)),
    'expires_on', bp_add_days(left(s.sold_at, 10), days));
end $$;

-- ============================================================================ activity: invoice.send from the screens
create or replace function bp_log_add(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); act text := a->>'action'; cat text; lid uuid;
begin
  cat := case act when 'print.reprint' then 'print' when 'auth.sign_in' then 'auth' when 'auth.sign_out' then 'auth' when 'export.file' then 'export'
                    when 'terminal.update' then 'settings' when 'invoice.send' then 'print' end;
  if cat is null then perform bp_raise('FORBIDDEN'); end if;
  -- web terminal profiles live in the browser (spec §4.6): their change is logged by the client
  if act = 'terminal.update' and not bp_can('settings', 'edit') then perform bp_raise('FORBIDDEN'); end if;
  lid := bp_log(act, cat, left(a->>'entity_type', 40), left(a->>'entity_id', 80), left(a->>'entity_label', 120),
                case when jsonb_typeof(a->'details') = 'object' and length((a->'details')::text) <= 4000
                     then (a->'details') - 'pin' - 'password' - 'mid' else '{}' end);
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

-- ============================================================================ me: sync_rules 14
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 14,
           'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
           'preset', coalesce(sa.preset, case when p.role = 'owner' then 'owner' else 'custom' end),
           'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
           'photo', (select ph.photo from user_photos ph where ph.id = p.user_id and ph.deleted_at is null))
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p left join staff_access sa on sa.id = p.user_id where p.user_id = auth.uid() and p.active
$$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_share_token(uuid)','bp_invoice_link_row()','bp_invoice_send_cfg()','bp_setting_check(text, text)','bp_link_key_guard()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_invoice_link(jsonb)','bp_invoice_link_revoke(jsonb)','bp_settings_get(jsonb)','bp_settings_save(jsonb)',
      'bp_log_add(jsonb)','bp_me(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
revoke all on function bp_invoice_public(jsonb) from public;
grant execute on function bp_invoice_public(jsonb) to anon, authenticated;
`;export{e as default};
