const e=`-- 0080_v270_cloud_backup: daily backup of the cloud to the shop PC + cloud space meter (approved previews
-- cloud-backup-previews 1-6, 2026-12-08). The free plan keeps no backups of its own, so the shop PC keeps them.
--   1. bp_backup_counts: rows (not deleted) of the shop's main tables, compared with the backup on the PC
--   2. bp_backup_extras: pages of what only the cloud keeps (big product photos, invoice links, order receipts)
--   3. bp_backup_files: the scanned receipts / invoices in the 'attachments' storage bucket (names + sizes)
--   4. bp_backup_restore_extras: puts those rows back (rebuilding the cloud from a backup; existing rows stay)
--   5. bp_cloud_usage: database and file storage used (Settings › Cloud & backup › cloud space)
--   6. bp_push_pcguard also gives the backup alerts of the last 30 minutes (activity_log category 'backup') to the
--      phone notifications (notify-push: redeploy with the updated push-plan.mjs + notify.mjs).
-- Owner or the shop PC's device account only. Nothing in the sync changes (no sync_rules bump). Re-runnable.

create or replace function bp_backup_counts(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare t text; n bigint; out jsonb := '{}'; has_del boolean;
begin
  perform bp_require(array['owner','device']);
  foreach t in array array['products','categories','sales','sale_items','expenses','purchases','contacts','repairs','customer_orders',
                           'vaults','day_closes','attendance','stock_moves'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = t and column_name = 'deleted_at') into has_del;
    execute format('select count(*) from %I%s', t, case when has_del then ' where deleted_at is null' else '' end) into n;
    out := out || jsonb_build_object(t, n);
  end loop;
  return out;
end $$;

-- {table, after: key | null, limit} -> {rows: [...], next: key | null}; the key: id / sale_id / order_id + purchase_id
create or replace function bp_backup_extras(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare t text := a->>'table'; aft text := coalesce(a->>'after', ''); lim int := least(greatest(coalesce((a->>'limit')::int, 50), 1), 200);
        k text; rows jsonb; nxt text;
begin
  perform bp_require(array['owner','device']);
  k := case t when 'product_photos_full' then 'id::text' when 'invoice_links' then 'sale_id::text'
              when 'order_receipts' then 'order_id::text || ''/'' || purchase_id::text' end;
  if k is null then perform bp_raise('INVALID_INPUT'); end if;
  if to_regclass('public.' || t) is null then return jsonb_build_object('rows', '[]'::jsonb, 'next', null); end if;
  execute format('select coalesce(jsonb_agg(to_jsonb(x) - ''_k'' order by x._k), ''[]''::jsonb), max(x._k) from (select * from (select *, %s as _k from %I) y where y._k > $1 order by y._k limit $2) x', k, t)
    into rows, nxt using aft, lim;
  if jsonb_array_length(rows) < lim then nxt := null; end if;
  return jsonb_build_object('rows', rows, 'next', nxt);
end $$;

-- -> [{name, size, created_at}] of the attachments bucket
create or replace function bp_backup_files(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public, storage as $$
begin
  perform bp_require(array['owner','device']);
  return coalesce((select jsonb_agg(jsonb_build_object('name', o.name, 'size', coalesce((o.metadata->>'size')::bigint, 0), 'created_at', o.created_at) order by o.name)
                     from storage.objects o where o.bucket_id = 'attachments'), '[]'::jsonb);
end $$;

-- {table, rows: [...]} -> {added}: rows already in the cloud are left as they are
create or replace function bp_backup_restore_extras(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t text := a->>'table'; n int;
begin
  perform bp_require(array['owner','device']);
  if t is null or t not in ('product_photos_full','invoice_links','order_receipts') then perform bp_raise('INVALID_INPUT'); end if;
  if jsonb_typeof(a->'rows') <> 'array' or jsonb_array_length(a->'rows') > 200 then perform bp_raise('INVALID_INPUT'); end if;
  if to_regclass('public.' || t) is null then return jsonb_build_object('added', 0); end if;
  execute format('with ins as (insert into %I select * from jsonb_populate_recordset(null::%I, $1) on conflict do nothing returning 1) select count(*) from ins', t, t)
    into n using a->'rows';
  return jsonb_build_object('added', n);
end $$;

-- -> {db_bytes, files_bytes, files, top: [{table, bytes}]}
create or replace function bp_cloud_usage(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public, storage as $$
begin
  perform bp_require(array['owner','device']);
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'files_bytes', coalesce((select sum(coalesce((metadata->>'size')::bigint, 0)) from storage.objects), 0),
    'files', (select count(*) from storage.objects),
    'top', coalesce((select jsonb_agg(x) from (select c.relname as "table", pg_total_relation_size(c.oid) as bytes
                       from pg_class c join pg_namespace s on s.oid = c.relnamespace
                      where s.nspname = 'public' and c.relkind = 'r' order by pg_total_relation_size(c.oid) desc limit 5) x), '[]'));
end $$;

-- phone notifications: 0065's data + the backup alerts
create or replace function bp_push_pcguard() returns jsonb language sql stable security definer set search_path = public as $$
  with cfg as (select coalesce(bp_sale_rules()->'pcguard', '{}'::jsonb) g)
  select jsonb_build_object(
    'pc_guard', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'actor_name', l.actor_name,
                          'device_label', l.device_label, 'device_code', l.device_code, 'at', l.at))
                        from activity_log l where l.category = 'pcguard' and l.created_at > now() - interval '30 minutes'
                          and l.action in ('pcguard.attempt','pcguard.bad_code','pcguard.allowed','pcguard.autostart_blocked')), '[]'),
    'pc_requests', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'device_code', p.device_code, 'requested_by_name', p.requested_by_name,
                          'device_label', p.details->>'device_label'))
                        from approvals p where p.kind = 'uninstall' and p.status = 'pending' and p.deleted_at is null
                          and p.created_at > now() - interval '15 minutes'), '[]'),
    'pc_offline', case when coalesce(nullif((select g->>'offline_h' from cfg), '')::int, 12) = 0 then '[]'::jsonb
                  else coalesce((select jsonb_agg(jsonb_build_object('code', s.code, 'label', s.label, 'seen_at', s.seen_at))
                        from pc_seen s where s.seen_at < now() - make_interval(hours => coalesce(nullif((select g->>'offline_h' from cfg), '')::int, 12))
                          and s.seen_at > now() - interval '7 days'), '[]') end,
    'backup', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'device_label', l.device_label, 'details', l.details, 'at', l.at))
                        from activity_log l where l.category = 'backup' and l.created_at > now() - interval '30 minutes'
                          and l.action in ('backup.failed','backup.missing','backup.place','backup.space','backup.done')), '[]'))
$$;

revoke all on function bp_backup_counts(jsonb) from public, anon;
grant execute on function bp_backup_counts(jsonb) to authenticated;
revoke all on function bp_backup_extras(jsonb) from public, anon;
grant execute on function bp_backup_extras(jsonb) to authenticated;
revoke all on function bp_backup_files(jsonb) from public, anon;
grant execute on function bp_backup_files(jsonb) to authenticated;
revoke all on function bp_backup_restore_extras(jsonb) from public, anon;
grant execute on function bp_backup_restore_extras(jsonb) to authenticated;
revoke all on function bp_cloud_usage(jsonb) from public, anon;
grant execute on function bp_cloud_usage(jsonb) to authenticated;
revoke all on function bp_push_pcguard() from public, anon, authenticated;
grant execute on function bp_push_pcguard() to service_role;

-- go-live (not run by this file): redeploy the Edge Function notify-push (push-plan.mjs + notify.mjs copies updated).
`;export{e as default};
