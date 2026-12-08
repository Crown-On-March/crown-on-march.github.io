const e=`-- 2.6 repairs (repair label -> sale, and the repair deposit). Apply after 0058 (and 0059 when it ships in the same batch).
--   * Fix: editing a repair ticket on the web. bp_repairs_save (0020) kept the cleaned parts in a variable named «parts»,
--     the same name as the column, so the UPDATE of an existing ticket failed with 'column reference "parts" is
--     ambiguous'. The variable is now pts.
--   * The deposit (العربون), shared/repairs.mjs (heldDeposit, refundPlan, depositRequired, cancelRefund): no new column.
--     Each deposit is a history entry {at, by, dep, method}, each refund {at, by, refund, method[, fee | over]}; the
--     money goes into / out of the vault of its method (vault move 'adjust', ref = the ticket). Settings in
--     repair_settings.deposit (bp_setting_check (0020) accepts other keys of repair_settings, its text capped at 8000).
--       - bp_repairs_save: a new ticket takes a.deposit {amount, method} (required per the setting).
--       - bp_repairs_deposit {id, amount, method}: a deposit added to an open ticket.
--       - bp_repairs_status: cancelling gives the deposit back per the setting (or a.refund full / fee / keep).
--       - bp_repair_track: the deposit held (Settings show.track); the history lists status steps only.
--       - a voided delivery sale puts its ticket back to ready, its deposit held again (trigger on sales).
--     0062 patches bp_sales_create / bp_sale_json in place to take the deposit off the delivery invoice.

-- ============================================================================ the deposit: settings and helpers
create or replace function bp_repair_dep_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('mode', 'optional', 'req_over', 0, 'suggest', 'pct', 'pct', 20, 'fixed', 50,
           'methods', '["cash","card","transfer"]'::jsonb, 'method', 'cash', 'later', true, 'take', 'all', 'refund_who', 'edit',
           'cancel', 'ask', 'fee', 30, 'show', '{"track": true}'::jsonb)
         || coalesce(case when jsonb_typeof(bp_repair_cfg()->'deposit') = 'object' then bp_repair_cfg()->'deposit' end, '{}'::jsonb)
$$;
-- the deposit held per method: {"cash": 10000, ...} (only methods holding money)
create or replace function bp_repair_by_method(hist text) returns jsonb language sql immutable set search_path = public as $$
  select coalesce(jsonb_object_agg(m, v) filter (where v > 0), '{}'::jsonb) from (
    select case when x->>'method' in ('cash','card','transfer') then x->>'method' else 'cash' end m,
           sum(coalesce((x->>'dep')::bigint, 0) - coalesce((x->>'refund')::bigint, 0)) v
      from jsonb_array_elements(bp_json_arr(hist)) x
     where coalesce((x->>'dep')::bigint, 0) > 0 or coalesce((x->>'refund')::bigint, 0) > 0 group by 1) t
$$;
create or replace function bp_repair_held(hist text) returns bigint language sql immutable set search_path = public as $$
  select coalesce(sum(value::bigint), 0)::bigint from jsonb_each_text(bp_repair_by_method(hist))
$$;
-- every money entry, and the last 60 others
create or replace function bp_repair_hist_cap(h jsonb) returns jsonb language sql immutable set search_path = public as $$
  with e as (select x, o, (coalesce((x->>'dep')::bigint, 0) > 0 or coalesce((x->>'refund')::bigint, 0) > 0) money from jsonb_array_elements(h) with ordinality t(x, o)),
       k as (select o from e where not money order by o desc limit 60)
  select coalesce(jsonb_agg(x order by o), '[]'::jsonb) from e where money or o in (select o from k)
$$;
create or replace function bp_repair_money(r repairs, amt bigint, m text, rsn text) returns void
language plpgsql security definer set search_path = public as $$
declare vid uuid := bp_vault_default(bp_vault_cfg(), coalesce(m, 'cash'));
begin
  if amt = 0 or vid is null then return; end if;
  perform bp_vault_move(null, vid, amt, 'adjust', r.id, bp_repair_label(r.device_code, r.repair_no), rsn, null);
end $$;
-- give back amt of the ticket's deposit (cash first, then transfer, then card): vault moves; the history entries
create or replace function bp_repair_refund(r repairs, amt bigint, rsn text, extra jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare bym jsonb := bp_repair_by_method(r.history); m text; take bigint; left_ bigint := greatest(0, amt); res jsonb := '[]';
begin
  foreach m in array array['cash','transfer','card'] loop
    exit when left_ <= 0;
    take := least(left_, coalesce((bym->>m)::bigint, 0));
    if take > 0 then
      perform bp_repair_money(r, -take, m, rsn);
      res := res || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'by', bp_me_name(), 'refund', take, 'method', m) || coalesce(extra, '{}'));
      left_ := left_ - take;
    end if;
  end loop;
  return res;
end $$;
-- a deposit as sent -> {amount, method} or null; raises on a bad one
create or replace function bp_repair_dep_clean(d jsonb, dc jsonb) returns jsonb language plpgsql stable set search_path = public as $$
declare amt bigint; m text;
begin
  if d is null or jsonb_typeof(d) <> 'object' or coalesce(nullif(d->>'amount', ''), '0') = '0' then return null; end if;
  amt := round(bp_num_or(d->>'amount', 'INVALID_AMOUNT'));
  if amt <= 0 or amt > 100000000 then perform bp_raise('INVALID_AMOUNT'); end if;
  m := coalesce(nullif(d->>'method', ''), dc->>'method', 'cash');
  if not (dc->'methods') ? m then perform bp_raise('INVALID_PAYMENT'); end if;
  return jsonb_build_object('amount', amt, 'method', m);
end $$;
create or replace function bp_repair_dep_take(dc jsonb) returns void language plpgsql stable security definer set search_path = public as $$
begin
  if dc->>'mode' = 'none' then perform bp_raise('DEPOSIT_OFF'); end if;
  perform bp_need('customers', case when dc->>'take' = 'edit' then 'edit' else 'add' end);
end $$;
-- the minimum deposit of a new ticket (0 = not required), shared/repairs.mjs depositRequired
create or replace function bp_repair_dep_min(dc jsonb, est bigint) returns bigint language sql immutable set search_path = public as $$
  select case when dc->>'mode' <> 'required' then 0
              when coalesce((dc->>'req_over')::bigint, 0) > 0 and coalesce(est, 0) < (dc->>'req_over')::bigint * 100 then 0
              when dc->>'suggest' = 'pct' and coalesce(est, 0) > 0 then greatest(100, round(est * (dc->>'pct')::numeric / 100 / 100) * 100)::bigint
              else greatest(100, coalesce((dc->>'fixed')::bigint, 0) * 100) end
$$;

-- ============================================================================ repairs:save (0020, the parts fix, a deposit on a new ticket)
create or replace function bp_repairs_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare rid uuid := bp_uuid_or_null(a->>'id'); old repairs; nm text := nullif(trim(coalesce(a->>'customer_name', '')), '');
  dv text := nullif(trim(coalesce(a->>'device', '')), ''); ph text; pr bigint; es bigint; st text; no int; pts jsonb; ba text; cfg jsonb := bp_repair_cfg();
  dc jsonb := bp_repair_dep_cfg(); dep jsonb; dmin bigint; nr repairs;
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
  pts := case when old.id is not null and not (a ? 'parts') then bp_json_arr(old.parts) else bp_repair_parts(a->'parts') end;
  if old.id is not null then
    if old.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
    update repairs set contact_id = bp_uuid_or_null(a->>'contact_id'), customer_name = left(nm, 80), customer_phone = ph, device = left(dv, 80),
      issue = nullif(trim(coalesce(a->>'issue', '')), ''), serial = nullif(trim(coalesce(a->>'serial', '')), ''),
      passcode = nullif(trim(coalesce(a->>'passcode', '')), ''), accessories = nullif(trim(coalesce(a->>'accessories', '')), ''),
      device_condition = nullif(trim(coalesce(a->>'device_condition', '')), ''),
      estimate = es, price = pr, tech_id = bp_uuid_or_null(a->>'tech_id'), tech_name = nullif(trim(coalesce(a->>'tech_name', '')), ''),
      booked_at = ba, note = nullif(trim(coalesce(a->>'note', '')), ''), parts = pts::text,
      updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = old.id;
  else
    st := case when a->>'status' = 'booked' then 'booked' else 'received' end;
    if st = 'booked' and ba is null then perform bp_raise('DATE_REQUIRED'); end if;
    -- 2.6: the deposit paid at «استلام جهاز»
    dep := case when dc->>'mode' = 'none' then null else bp_repair_dep_clean(a->'deposit', dc) end;
    dmin := bp_repair_dep_min(dc, es);
    if dmin > 0 and st = 'received' and coalesce((dep->>'amount')::bigint, 0) < dmin then
      perform bp_raise('DEPOSIT_REQUIRED');
    end if;
    if dep is not null then perform bp_repair_dep_take(dc); end if;
    update invoice_counters set next_no = next_no + 1 where device_code = 'RW' returning next_no - 1 into no;
    rid := coalesce(rid, gen_random_uuid());
    insert into repairs(id, device_code, repair_no, contact_id, customer_name, customer_phone, device, issue, serial, passcode, accessories, device_condition, status,
                        estimate, price, tech_id, tech_name, booked_at, received_at, parts, history, note, track, created_by, created_by_name)
    values (rid, 'W', no, bp_uuid_or_null(a->>'contact_id'), left(nm, 80), ph, left(dv, 80), nullif(trim(coalesce(a->>'issue', '')), ''),
            nullif(trim(coalesce(a->>'serial', '')), ''), nullif(trim(coalesce(a->>'passcode', '')), ''), nullif(trim(coalesce(a->>'accessories', '')), ''),
            nullif(trim(coalesce(a->>'device_condition', '')), ''), st, es, pr, bp_uuid_or_null(a->>'tech_id'), nullif(trim(coalesce(a->>'tech_name', '')), ''), ba,
            case when st = 'received' then bp_now_local() end, pts::text,
            (jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'status', st, 'by', bp_me_name()))
             || case when dep is not null then jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'by', bp_me_name(),
                  'dep', (dep->>'amount')::bigint, 'method', dep->>'method')) else '[]'::jsonb end)::text,
            nullif(trim(coalesce(a->>'note', '')), ''), encode(gen_random_bytes(12), 'base64'), auth.uid(), bp_me_name());
    -- base64url, as the PC makes it
    update repairs set track = translate(rtrim(track, '='), '+/', '-_') where id = rid;
    if dep is not null then
      select * into nr from repairs where id = rid;
      perform bp_repair_money(nr, (dep->>'amount')::bigint, dep->>'method', 'عربون صيانة');
    end if;
  end if;
  return (select bp_repair_json(r) from repairs r where r.id = rid);
end $$;


-- ============================================================================ repairs:deposit {id, amount, method} -> {repair}
create or replace function bp_repairs_deposit(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r repairs; dc jsonb := bp_repair_dep_cfg(); dep jsonb;
begin
  perform bp_require(array['owner','staff']);
  select * into r from repairs where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  if not coalesce((dc->>'later')::boolean, true) then perform bp_raise('DEPOSIT_OFF'); end if;
  perform bp_repair_dep_take(dc);
  dep := bp_repair_dep_clean(jsonb_build_object('amount', a->'amount', 'method', a->'method'), dc);
  if dep is null then perform bp_raise('INVALID_AMOUNT'); end if;
  update repairs set history = bp_repair_hist_cap(bp_json_arr(history) || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'by', bp_me_name(),
      'dep', (dep->>'amount')::bigint, 'method', dep->>'method')))::text,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  perform bp_repair_money(r, (dep->>'amount')::bigint, dep->>'method', 'عربون صيانة');
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;

-- ============================================================================ repairs:status (0020 + the deposit back on cancel)
create or replace function bp_repairs_status(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r repairs; st text := coalesce(a->>'status', ''); wf text; h jsonb; at text := bp_now_local();
  dc jsonb; held bigint; md text; amt bigint := 0;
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
  -- 2.6: cancelling a ticket with a deposit gives it back per the setting (or the choice when it asks)
  held := bp_repair_held(r.history);
  if st = 'cancelled' and held > 0 then
    dc := bp_repair_dep_cfg();
    md := case when dc->>'cancel' = 'ask' then case when a->>'refund' in ('full','fee','keep') then a->>'refund' end else dc->>'cancel' end;
    if md is null then perform bp_raise('REFUND_CHOICE'); end if;
    amt := case md when 'full' then held when 'fee' then greatest(0, held - coalesce((dc->>'fee')::bigint, 0) * 100) else 0 end;
    if amt > 0 then
      if dc->>'refund_who' = 'owner' and bp_role() <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
      h := h || bp_repair_refund(r, amt, 'رد عربون صيانة', case when md = 'fee' then jsonb_build_object('fee', held - amt) else '{}'::jsonb end);
    end if;
  end if;
  update repairs set status = st, waiting_for = wf, history = bp_repair_hist_cap(h)::text,
    received_at = case when st = 'received' then coalesce(received_at, at) else received_at end,
    ready_at = case when st = 'ready' then coalesce(ready_at, at) else ready_at end,
    delivered_at = case when st = 'delivered' then coalesce(delivered_at, at) else delivered_at end,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;

-- ============================================================================ after its delivery sale (called by bp_sales_create, 0062)
-- what is held beyond the deposit the sale took off goes back to the customer
create or replace function bp_repair_after_sale(rid uuid, sid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r repairs; used bigint; over bigint;
begin
  select * into r from repairs where id = rid;
  if r.id is null then return; end if;
  select coalesce(case when credit_ref = rid then credit_applied end, 0) into used from sales where id = sid;
  over := bp_repair_held(r.history) - coalesce(used, 0);
  if over > 0 then
    update repairs set history = bp_repair_hist_cap(bp_json_arr(history) || bp_repair_refund(r, over, 'رد فرق عربون صيانة', '{"over": true}'))::text,
      updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = rid;
  end if;
end $$;

-- ============================================================================ a voided delivery sale: the ticket is ready again
create or replace function bp_repair_on_void() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'void' and old.status is distinct from 'void' then
    update repairs set status = 'ready', sale_id = null, delivered_at = null,
      history = bp_repair_hist_cap(bp_json_arr(history) || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'status', 'ready', 'note', 'إلغاء فاتورة التسليم')))::text,
      updated_at = greatest(now(), updated_at + interval '1 millisecond')
     where sale_id = new.id and status = 'delivered' and deleted_at is null;
  end if;
  return new;
end $$;
create or replace trigger sales_repair_void after update of status on sales for each row execute function bp_repair_on_void();

-- ============================================================================ the tracking page (0020 + the deposit; status steps only)
create or replace function bp_repair_track(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare tok text := coalesce(a->>'token', ''); r repairs; cfg jsonb := bp_repair_cfg(); res jsonb; dc jsonb := bp_repair_dep_cfg();
begin
  if tok !~ '^[A-Za-z0-9_-]{16,32}$' then return null; end if;
  if coalesce((cfg->>'track_link')::boolean, true) = false then return null; end if;
  select * into r from repairs where track = tok and deleted_at is null;
  if r.id is null then return null; end if;
  select jsonb_build_object('label', bp_repair_label(r.device_code, r.repair_no), 'device', r.device, 'status', r.status, 'waiting_for', r.waiting_for,
           'booked_at', r.booked_at, 'received_at', r.received_at, 'ready_at', r.ready_at, 'delivered_at', r.delivered_at,
           'total', case when r.status in ('ready','delivered') then (bp_repair_json(r)->>'total')::bigint end,
           'history', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('at', x->>'at', 'status', x->>'status', 'waiting_for', x->>'waiting_for')) order by o)
                                from jsonb_array_elements(bp_json_arr(r.history)) with ordinality e(x, o) where x ? 'status'), '[]'::jsonb),
           'warranty_days', coalesce((cfg->>'warranty_days')::int, 30))
         || case when coalesce((dc->'show'->>'track')::boolean, true) and r.status not in ('delivered','cancelled') and bp_repair_held(r.history) > 0
              then jsonb_build_object('deposit', bp_repair_held(r.history)) else '{}'::jsonb end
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

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_repairs_deposit(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_repair_dep_cfg()','bp_repair_money(repairs, bigint, text, text)','bp_repair_refund(repairs, bigint, text, jsonb)',
                           'bp_repair_dep_take(jsonb)','bp_repair_after_sale(uuid, uuid)','bp_repair_on_void()'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
