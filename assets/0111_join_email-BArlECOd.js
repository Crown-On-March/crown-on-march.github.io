const e=`-- 0111: Join requests by e-mail, and every e-mail personal (owner asked 2026-12-15). Builds on 0110 (same outbox, same
-- Edge Function notify-email, same sender).
--   * The alert addresses also get an e-mail for every new "Join now" request (platform_settings.notify_join, default on).
--   * The person who sent it gets "we received your request and will be in touch soon"
--     (platform_settings.notify_join_ack, default on), with the support phone / WhatsApp / e-mail of Settings.
--   * Every e-mail opens "Hello {name}" / "Thank you for choosing Crown On March (COM)", in Arabic then English
--     (shared/support-mail.mjs): platform_settings.notify_names gives a name to each alert address
--     ({ "address": "name" }; the owner's is set to Hussain), so each address gets its own e-mail.
--   support_mail_outbox: + kinds 'join', 'join_ack'; + to_email / to_name (an e-mail for one person, not the alert list).
--   bp_support_mail_claim now gives each e-mail its own recipients: [{ email, name }].
-- A Join trigger runs at the end of the request's transaction (deferred: bp_platform_join of 0053 stores the package
-- right after the insert). A repeat of an open request from the same Gmail updates it and sends nothing.
-- Needs 0110. Safe to run twice.

-- ---------- settings ----------
alter table platform_settings drop constraint if exists platform_settings_key_check;
alter table platform_settings add constraint platform_settings_key_check
  check (key in ('trial_days', 'join_open', 'support_phone', 'support_whatsapp', 'support_email', 'domain', 'packages', 'feature_tiers',
                 'notify_emails', 'notify_on', 'notify_lang', 'notify_join', 'notify_join_ack', 'notify_names'));

create or replace function bp_platform_settings() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('trial_days', 14, 'join_open', true, 'support_phone', '', 'support_whatsapp', '', 'support_email', '', 'domain', '',
      'packages', null, 'feature_tiers', null, 'notify_emails', '[]'::jsonb, 'notify_on', true, 'notify_lang', 'en',
      'notify_join', true, 'notify_join_ack', true, 'notify_names', '{}'::jsonb)
    || coalesce((select jsonb_object_agg(key, value) from platform_settings), '{}'::jsonb)
$$;

insert into platform_settings(key, value) values ('notify_names', '{"hmaly2@gmail.com": "Hussain"}'::jsonb) on conflict (key) do nothing;

-- { "address": "name" }: addresses lower case, names trimmed (1..60), blanks dropped, at most 10
create or replace function bp_platform_notify_names_check(v jsonb) returns jsonb
language plpgsql immutable set search_path = public as $$
declare k text; x jsonb; s text; out jsonb := '{}';
begin
  if jsonb_typeof(v) <> 'object' then perform bp_raise('INVALID_INPUT'); end if;
  for k, x in select e.key, e.value from jsonb_each(v) e loop
    if jsonb_typeof(x) <> 'string' then perform bp_raise('INVALID_NAME'); end if;
    s := btrim(regexp_replace(x #>> '{}', '\\s+', ' ', 'g'));
    if s = '' then continue; end if;
    if length(s) > 60 then perform bp_raise('INVALID_NAME'); end if;
    if lower(btrim(k)) !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' then perform bp_raise('INVALID_EMAIL'); end if;
    out := out || jsonb_build_object(lower(btrim(k)), s);
  end loop;
  if (select count(*) from jsonb_object_keys(out)) > 10 then perform bp_raise('TOO_MANY_EMAILS'); end if;
  return out;
end $$;

-- 0110's save + notify_join, notify_join_ack, notify_names
create or replace function bp_platform_settings_save(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); v jsonb; k text; changed jsonb := '{}';
begin
  if jsonb_typeof(a) <> 'object' then perform bp_raise('INVALID_INPUT'); end if;
  foreach k in array array['packages', 'feature_tiers'] loop
    if a ? k then
      v := case k when 'packages' then bp_platform_packages_tiers_check(a->k) else bp_platform_feature_tiers_check(a->k) end;
      if jsonb_typeof(v) = 'null' then delete from platform_settings where key = k;
      else insert into platform_settings(key, value, updated_by) values (k, v, uid)
        on conflict (key) do update set value = excluded.value, updated_by = uid, updated_at = now();
      end if;
      perform bp_platform_log('settings.changed', null, null, jsonb_build_object(k,
        case when jsonb_typeof(v) = 'array' then jsonb_array_length(v) when jsonb_typeof(v) = 'object' then (select count(*) from jsonb_object_keys(v)) else 0 end));
    end if;
  end loop;
  foreach k in array array['notify_emails', 'notify_on', 'notify_lang', 'notify_join', 'notify_join_ack', 'notify_names'] loop
    if a ? k then
      v := a->k;
      if k = 'notify_emails' then v := bp_platform_notify_emails_check(v);
      elsif k = 'notify_names' then v := bp_platform_notify_names_check(v);
      elsif k in ('notify_on', 'notify_join', 'notify_join_ack') then if jsonb_typeof(v) <> 'boolean' then perform bp_raise('INVALID_INPUT'); end if;
      elsif coalesce(v #>> '{}', '') not in ('en', 'ar') then perform bp_raise('INVALID_INPUT');
      end if;
      if (bp_platform_settings()->k) is distinct from v then
        insert into platform_settings(key, value, updated_by) values (k, v, uid)
          on conflict (key) do update set value = excluded.value, updated_by = uid, updated_at = now();
        changed := changed || jsonb_build_object(k, case when k = 'notify_names' then to_jsonb((select count(*) from jsonb_object_keys(v))) else v end);
      end if;
    end if;
  end loop;
  if changed <> '{}' then perform bp_platform_log('settings.changed', null, null, changed); end if;
  return bp_platform_settings_save_0048(a - 'packages' - 'feature_tiers' - 'notify_emails' - 'notify_on' - 'notify_lang'
    - 'notify_join' - 'notify_join_ack' - 'notify_names');
end $$;

-- ---------- the outbox ----------
alter table support_mail_outbox add column if not exists to_email text check (to_email is null or length(to_email) <= 254);
alter table support_mail_outbox add column if not exists to_name text check (to_name is null or length(to_name) <= 120);
alter table support_mail_outbox drop constraint if exists support_mail_outbox_kind_check;
alter table support_mail_outbox add constraint support_mail_outbox_kind_check check (kind in ('ticket', 'remote', 'test', 'join', 'join_ack'));

-- each e-mail with its own recipients: one person (to_email), or the alert addresses with their names
create or replace function bp_support_mail_claim() returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare s jsonb := bp_platform_settings(); items jsonb; alerts jsonb;
begin
  alerts := case when coalesce((s->>'notify_on')::boolean, true) then
      coalesce((select jsonb_agg(jsonb_build_object('email', e, 'name', coalesce(s->'notify_names'->>e, '')) order by i)
        from jsonb_array_elements_text(coalesce(s->'notify_emails', '[]')) with ordinality x(e, i)), '[]')
    else '[]'::jsonb end;
  with due as (
    select id from support_mail_outbox
    where sent_at is null and tries < 5 and created_at > now() - interval '2 days'
      and (claimed_at is null or claimed_at < now() - interval '2 minutes')
    order by id limit 20 for update skip locked),
  got as (update support_mail_outbox o set claimed_at = now() from due where o.id = due.id returning o.*)
  select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'kind', g.kind, 'no', g.no, 'data', g.data, 'created_at', g.created_at,
      'to', case when g.to_email is not null then jsonb_build_array(jsonb_build_object('email', g.to_email, 'name', coalesce(g.to_name, ''))) else alerts end)
    order by g.id), '[]')
    into items from got g;
  -- 'to' (0110's list of addresses) stays for an Edge Function deployed before 0111
  return jsonb_build_object('to', coalesce((select jsonb_agg(x->>'email') from jsonb_array_elements(alerts) x), '[]'),
    'lang', coalesce(s->>'notify_lang', 'en'), 'site', coalesce(nullif(s->>'domain', ''), ''), 'items', items);
end $$;

-- ---------- Join now ----------
create or replace function bp_support_mail_join() returns trigger
language plpgsql security definer set search_path = public as $$
declare s jsonb := bp_platform_settings(); p jsonb;
begin
  select * into new from platform_join_requests where id = new.id; -- as it stands now (with its package)
  if new.id is null then return null; end if;
  if coalesce((s->>'notify_join')::boolean, true) then
    if new.package is not null and jsonb_typeof(s->'packages') = 'array' then
      select x into p from jsonb_array_elements(s->'packages') x where x->>'id' = new.package limit 1;
    end if;
    perform bp_support_mail_add('join', new.id, null, jsonb_build_object(
      'business_name', new.business_name, 'business_type', new.business_type, 'city', new.city, 'address', new.address,
      'lat', new.lat, 'lng', new.lng, 'contact_name', new.contact_name, 'phone', new.phone, 'email', new.email, 'lang', new.lang,
      'package', new.package, 'package_ar', p->'ar'->>'name', 'package_en', p->'en'->>'name'));
  end if;
  -- the person who asked: "we received your request"
  if coalesce((s->>'notify_join_ack')::boolean, true) then
    insert into support_mail_outbox(kind, ref, data, to_email, to_name) values ('join_ack', new.id, jsonb_strip_nulls(jsonb_build_object(
        'business_name', new.business_name, 'lang', new.lang,
        'support_phone', nullif(s->>'support_phone', ''), 'support_whatsapp', nullif(s->>'support_whatsapp', ''), 'support_email', nullif(s->>'support_email', ''))),
      new.email, new.contact_name);
    perform bp_support_mail_kick();
  end if;
  return new;
exception when others then
  return new; -- an e-mail must never stop a request from being saved
end $$;

drop trigger if exists platform_join_requests_mail on platform_join_requests;
create constraint trigger platform_join_requests_mail after insert on platform_join_requests
  deferrable initially deferred for each row execute function bp_support_mail_join();

do $$ declare f text; begin
  foreach f in array array['bp_support_mail_join()', 'bp_platform_notify_names_check(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  execute 'grant execute on function bp_support_mail_claim() to service_role';
end $$;
`;export{e as default};
