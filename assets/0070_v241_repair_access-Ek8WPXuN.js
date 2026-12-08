const e=`-- 2.4.1 (Crown On March POS): more access for the cashier (cashier-access previews 1-3).
--   * permissions: a new area «الصيانة» (repairs; before 2.4.1 the repair board followed «العملاء»), the detailed switches
--     limits.rep_details / rep_parts / rep_price / rep_tech / rep_ready_edit / rep_status / rep_dep_take / rep_dep_refund /
--     rep_cancel, limits.print_labels and limits.rep_discount_pct. A missing switch means "allowed" (what the area gave
--     before), so older permission objects keep working the same. Mirror of shared/perms.json + electron/perms.js.
--   * staff: everyone gets «الصيانة» = their «العملاء» rights; people on the cashier / supervisor / accountant preset get
--     the new preset (the cashier may now edit tickets, move them along, take a deposit and print labels).
--   * repairs: bp_repairs_* check «الصيانة» and the switches; a switch that is off can be allowed once with a supervisor's
--     or the owner's PIN (approvals kind 'repair', details.actions; Settings › «قوالب الأدوار» › approvers). An edit
--     writes who changed what into the ticket's history ({at, by, edit: [switches], ch: [[field, from, to]]}).
--   * sales: the delivery invoice of a ticket may take a discount up to limits.rep_discount_pct (bp_sales_create, in place).
-- Paste in the Supabase SQL Editor of the «Board Phone POS» project (it is safe to run twice).

-- ============================================================================ permissions
create or replace function bp_perm_areas() returns text[] language sql immutable set search_path = public as
$$ select array['pos','sales','purchases','expenses','products','reports','notes','settings','vaults','close','customers','roster','repairs'] $$;

create or replace function bp_perms_normalize(p jsonb) returns jsonb language plpgsql immutable set search_path = public as $$
declare ar text; ac text; src jsonb; v jsonb; cell jsonb; areas jsonb := '{}'; lim jsonb; l jsonb := '{}'; any_w boolean; k text; n numeric;
  bools constant text[] := array['see_cost','edit_price','open_drawer','export','own_sales_only',
                                 'vault_match','vault_move_sale','vault_transfer','export_customers'];
  -- 2.4.1: missing = true (the area rights decide, as before)
  legacy constant text[] := array['rep_details','rep_parts','rep_price','rep_tech','rep_ready_edit','rep_status',
                                  'rep_dep_take','rep_dep_refund','rep_cancel','print_labels'];
begin
  if p is null or jsonb_typeof(p) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
  if jsonb_typeof(p->'areas') not in ('object','null') or jsonb_typeof(p->'limits') not in ('object','null') then perform bp_raise('INVALID_PERMS'); end if;
  -- 2.4.1: an object without «الصيانة» keeps the customers rights for it
  if jsonb_typeof(p->'areas') = 'object' and not (p->'areas' ? 'repairs') and (p->'areas' ? 'customers') then
    p := jsonb_set(p, '{areas,repairs}', p->'areas'->'customers');
  end if;
  foreach ar in array bp_perm_areas() loop
    src := p->'areas'->ar;
    if src is null or jsonb_typeof(src) = 'null' then src := '{}'; end if;
    if jsonb_typeof(src) <> 'object' then perform bp_raise('INVALID_PERMS'); end if;
    cell := '{}'; any_w := false;
    foreach ac in array array['view','add','edit','delete'] loop
      v := src->ac;
      if v is not null and jsonb_typeof(v) = 'number' and v::text in ('0','1') then v := to_jsonb(v::text = '1'); end if;
      if v is not null and jsonb_typeof(v) not in ('boolean','null') then perform bp_raise('INVALID_PERMS'); end if;
      cell := cell || jsonb_build_object(ac, coalesce(v = 'true'::jsonb, false) and not bp_perm_unused(ar, ac));
      if ac <> 'view' and (cell->>ac)::boolean then any_w := true; end if;
    end loop;
    if any_w then cell := cell || '{"view":true}'; end if;
    areas := areas || jsonb_build_object(ar, cell);
  end loop;
  lim := coalesce(nullif(p->'limits', 'null'::jsonb), '{}');
  foreach k in array bools loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) = 'number' and v::text in ('0','1') then v := to_jsonb(v::text = '1'); end if;
    if v is not null and jsonb_typeof(v) not in ('boolean','null') then perform bp_raise('INVALID_PERMS'); end if;
    l := l || jsonb_build_object(k, coalesce(v = 'true'::jsonb, false));
  end loop;
  foreach k in array legacy loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) = 'number' and v::text in ('0','1') then v := to_jsonb(v::text = '1'); end if;
    if v is not null and jsonb_typeof(v) not in ('boolean','null') then perform bp_raise('INVALID_PERMS'); end if;
    l := l || jsonb_build_object(k, coalesce(v = 'true'::jsonb, v is null or jsonb_typeof(v) = 'null'));
  end loop;
  foreach k in array array['max_discount_pct','refund_limit','rep_discount_pct'] loop
    v := lim->k;
    if v is not null and jsonb_typeof(v) not in ('number','null') then perform bp_raise('INVALID_PERMS'); end if;
    n := coalesce(round((v #>> '{}')::numeric), 0);
    if k in ('max_discount_pct','rep_discount_pct') then n := least(greatest(n, 0), 100); else n := greatest(n, 0); end if;
    l := l || jsonb_build_object(k, n::bigint);
  end loop;
  l := l || jsonb_build_object('refunds', (areas->'sales'->>'add')::boolean, 'edit_invoices', (areas->'sales'->>'edit')::boolean,
                               'void', (areas->'sales'->>'delete')::boolean);
  return jsonb_build_object('v', 1, 'areas', areas, 'limits', l);
end $$;

-- shared/perms.json presets (the 2.4.1 switches a preset leaves off are listed as false)
create or replace function bp_perm_preset(name text) returns jsonb language plpgsql immutable set search_path = public as $$
begin
  return case name
    when 'cashier' then bp_perm_letters('{"pos":"vae","sales":"v","products":"v","notes":"va","close":"va","customers":"va","repairs":"vae"}',
      '{"max_discount_pct":0,"see_cost":false,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":false,"own_sales_only":true,
        "rep_details":true,"rep_parts":true,"rep_price":true,"rep_tech":true,"rep_ready_edit":false,"rep_status":true,"rep_dep_take":true,
        "rep_dep_refund":false,"rep_cancel":false,"print_labels":true,"rep_discount_pct":0}')
    when 'supervisor' then bp_perm_letters('{"pos":"vae","sales":"vae","purchases":"va","expenses":"va","products":"vae","reports":"v","notes":"vaed","vaults":"va","close":"va","customers":"vae","roster":"ve","repairs":"vae"}',
      '{"max_discount_pct":10,"see_cost":false,"edit_price":false,"refund_limit":50000,"open_drawer":true,"export":false,"own_sales_only":false,
        "rep_details":true,"rep_parts":true,"rep_price":true,"rep_tech":true,"rep_ready_edit":true,"rep_status":true,"rep_dep_take":true,
        "rep_dep_refund":true,"rep_cancel":true,"print_labels":true,"rep_discount_pct":10}')
    when 'accountant' then bp_perm_letters('{"sales":"v","purchases":"vae","expenses":"vaed","products":"v","reports":"v","notes":"va","settings":"v","vaults":"v","close":"v","customers":"v","repairs":"v"}',
      '{"max_discount_pct":0,"see_cost":true,"edit_price":false,"refund_limit":0,"open_drawer":false,"export":true,"own_sales_only":false,
        "rep_details":false,"rep_parts":false,"rep_price":false,"rep_tech":false,"rep_ready_edit":false,"rep_status":false,"rep_dep_take":false,
        "rep_dep_refund":false,"rep_cancel":false,"print_labels":true,"rep_discount_pct":0}')
    when 'owner' then bp_perm_letters('{"pos":"vaed","sales":"vaed","purchases":"vaed","expenses":"vaed","products":"vaed","reports":"vaed","notes":"vaed","settings":"vaed","vaults":"vaed","close":"vaed","customers":"vaed","roster":"vaed","repairs":"vaed"}',
      '{"max_discount_pct":100,"see_cost":true,"edit_price":true,"refund_limit":0,"open_drawer":true,"export":true,"own_sales_only":false,"vault_match":true,"vault_move_sale":true,"vault_transfer":true,"export_customers":true,"rep_discount_pct":100}')
    when 'none' then bp_perms_normalize('{}')
    else bp_raise_jsonb('INVALID_PERMS') end;
end $$;

-- staff: «الصيانة» from «العملاء» (normalize), then the people on a preset get its new repair rights and switches
update staff_access sa set perms = bp_perms_normalize(sa.perms), updated_at = now()
where sa.role = 'staff' and sa.perms ? 'areas' and not (sa.perms->'areas' ? 'repairs');
update staff_access sa set
  perms = bp_perms_normalize(jsonb_set(jsonb_set(sa.perms, '{areas,repairs}', bp_perm_preset(sa.preset)->'areas'->'repairs'),
            '{limits}', (sa.perms->'limits') || (select jsonb_object_agg(k, bp_perm_preset(sa.preset)->'limits'->k)
              from unnest(array['rep_details','rep_parts','rep_price','rep_tech','rep_ready_edit','rep_status','rep_dep_take','rep_dep_refund','rep_cancel','print_labels','rep_discount_pct']) k))),
  updated_at = now()
where sa.role = 'staff' and sa.preset in ('cashier','supervisor','accountant') and sa.perms ? 'areas';

-- ============================================================================ approvals kind 'repair'
alter table approvals drop constraint if exists approvals_kind_check;
alter table approvals add constraint approvals_kind_check check (kind in ('discount','refund','return_window','stock_count','uninstall','repair'));
create or replace function bp_approval_kind(k text) returns text language plpgsql immutable set search_path = public as $$
begin
  if k is null or k not in ('discount','refund','return_window','stock_count','uninstall','repair') then perform bp_raise('INVALID_INPUT'); end if;
  return k;
end $$;

-- the PIN at the counter: the owner's; for kind 'repair' also a supervisor's when sales_rules.roles.approvers allows it
-- (default 'owner_sup'). details keep label, summary and, for 'repair', the switches allowed (actions).
create or replace function bp_auth_approve(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_require(array['owner','staff']); k text := bp_approval_kind(a->>'kind'); pin text := coalesce(a->>'pin', '');
  oid uuid := bp_uuid_or_null(a->>'owner_id'); m staff_access; ap approvals;
  det jsonb := case when jsonb_typeof(a->'details') = 'object' then a->'details' else '{}' end;
  sup boolean := false; acts jsonb;
begin
  if k = 'repair' then
    sup := coalesce((select (value::jsonb)->'roles'->>'approvers' from settings where key = 'sales_rules'), 'owner_sup') = 'owner_sup';
    acts := (select coalesce(jsonb_agg(x), '[]') from jsonb_array_elements_text(case when jsonb_typeof(det->'actions') = 'array' then det->'actions' else '[]' end) x
             where x in ('rep_details','rep_parts','rep_price','rep_tech','rep_ready_edit','rep_status','rep_dep_take','rep_dep_refund','rep_cancel','print_labels'));
  end if;
  if bp_pin_failures() >= 5 then return bp_fail('PIN_LOCKED'); end if;
  if not exists (select 1 from staff_access where active = 1 and deleted_at is null and pin_hash is not null and (oid is null or id = oid)
                   and (role = 'owner' or (sup and role = 'staff' and preset = 'supervisor'))) then
    perform bp_raise('PIN_NOT_SET');
  end if;
  if pin ~ '^\\d{4,6}$' then
    select * into m from staff_access
     where active = 1 and deleted_at is null and pin_hash is not null and (oid is null or id = oid)
       and (role = 'owner' or (sup and role = 'staff' and preset = 'supervisor'))
       and extensions.crypt(pin, pin_hash) = pin_hash
     order by case when role = 'owner' then 0 else 1 end, created_at limit 1;
  end if;
  if m.id is null then return bp_pin_failed('approve', jsonb_build_object('kind', k)); end if;
  insert into approvals(id, kind, status, requested_by, requested_by_name, device_code, amount, limit_value, details,
                        decided_by, decided_by_name, decided_at, method, expires_at)
  values (gen_random_uuid(), k, 'approved', auth.uid(), (select display_name from profiles where user_id = auth.uid()), 'W',
          greatest(coalesce(round(bp_num_or(a->>'amount', 'INVALID_INPUT')), 0), 0), greatest(coalesce(round(bp_num_or(a->>'limit_value', 'INVALID_INPUT')), 0), 0),
          jsonb_strip_nulls(jsonb_build_object('label', left(det->>'label', 60), 'summary', left(det->>'summary', 300), 'actions', acts)),
          m.id, m.display_name, now(), 'pin', now() + interval '10 minutes')
  returning * into ap;
  perform bp_log('approval.approve', 'alert', 'approval', ap.id::text, ap.details->>'label',
                 jsonb_build_object('kind', ap.kind, 'amount', ap.amount, 'limit_value', ap.limit_value, 'method', 'pin', 'owner', m.display_name));
  return bp_approval_json(ap);
end $$;

-- the request sent to the owner's phone keeps the switches asked for too
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_approvals_request(jsonb)'::regprocedure);
  if position('''actions''' in d) = 0 then
    n := replace(d, 'jsonb_strip_nulls(jsonb_build_object(''label'', left(det->>''label'', 60), ''summary'', left(det->>''summary'', 300)))',
                    'jsonb_strip_nulls(jsonb_build_object(''label'', left(det->>''label'', 60), ''summary'', left(det->>''summary'', 300), ''actions'', case when jsonb_typeof(det->''actions'') = ''array'' then det->''actions'' end))');
    if n = d then raise exception 'bp_approvals_request: the details were not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ repairs: the switches
-- a switch of the signed-in person (owner: always; a missing one: allowed)
create or replace function bp_rep_ok(k text) returns boolean language sql stable security definer set search_path = public as
$$ select bp_role() = 'owner' or coalesce((bp_limit(k) #>> '{}')::boolean, true) $$;
-- the switches a step needs: the ones that are off need an approval given for them (kind 'repair'), marked used for ref
create or replace function bp_repair_rep(keys text[], appr uuid, ref uuid) returns void
language plpgsql security definer set search_path = public as $$
declare off text[]; ap approvals;
begin
  select coalesce(array_agg(k), '{}') into off from unnest(keys) k where not bp_rep_ok(k);
  if cardinality(off) = 0 then return; end if;
  if appr is null then
    perform bp_log('limit.exceeded', 'alert', 'approval', null, null, jsonb_build_object('kind', 'repair', 'actions', to_jsonb(off)), 'alert');
    perform bp_raise('APPROVAL_REQUIRED');
  end if;
  update approvals set status = 'used', used_ref = ref, updated_at = now()
   where id = appr and status = 'approved' and requested_by = auth.uid() and kind = 'repair' and expires_at > now() and deleted_at is null
     and coalesce(details->'actions', '[]'::jsonb) @> to_jsonb(off)
  returning * into ap;
  if ap.id is null then perform bp_raise('APPROVAL_INVALID'); end if;
end $$;
create or replace function bp_repair_dep_take(dc jsonb) returns void language plpgsql stable security definer set search_path = public as $$
begin
  if dc->>'mode' = 'none' then perform bp_raise('DEPOSIT_OFF'); end if;
  perform bp_need('repairs', case when dc->>'take' = 'edit' then 'edit' else 'add' end);
end $$;
-- the parts as the history shows them: «name×qty، …»
create or replace function bp_repair_parts_text(v jsonb) returns text language sql immutable set search_path = public as
$$ select coalesce(string_agg((x->>'name') || '×' || (x->>'qty'), '، ' order by o), '') from jsonb_array_elements(case when jsonb_typeof(v) = 'array' then v else '[]' end) with ordinality e(x, o) $$;

-- the board / one ticket / delete: «الصيانة» instead of «العملاء» (in place)
do $$ declare f text; d text; n text;
begin
  foreach f in array array['bp_repairs_list(jsonb)','bp_repairs_get(jsonb)','bp_repairs_delete(jsonb)'] loop
    d := pg_get_functiondef(f::regprocedure);
    n := replace(replace(d, 'bp_need(''customers'', ''view'')', 'bp_need(''repairs'', ''view'')'), 'bp_need(''customers'', ''delete'')', 'bp_need(''repairs'', ''delete'')');
    if n <> d then execute n; end if;
  end loop;
end $$;

-- ============================================================================ repairs:save (0060 + «الصيانة», the switches, the edit history)
create or replace function bp_repairs_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare rid uuid := bp_uuid_or_null(a->>'id'); old repairs; nm text := nullif(trim(coalesce(a->>'customer_name', '')), '');
  dv text := nullif(trim(coalesce(a->>'device', '')), ''); ph text; pr bigint; es bigint; st text; no int; pts jsonb; ba text; cfg jsonb := bp_repair_cfg();
  dc jsonb := bp_repair_dep_cfg(); dep jsonb; dmin bigint; nr repairs;
  nv jsonb; ov jsonb; f text; g text; groups text[] := '{}'; ch jsonb := '[]'; hit boolean; a1 text; b1 text; appr uuid := bp_uuid_or_null(a->>'approvalId');
  grp constant jsonb := '{"rep_details":["contact_id","customer_name","customer_phone","device","issue","serial","passcode","accessories","device_condition","note"],
                          "rep_parts":["parts","price"],"rep_price":["estimate"],"rep_tech":["tech_id","tech_name","booked_at"]}';
begin
  perform bp_require(array['owner','staff']);
  if (a->>'id') is not null and rid is null then perform bp_raise('INVALID_ID'); end if;
  if rid is not null then
    select * into old from repairs where id = rid and deleted_at is null;
    if old.id is null then perform bp_raise('NOT_FOUND'); end if;
  end if;
  perform bp_need('repairs', case when old.id is not null then 'edit' else 'add' end);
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
    -- 2.4.1: what changed decides the switches it needs (shared/repairs.mjs repairEdits)
    nv := jsonb_build_object('contact_id', bp_uuid_or_null(a->>'contact_id'), 'customer_name', left(nm, 80), 'customer_phone', ph, 'device', left(dv, 80),
      'issue', nullif(trim(coalesce(a->>'issue', '')), ''), 'serial', nullif(trim(coalesce(a->>'serial', '')), ''),
      'passcode', nullif(trim(coalesce(a->>'passcode', '')), ''), 'accessories', nullif(trim(coalesce(a->>'accessories', '')), ''),
      'device_condition', nullif(trim(coalesce(a->>'device_condition', '')), ''), 'note', nullif(trim(coalesce(a->>'note', '')), ''),
      'parts', bp_repair_parts_text(pts), 'price', pr, 'estimate', es, 'tech_id', bp_uuid_or_null(a->>'tech_id'),
      'tech_name', nullif(trim(coalesce(a->>'tech_name', '')), ''), 'booked_at', ba);
    ov := to_jsonb(old) || jsonb_build_object('parts', bp_repair_parts_text(bp_json_arr(old.parts)));
    for g in select jsonb_object_keys(grp) loop
      hit := false;
      for f in select jsonb_array_elements_text(grp->g) loop
        a1 := coalesce(ov->>f, ''); b1 := coalesce(nv->>f, '');
        if a1 = b1 then continue; end if;
        hit := true;
        if f not in ('tech_id','contact_id') and jsonb_array_length(ch) < 12 then
          ch := ch || jsonb_build_array(jsonb_build_array(f,
            case when a1 = '' then '' when f = 'passcode' then '••••' when f = 'booked_at' then left(replace(a1, 'T', ' '), 16) else left(a1, 60) end,
            case when b1 = '' then '' when f = 'passcode' then '••••' when f = 'booked_at' then left(replace(b1, 'T', ' '), 16) else left(b1, 60) end));
        end if;
      end loop;
      if hit then groups := groups || g; end if;
    end loop;
    if cardinality(groups) = 0 then return (select bp_repair_json(r) from repairs r where r.id = rid); end if;
    perform bp_repair_rep(groups || case when old.status = 'ready' then array['rep_ready_edit'] else '{}'::text[] end, appr, old.id);
    update repairs set contact_id = bp_uuid_or_null(a->>'contact_id'), customer_name = left(nm, 80), customer_phone = ph, device = left(dv, 80),
      issue = nullif(trim(coalesce(a->>'issue', '')), ''), serial = nullif(trim(coalesce(a->>'serial', '')), ''),
      passcode = nullif(trim(coalesce(a->>'passcode', '')), ''), accessories = nullif(trim(coalesce(a->>'accessories', '')), ''),
      device_condition = nullif(trim(coalesce(a->>'device_condition', '')), ''),
      estimate = es, price = pr, tech_id = bp_uuid_or_null(a->>'tech_id'), tech_name = nullif(trim(coalesce(a->>'tech_name', '')), ''),
      booked_at = ba, note = nullif(trim(coalesce(a->>'note', '')), ''), parts = pts::text,
      history = bp_repair_hist_cap(bp_json_arr(history) || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'by', bp_me_name(),
                  'edit', to_jsonb(groups), 'ch', ch)))::text,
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
    rid := coalesce(rid, gen_random_uuid());
    if dep is not null then
      perform bp_repair_dep_take(dc);
      perform bp_repair_rep(array['rep_dep_take'], appr, rid);
    end if;
    update invoice_counters set next_no = next_no + 1 where device_code = 'RW' returning next_no - 1 into no;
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

-- ============================================================================ repairs:deposit (0060 + «قبض العربون»)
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
  perform bp_repair_rep(array['rep_dep_take'], bp_uuid_or_null(a->>'approvalId'), r.id);
  update repairs set history = bp_repair_hist_cap(bp_json_arr(history) || jsonb_build_array(jsonb_build_object('at', bp_now_local(), 'by', bp_me_name(),
      'dep', (dep->>'amount')::bigint, 'method', dep->>'method')))::text,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  perform bp_repair_money(r, (dep->>'amount')::bigint, dep->>'method', 'عربون صيانة');
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;

-- ============================================================================ repairs:status (0060 + «تغيير الحالة» / «إلغاء الطلب» / «رد العربون»)
create or replace function bp_repairs_status(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r repairs; st text := coalesce(a->>'status', ''); wf text; h jsonb; at text := bp_now_local();
  dc jsonb; held bigint; md text; amt bigint := 0; keys text[];
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('repairs', 'add');
  select * into r from repairs where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if st not in ('booked','received','waiting','repairing','ready','delivered','cancelled') or st = r.status then perform bp_raise('INVALID_STATUS'); end if;
  if r.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  if st in ('delivered','cancelled') then perform bp_need('repairs', 'edit'); end if;
  keys := array[case when st = 'cancelled' then 'rep_cancel' else 'rep_status' end];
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
      keys := keys || 'rep_dep_refund'::text;
      h := h || bp_repair_refund(r, amt, 'رد عربون صيانة', case when md = 'fee' then jsonb_build_object('fee', held - amt) else '{}'::jsonb end);
    end if;
  end if;
  perform bp_repair_rep(keys, bp_uuid_or_null(a->>'approvalId'), r.id);
  update repairs set status = st, waiting_for = wf, history = bp_repair_hist_cap(h)::text,
    received_at = case when st = 'received' then coalesce(received_at, at) else received_at end,
    ready_at = case when st = 'ready' then coalesce(ready_at, at) else ready_at end,
    delivered_at = case when st = 'delivered' then coalesce(delivered_at, at) else delivered_at end,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;

-- ============================================================================ sales:create: the repair discount (in place)
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('rep_discount_pct' in d) = 0 then
    n := replace(d, 'pct := bp_lim_int(''max_discount_pct'');',
                    'pct := bp_lim_int(''max_discount_pct'');' || chr(10) ||
                    '      -- 2.4.1 (0070): a repair''s delivery invoice may go up to the maintenance discount limit' || chr(10) ||
                    '      if rp.id is not null then pct := greatest(pct, bp_lim_int(''rep_discount_pct'')); end if;');
    if n = d then raise exception 'bp_sales_create: the discount limit step was not found'; end if;
    execute n;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_repairs_save(jsonb)','bp_repairs_deposit(jsonb)','bp_repairs_status(jsonb)','bp_repairs_list(jsonb)','bp_repairs_get(jsonb)',
                           'bp_repairs_delete(jsonb)','bp_auth_approve(jsonb)','bp_approvals_request(jsonb)','bp_sales_create(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['bp_rep_ok(text)','bp_repair_rep(text[], uuid, uuid)','bp_repair_dep_take(jsonb)','bp_repair_parts_text(jsonb)',
                           'bp_perm_areas()','bp_perm_preset(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;
`;export{e as default};
