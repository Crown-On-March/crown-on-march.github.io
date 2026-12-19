const e=`-- 2026-12-16 (supplier follow-up previews 1-4): repair part orders get a draft, «أرسل الآن», «أكّد المورد», a reminder and
-- «إلغاء» of a draft. Only bp_repairs_event changes (shared/repair-parts.mjs openOrders / electron/repairs.js addEvent);
-- no new table, column or setting check (the new repair_settings.porder keys are read by the screens only).

-- ============================================================================ repairs:event
-- {id, kind: 'diag' | 'order' | 'arrived' | 'return' | 'send' | 'confirm' | 'remind' | 'cancel', key, …}
-- (the same rules as electron/repairs.js addEvent; 0092 + the follow-up steps)
create or replace function bp_repairs_event(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r repairs; kind text := coalesce(a->>'kind', ''); at text := bp_now_local(); po jsonb := bp_repair_porder();
  pts jsonb; h jsonb; entry jsonb; k text := lower(coalesce(a->>'key', '')); ordr jsonb; idx int[]; i int; p jsonb; g jsonb;
  fee bigint; eta int; payer text; pay text; poid text; sup text; cost bigint; pid uuid; items jsonb := '[]'; mins int; cat uuid;
  appr uuid := bp_uuid_or_null(a->>'approvalId'); drft boolean; j int; pr bigint;
begin
  perform bp_require(array['owner','staff']);
  select * into r from repairs where id = bp_uuid_or_null(a->>'id') and deleted_at is null for update;
  if r.id is null then perform bp_raise('NOT_FOUND'); end if;
  if r.status in ('delivered','cancelled') then perform bp_raise('REPAIR_CLOSED'); end if;
  pts := bp_json_arr(r.parts); h := bp_json_arr(r.history);
  if kind = 'diag' then
    perform bp_need('repairs', 'add');
    perform bp_repair_rep(array['rep_status'], appr, r.id);
    if r.status not in ('received','waiting','repairing') then perform bp_raise('INVALID_STATUS'); end if;
    entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'diag');
  elsif kind in ('order','arrived','return','send','confirm','remind','cancel') then
    perform bp_need('repairs', 'edit');
    if not (po->>'on')::boolean then perform bp_raise('FEATURE_OFF'); end if;
    if po->>'who' = 'owner' and bp_role() <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
    perform bp_repair_rep(array['rep_parts'] || case when r.status = 'ready' then array['rep_ready_edit'] else '{}'::text[] end, appr, r.id);
    if k !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then perform bp_raise('INVALID_ID'); end if;
    select x into ordr from jsonb_array_elements(h) x where x->>'ev' = 'order' and x->>'key' = k limit 1;
    if kind = 'order' then
      if ordr is not null then perform bp_raise('DUPLICATE'); end if;
      select coalesce(array_agg(distinct v::int), '{}') into idx from jsonb_array_elements_text(case when jsonb_typeof(a->'idx') = 'array' then a->'idx' else '[]' end) v
       where v ~ '^\\d{1,2}$' and v::int < jsonb_array_length(pts) and coalesce(pts->(v::int)->'ord'->'fee', 'false'::jsonb) <> 'true'::jsonb;
      if cardinality(idx) = 0 then perform bp_raise('EMPTY_ORDER'); end if;
      sup := left(nullif(trim(coalesce(a->>'sup', '')), ''), 80);
      if sup is null then perform bp_raise('SUPPLIER_REQUIRED'); end if;
      fee := round(bp_num_or(a->>'fee', 'INVALID_PRICE'));
      if fee is null or fee < 0 or fee > 1000000 then perform bp_raise('INVALID_PRICE'); end if;
      eta := case when coalesce(a->>'eta', '') ~ '^\\d{1,4}$' and (a->>'eta')::int <= 1440 then (a->>'eta')::int else (po->>'eta')::int end;
      payer := case when a->>'payer' in ('shop','customer','half') then a->>'payer' else po->>'payer' end;
      poid := case when coalesce(a->>'po', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then lower(a->>'po') end;
      foreach i in array idx loop
        pts := jsonb_set(pts, array[i::text], (pts->i) || jsonb_build_object('ord',
                   coalesce(pts->i->'ord', '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('st', 'ordered', 'po', poid,
                     'cost', case when coalesce(a->'costs'->>(i::text), '') ~ '^\\d{1,9}$' then (a->'costs'->>(i::text))::bigint end))));
      end loop;
      if fee > 0 and payer <> 'shop' then
        pts := pts || jsonb_build_array(jsonb_build_object('product_id', null, 'name', 'رسوم توصيل قطعة الغيار', 'qty', 1,
                   'price', case when payer = 'half' then round(fee / 200.0) * 100 else fee end,
                   'ord', jsonb_strip_nulls(jsonb_build_object('st', 'arrived', 'fee', true, 'po', poid))));
      end if;
      if jsonb_array_length(pts) > 30 then perform bp_raise('INVALID_INPUT'); end if;
      entry := jsonb_strip_nulls(jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'order', 'key', k, 'po', poid,
                 'pl', case when poid is not null then left(nullif(trim(coalesce(a->>'pl', '')), ''), 20) end, 'sup', sup,
                 'ph', left(nullif(trim(coalesce(a->>'ph', '')), ''), 20), 'fee', fee, 'eta', eta, 'payer', payer, 'idx', to_jsonb(idx),
                 'draft', case when a->'draft' = 'true'::jsonb then true end));
    else
      if ordr is null then perform bp_raise('NOT_FOUND'); end if;
      if exists (select 1 from jsonb_array_elements(h) x where x->>'ev' in ('arrived','return','cancel') and x->>'key' = k) then perform bp_raise('ORDER_LOCKED'); end if;
      select coalesce(array_agg(v::int), '{}') into idx from jsonb_array_elements_text(ordr->'idx') v where v ~ '^\\d{1,2}$';
      drft := ordr->'draft' = 'true'::jsonb and not exists (select 1 from jsonb_array_elements(h) x where x->>'ev' = 'send' and x->>'key' = k);
      if kind = 'send' then
        if not drft then perform bp_raise('INVALID_STATUS'); end if;
        entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'send', 'key', k);
      elsif kind = 'confirm' then
        if drft or exists (select 1 from jsonb_array_elements(h) x where x->>'ev' = 'confirm' and x->>'key' = k) then perform bp_raise('INVALID_STATUS'); end if;
        entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'confirm', 'key', k);
      elsif kind = 'remind' then
        if drft then perform bp_raise('INVALID_STATUS'); end if;
        entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'remind', 'key', k);
      elsif kind = 'cancel' then
        if not drft then perform bp_raise('INVALID_STATUS'); end if;
        foreach i in array idx loop
          if pts->i->'ord'->>'st' = 'ordered' then
            pts := jsonb_set(pts, array[i::text], (pts->i) || jsonb_build_object('ord', ((pts->i->'ord') - 'po') || '{"st": "need"}'::jsonb));
          end if;
        end loop;
        -- the customer's fee line of this order, unless a later open order points at a part after it
        if coalesce((ordr->>'fee')::bigint, 0) > 0 and coalesce(ordr->>'payer', 'shop') <> 'shop' then
          pr := case when ordr->>'payer' = 'half' then round((ordr->>'fee')::bigint / 200.0) * 100 else (ordr->>'fee')::bigint end;
          select max(o - 1) into j from jsonb_array_elements(pts) with ordinality e(x, o)
           where x->'ord'->'fee' = 'true'::jsonb and (x->>'price')::bigint = pr
             and coalesce(x->'ord'->>'po', '') = coalesce(ordr->>'po', '');
          if j is not null and not exists (
               select 1 from jsonb_array_elements(h) x, jsonb_array_elements_text(x->'idx') v
                where x->>'ev' = 'order' and x->>'key' <> k and v ~ '^\\d{1,2}$' and v::int > j
                  and not exists (select 1 from jsonb_array_elements(h) y where y->>'ev' in ('arrived','return','cancel') and y->>'key' = x->>'key')) then
            pts := pts - j;
          end if;
        end if;
        entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'cancel', 'key', k);
      elsif kind = 'return' then
        foreach i in array idx loop
          if pts->i->'ord'->>'st' = 'ordered' then
            pts := jsonb_set(pts, array[i::text], (pts->i) || jsonb_build_object('ord', ((pts->i->'ord') - 'po') || '{"st": "need"}'::jsonb));
          end if;
        end loop;
        entry := jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'return', 'key', k);
      else
        fee := round(bp_num_or(a->>'fee', 'INVALID_PRICE'));
        if fee is null or fee < 0 or fee > 1000000 then perform bp_raise('INVALID_PRICE'); end if;
        pay := case when a->>'pay' in ('cash','credit','transfer','card') then a->>'pay' else po->>'pay' end;
        foreach i in array idx loop
          p := pts->i;
          continue when p is null;
          select x into g from jsonb_array_elements(case when jsonb_typeof(a->'parts') = 'array' then a->'parts' else '[]' end) x where x->>'i' = i::text limit 1;
          if g is null or nullif(g->>'cost', '') is null then cost := coalesce((p->'ord'->>'cost')::bigint, 0);
          else
            cost := round(bp_num_or(g->>'cost', 'INVALID_PRICE'));
            if cost is null or cost < 0 or cost > 100000000 then perform bp_raise('INVALID_PRICE'); end if;
          end if;
          pid := bp_uuid_or_null(p->>'product_id');
          if nullif(g->>'product_id', '') is not null then
            select id into pid from products where id = bp_uuid_or_null(g->>'product_id') and deleted_at is null;
            if pid is null then perform bp_raise('NOT_FOUND'); end if;
          elsif pid is null and cost > 0 then
            perform bp_repair_expense(r, cost * greatest(coalesce((p->>'qty')::int, 1), 1), 'e0a70001-0000-4000-8000-0000000000d2', 'قطع صيانة', 'Repair parts', p->>'name', pay);
          end if;
          pts := jsonb_set(pts, array[i::text], p || jsonb_build_object('product_id', pid,
                     'ord', coalesce(p->'ord', '{}'::jsonb) || jsonb_build_object('st', 'arrived', 'cost', cost)));
          if jsonb_array_length(items) < 10 then items := items || jsonb_build_array(jsonb_build_object('n', p->>'name', 'c', cost)); end if;
        end loop;
        cat := case when exists (select 1 from expense_categories where id = (po->>'exp_cat')::uuid and deleted_at is null) then (po->>'exp_cat')::uuid
                    else 'e0a70001-0000-4000-8000-0000000000d1'::uuid end;
        perform bp_repair_expense(r, fee, cat, 'توصيل قطع الصيانة', 'Repair parts delivery', trim('توصيل ' || coalesce(ordr->>'sup', '')), pay);
        mins := case when coalesce(a->>'mins', '') ~ '^\\d{1,4}$' and (a->>'mins')::int between 1 and 9999 then (a->>'mins')::int end;
        entry := jsonb_strip_nulls(jsonb_build_object('at', at, 'by', bp_me_name(), 'ev', 'arrived', 'key', k, 'sup', ordr->>'sup', 'fee', fee, 'pay', pay,
                   'mins', mins, 'items', items));
      end if;
    end if;
  else
    perform bp_raise('INVALID_INPUT');
  end if;
  update repairs set parts = pts::text, history = bp_repair_hist_cap(h || jsonb_build_array(entry))::text,
    updated_at = greatest(now(), repairs.updated_at + interval '1 millisecond') where id = r.id;
  return jsonb_build_object('repair', (select bp_repair_json(x) from repairs x where x.id = r.id));
end $$;
`;export{e as default};
