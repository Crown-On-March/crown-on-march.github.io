const e=`-- 0008: the shop PC may void web (W) invoices and cancel web purchases.
-- Needs 0006 (purchases). Only \`create or replace function\` of bp_sync_push and bp_me; no table, data or
-- grant changes (grants on an existing function survive create or replace). Based on 0006.
--
-- Before: bp_sync_push refused every sales / purchases row with a reserved series (W, PW) from the PC
-- (RESERVED_SERIES), so the desktop app refused to void web invoices (VOID_ON_WEB). From the desktop
-- version with purchase invoices (local schema v3) the PC can void them; its stock moves use the same
-- deterministic ids as the web (bp_void_move_id, bp_uuid5(item_id || ':void')), so a void done on both
-- sides restores stock once.
-- Now, for a row of a reserved series sent by the PC:
--   * sales: accepted only for a W sale that already exists here, and only as paid -> void (a 'paid'
--     row is refused). Nothing else of the sale changes (the existing on-conflict rule).
--   * purchases: accepted only for a purchase that already exists here with that series; as for the
--     PC's own purchases, only posted -> void and new photos are taken.
--   * a NEW W / PW row from the PC is still refused (RESERVED_SERIES): W numbers are given out by the
--     cloud only.
-- Also for every purchase (any series): posted -> void and new photos are applied even when the cloud row
-- was changed later (0006 only took them from a row with a newer updated_at, so a void or a photo from
-- the PC was dropped when the web had added a photo meanwhile). Both only ever add, so no change is lost.
--
-- bp_me now also reports \`sync_rules: 8\`. The desktop app asks for it (at pairing, then every few minutes
-- until it sees it) and only voids web invoices or adds photos to web purchases once it is there: on an
-- older cloud the void's stock moves would be taken but the invoice refused. For an owner / device account
-- it also names the shop owner (\`owner_id\`, \`owner_name\`: the first active owner), the author the PC
-- writes on its notes when it is paired with the device account.

create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 8)
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p where p.user_id = auth.uid() and p.active
$$;

-- bp_sync_push: as in 0006, with the rules above for W / PW rows and purchases.
create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text;
  applied int := 0; rejected jsonb := '[]';
  rank constant text[] := bp_sync_tables();
  rid uuid;
begin
  perform bp_require(array['owner','device']);
  select * into me from profiles where user_id = auth.uid();

  for ch in
    select e from jsonb_array_elements(coalesce(a->'changes','[]')) e
    order by array_position(rank, e->>'table'), (e->'row'->>'created_at') nulls first
  loop
    t := ch->>'table';
    r := ch->'row';
    begin
      if t is null or not (t = any(rank)) then perform bp_raise('BAD_TABLE'); end if;
      cols := bp_sync_cols(t);
      key := case when t = 'settings' then 'key' else 'id' end;

      r := r || jsonb_build_object('updated_at', to_jsonb(least(coalesce((r->>'updated_at')::timestamptz, now()), now())));
      if r ? 'created_at' then
        r := r || jsonb_build_object('created_at', to_jsonb(least((r->>'created_at')::timestamptz, now())));
      end if;
      if t in ('sales','expenses','purchases','notes') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t in ('sales','purchases') then
        r := (r - 'customer_phone') || jsonb_build_object('device_code', coalesce(nullif(r->>'device_code',''), me.device_code, 'A'));
        if (r->>'device_code') in ('W','PW') then
          -- a web invoice the PC changed: it must exist here already (with that series), and a sale may
          -- only come back voided
          rid := (r->>'id')::uuid;
          if t = 'sales' then
            if coalesce(r->>'status','') <> 'void'
               or not exists (select 1 from sales s where s.id = rid and s.device_code = r->>'device_code') then
              perform bp_raise('RESERVED_SERIES');
            end if;
          elsif not exists (select 1 from purchases p where p.id = rid and p.device_code = r->>'device_code') then
            perform bp_raise('RESERVED_SERIES');
          end if;
        end if;
      end if;
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', c), ',') from unnest(cols) c);

      if t in ('sale_items','stock_moves','purchase_items') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        execute format('insert into sales (%s) select %s from jsonb_populate_record(null::sales, $1) on conflict (id) do update
                          set status = ''void'', updated_at = excluded.updated_at
                          where sales.status = ''paid'' and excluded.status = ''void''', collist, collist) using r;
      elsif t = 'purchases' then
        -- insert once; afterwards only posted -> void and new photos are accepted. Both only ever add, so
        -- they apply whatever the timestamps say (0006 dropped them when the row had been changed later
        -- on the web, e.g. a photo added on the phone, so a void from the PC could be lost).
        execute format('insert into purchases (%s) select %s from jsonb_populate_record(null::purchases, $1) on conflict (id) do update
                          set status = case when excluded.status = ''void'' then ''void'' else purchases.status end,
                              photos = (select coalesce(jsonb_agg(distinct x), ''[]'') from jsonb_array_elements(purchases.photos || excluded.photos) x),
                              updated_at = greatest(purchases.updated_at, excluded.updated_at)
                          where (excluded.status = ''void'' and purchases.status <> ''void'')
                             or not (purchases.photos @> excluded.photos)', collist, collist) using r;
      else
        setlist := (select string_agg(format('%I = excluded.%I', c, c), ',') from unnest(cols) c where c not in ('id','key','created_at','created_by','created_by_name'));
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (%I) do update set %s
                          where excluded.updated_at > %I.updated_at',
                       t, collist, collist, t, key, setlist, t) using r;
      end if;
      applied := applied + 1;
    exception when others then
      rejected := rejected || jsonb_build_object('table', t, 'id', coalesce(r->>'id', r->>'key'), 'error', sqlerrm);
    end;
  end loop;

  insert into audit_log(user_id, action, detail)
    values (auth.uid(), 'sync_push', jsonb_build_object('applied', applied, 'rejected', jsonb_array_length(rejected)));
  return jsonb_build_object('applied', applied, 'rejected', rejected, 'server_time', now());
end $$;
`;export{e as default};
