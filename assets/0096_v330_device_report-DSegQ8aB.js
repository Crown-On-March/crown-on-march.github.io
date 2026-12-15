const e=`-- 3.3 (device-templates previews 1-5, approved 2026-12-10): sub products from ready device-model templates.
-- Only this read function is new: the template settings and saved templates live in repair_settings.devtpl (an
-- existing synced setting, checked by bp_setting_check), and a model is a normal variant attribute {"device": "..."}.
--   * bp_reports_devices({from, to}): per product, pieces sold (paid sales - returns + debit notes), pieces bought
--     (posted purchase invoices), revenue and profit (profit only with «see cost»). The page groups by model.
-- Mirror of electron/devreport.js.
create or replace function bp_reports_devices(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost(); f text := a->>'from'; t text := a->>'to'; t2 text; rows_ jsonb;
begin
  if f is null or t is null then perform bp_raise('RANGE_REQUIRED'); end if;
  t2 := bp_add_days(t, 1);
  select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'sold', u.sold, 'bought', u.bought, 'revenue', u.rev,
           'profit', case when sc then u.prof end)), '[]') into rows_ from (
    select id, sum(sold) sold, sum(bought) bought, sum(rev) rev, sum(prof) prof from (
      select i.product_id id, i.qty sold, 0 bought, i.line_total rev, i.line_total - i.cost * i.qty prof
        from sale_items i join sales s on s.id = i.sale_id
       where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.product_id is not null
         and s.sold_at >= f and s.sold_at < t2
      union all
      select ai.product_id, case when d.doc_type = 'DN' then ai.qty else -ai.qty end, 0,
             case when d.doc_type = 'DN' then ai.line_total else -ai.line_total end,
             case when d.doc_type = 'DN' then ai.line_total - ai.cost * ai.qty
                  else -(ai.line_total - case when ai.restock = 'damaged' then 0 else ai.cost * ai.qty end) end
        from adjustment_items ai join adjustments d on d.id = ai.adjustment_id join sales s on s.id = d.sale_id
       where ai.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
         and ai.product_id is not null and d.issued_at >= f and d.issued_at < t2
      union all
      select pi.product_id, 0, pi.qty, 0, 0
        from purchase_items pi join purchases pu on pu.id = pi.purchase_id
       where pu.status = 'posted' and pu.deleted_at is null and pi.deleted_at is null and pi.product_id is not null
         and pu.purchased_at >= f and pu.purchased_at < t2
    ) x group by id) u;
  return jsonb_build_object('from', f, 'to', t, 'rows', rows_);
end $$;

revoke all on function bp_reports_devices(jsonb) from public, anon;
grant execute on function bp_reports_devices(jsonb) to authenticated;
`;export{e as default};
