const e=`-- 0110: e-mail alerts for new support requests (owner asked 2026-12-15).
--   When a support request comes in, an e-mail goes to the addresses in Owner admin > Settings > E-mail alerts:
--     * platform_tickets (0055): a client opens a request on their account page, or a team member opens one for a client
--       (a ticket the owner / another platform admin opened themselves sends nothing)
--     * remote_requests (0064): a shop asks for help from inside the POS ("Get help")
--   platform_settings
--     notify_emails  the addresses (up to 10), first set to the owner's hmaly2@gmail.com
--     notify_on      e-mail alerts on / off
--     notify_lang    the e-mails' language: 'en' | 'ar'
--   support_mail_outbox  one row per e-mail to send. A trigger on each table adds the row and wakes the Edge Function
--     notify-email at once (pg_net, async: the insert never waits); pg_cron also calls it every minute, so a failed
--     send is tried again (5 tries, for 2 days). The function claims rows (bp_support_mail_claim), sends them
--     (Gmail SMTP or Resend) and reports back (bp_support_mail_done).
--   bp_platform_notify_test   the owner's "Send a test e-mail" (admin only)
--   bp_platform_notify_log    the last e-mails and whether they went out (admin only), for Settings
-- Safe to run twice. Works without pg_cron / pg_net (the alerts then wait until they are there).

-- ---------- settings ----------
alter table platform_settings drop constraint if exists platform_settings_key_check;
alter table platform_settings add constraint platform_settings_key_check
  check (key in ('trial_days', 'join_open', 'support_phone', 'support_whatsapp', 'support_email', 'domain', 'packages', 'feature_tiers',
                 'notify_emails', 'notify_on', 'notify_lang'));

create or replace function bp_platform_settings() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('trial_days', 14, 'join_open', true, 'support_phone', '', 'support_whatsapp', '', 'support_email', '', 'domain', '',
      'packages', null, 'feature_tiers', null, 'notify_emails', '[]'::jsonb, 'notify_on', true, 'notify_lang', 'en')
    || coalesce((select jsonb_object_agg(key, value) from platform_settings), '{}'::jsonb)
$$;

-- the owner's address, the first time only (the owner changes the list in Settings)
insert into platform_settings(key, value) values ('notify_emails', '["hmaly2@gmail.com"]'::jsonb) on conflict (key) do nothing;

-- the addresses as saved: trimmed, lower case, valid, no repeats, at most 10 (same rules as shared/support-mail.mjs)
create or replace function bp_platform_notify_emails_check(v jsonb) returns jsonb
language plpgsql immutable set search_path = public as $$
declare e jsonb; s text; out jsonb := '[]';
begin
  if jsonb_typeof(v) <> 'array' then perform bp_raise('INVALID_INPUT'); end if;
  for e in select x from jsonb_array_elements(v) x loop
    if jsonb_typeof(e) <> 'string' then perform bp_raise('INVALID_EMAIL'); end if;
    s := lower(btrim(e #>> '{}'));
    if s = '' then continue; end if;
    if s !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' or length(s) > 254 then perform bp_raise('INVALID_EMAIL'); end if;
    if not out ? s then out := out || to_jsonb(s); end if;
  end loop;
  if jsonb_array_length(out) > 10 then perform bp_raise('TOO_MANY_EMAILS'); end if;
  return out;
end $$;

-- 0078's save + the e-mail alert settings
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
  foreach k in array array['notify_emails', 'notify_on', 'notify_lang'] loop
    if a ? k then
      v := a->k;
      if k = 'notify_emails' then v := bp_platform_notify_emails_check(v);
      elsif k = 'notify_on' then if jsonb_typeof(v) <> 'boolean' then perform bp_raise('INVALID_INPUT'); end if;
      elsif coalesce(v #>> '{}', '') not in ('en', 'ar') then perform bp_raise('INVALID_INPUT');
      end if;
      if (bp_platform_settings()->k) is distinct from v then
        insert into platform_settings(key, value, updated_by) values (k, v, uid)
          on conflict (key) do update set value = excluded.value, updated_by = uid, updated_at = now();
        changed := changed || jsonb_build_object(k, v);
      end if;
    end if;
  end loop;
  if changed <> '{}' then perform bp_platform_log('settings.changed', null, null, changed); end if;
  return bp_platform_settings_save_0048(a - 'packages' - 'feature_tiers' - 'notify_emails' - 'notify_on' - 'notify_lang');
end $$;

-- ---------- the outbox ----------
create table if not exists support_mail_outbox (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('ticket', 'remote', 'test')),
  ref uuid,                                  -- platform_tickets.id / remote_requests.id
  no bigint,                                 -- the request's number (#12)
  data jsonb not null default '{}',          -- what the e-mail shows (never the screenshot or attachments)
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  tries int not null default 0,
  sent_at timestamptz,
  sent_to jsonb,
  last_error text
);
create index if not exists support_mail_outbox_due on support_mail_outbox(created_at) where sent_at is null;
alter table support_mail_outbox enable row level security;
revoke all on support_mail_outbox from public, anon, authenticated;

-- wake notify-email now (same call as the cron job 'notify-email', which carries the secret); never fails the insert
create or replace function bp_support_mail_kick() returns void
language plpgsql volatile security definer set search_path = public as $$
declare cmd text;
begin
  if to_regclass('cron.job') is null then return; end if;
  execute 'select command from cron.job where jobname = ''notify-email'' limit 1' into cmd;
  if cmd is not null then execute cmd; end if;
exception when others then null;
end $$;

create or replace function bp_support_mail_add(k text, r uuid, n bigint, d jsonb) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s jsonb := bp_platform_settings();
begin
  if not coalesce((s->>'notify_on')::boolean, true) or jsonb_array_length(coalesce(s->'notify_emails', '[]')) = 0 then return; end if;
  insert into support_mail_outbox(kind, ref, no, data) values (k, r, n, jsonb_strip_nulls(d));
  perform bp_support_mail_kick();
end $$;

create or replace function bp_support_mail_ticket() returns trigger
language plpgsql security definer set search_path = public as $$
declare c platform_clients;
begin
  -- the owner (a platform admin) opened it: they know already
  if new.opened_by is not null and exists (select 1 from platform_admins pa where pa.user_id = new.opened_by) then return new; end if;
  if new.client_id is not null then select * into c from platform_clients where id = new.client_id; end if;
  perform bp_support_mail_add('ticket', new.id, new.no, jsonb_build_object(
    'subject', new.subject, 'body', left(new.body, 1500), 'category', new.category, 'priority', new.priority,
    'requester_name', new.requester_name, 'requester_email', new.requester_email, 'phone', new.phone, 'client_name', c.name,
    'remote_id', new.remote_id,
    'by', case when new.opened_by is not null and exists (select 1 from platform_support_staff s where s.user_id = new.opened_by) then 'desk' else 'client' end));
  return new;
exception when others then
  return new; -- an alert must never stop a request from being saved
end $$;

create or replace function bp_support_mail_remote() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform bp_support_mail_add('remote', new.id, new.no, jsonb_build_object(
    'shop_name', new.shop_name, 'requester_name', new.requester_name, 'device_name', new.device_name, 'category', new.category,
    'urgency', new.urgency, 'body', left(new.body, 1500), 'phone', new.phone, 'has_shot', new.shot is not null));
  return new;
exception when others then
  return new;
end $$;

drop trigger if exists platform_tickets_mail on platform_tickets;
create trigger platform_tickets_mail after insert on platform_tickets for each row execute function bp_support_mail_ticket();
do $$ begin
  if to_regclass('public.remote_requests') is not null then
    execute 'drop trigger if exists remote_requests_mail on remote_requests';
    execute 'create trigger remote_requests_mail after insert on remote_requests for each row execute function bp_support_mail_remote()';
  end if;
end $$;

-- ---------- the Edge Function notify-email (service role) ----------
-- the e-mails to send now (claimed for 2 minutes so two calls never send one twice) + where and how
create or replace function bp_support_mail_claim() returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare s jsonb := bp_platform_settings(); items jsonb;
begin
  with due as (
    select id from support_mail_outbox
    where sent_at is null and tries < 5 and created_at > now() - interval '2 days'
      and (claimed_at is null or claimed_at < now() - interval '2 minutes')
    order by id limit 20 for update skip locked),
  got as (update support_mail_outbox o set claimed_at = now() from due where o.id = due.id returning o.*)
  select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'kind', g.kind, 'no', g.no, 'data', g.data, 'created_at', g.created_at) order by g.id), '[]')
    into items from got g;
  return jsonb_build_object('to', case when coalesce((s->>'notify_on')::boolean, true) then coalesce(s->'notify_emails', '[]') else '[]'::jsonb end,
    'lang', coalesce(s->>'notify_lang', 'en'), 'site', coalesce(nullif(s->>'domain', ''), ''), 'items', items);
end $$;

-- { sent: [{ id, to: [...] }], failed: [{ id, error }] }
create or replace function bp_support_mail_done(a jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare e jsonb;
begin
  for e in select x from jsonb_array_elements(coalesce(a->'sent', '[]')) x loop
    update support_mail_outbox set sent_at = now(), sent_to = e->'to', tries = tries + 1, last_error = null, claimed_at = null
      where id = (e->>'id')::bigint and sent_at is null;
  end loop;
  for e in select x from jsonb_array_elements(coalesce(a->'failed', '[]')) x loop
    update support_mail_outbox set tries = tries + 1, last_error = left(coalesce(e->>'error', 'ERROR'), 300), claimed_at = null
      where id = (e->>'id')::bigint and sent_at is null;
  end loop;
  delete from support_mail_outbox where created_at < now() - interval '90 days';
  return jsonb_build_object('ok', true);
end $$;

-- ---------- Settings (admin) ----------
create or replace function bp_platform_notify_test(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare uid uuid := bp_platform_require_admin(); s jsonb := bp_platform_settings(); r support_mail_outbox;
begin
  if jsonb_array_length(coalesce(s->'notify_emails', '[]')) = 0 then perform bp_raise('NO_EMAILS'); end if;
  if (select count(*) from support_mail_outbox where kind = 'test' and created_at > now() - interval '10 minutes') >= 5 then perform bp_raise('TOO_MANY'); end if;
  insert into support_mail_outbox(kind, data) values ('test', jsonb_build_object('by', uid)) returning * into r;
  perform bp_support_mail_kick();
  return jsonb_build_object('id', r.id);
end $$;

-- the last 8 e-mails: what, when, sent or the error; ready = the cron job is there
create or replace function bp_platform_notify_log(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare ready boolean := false;
begin
  perform bp_platform_require_admin();
  if to_regclass('cron.job') is not null then
    begin execute 'select exists (select 1 from cron.job where jobname = ''notify-email'')' into ready; exception when others then ready := false; end;
  end if;
  return jsonb_build_object('ready', ready, 'items', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'kind', o.kind, 'no', o.no,
      'created_at', o.created_at, 'sent_at', o.sent_at, 'tries', o.tries, 'error', o.last_error) order by o.id desc)
    from (select * from support_mail_outbox order by id desc limit 8) o), '[]'));
end $$;

-- ---------- grants ----------
do $$ declare f text; begin
  foreach f in array array['bp_platform_notify_test(jsonb)', 'bp_platform_notify_log(jsonb)', 'bp_platform_settings_save(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_support_mail_claim()', 'bp_support_mail_done(jsonb)', 'bp_support_mail_kick()', 'bp_support_mail_add(text,uuid,bigint,jsonb)',
      'bp_support_mail_ticket()', 'bp_support_mail_remote()', 'bp_platform_notify_emails_check(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bp_support_mail_claim()', 'bp_support_mail_done(jsonb)'] loop
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ---------- every minute (pg_cron + pg_net), with the same secret as notify-push ----------
-- Needs the cron job 'notify-push' (0058 go-live). Without it, schedule it by hand:
--   select cron.schedule('notify-email', '* * * * *', $$ select net.http_post(
--     url := '<project url>/functions/v1/notify-email', headers := jsonb_build_object('x-cron-secret', '<CRON_SECRET>'), body := '{}'::jsonb) $$);
do $$ declare cmd text; begin
  if to_regclass('cron.job') is null then return; end if;
  execute 'select command from cron.job where jobname = ''notify-push'' limit 1' into cmd;
  if cmd is null then return; end if;
  execute 'select cron.unschedule(''notify-email'') from cron.job where jobname = ''notify-email''';
  execute format('select cron.schedule(%L, %L, %L)', 'notify-email', '* * * * *', replace(cmd, '/functions/v1/notify-push', '/functions/v1/notify-email'));
end $$;
`;export{e as default};
