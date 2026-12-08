const e=`-- 2.6 the repair deposit (العربون) at the delivery sale. Apply after 0060, and after 0061 when it ships in the same
-- batch (sale notes): bp_sales_create and bp_sale_json are patched in place (not copied), so this file keeps whatever
-- 0057 / 0061 made of them.
--   * bp_sales_create: a ticket's held deposit (bp_repair_held, 0060) is taken off its delivery invoice like store
--     credit (credit_applied, credit_ref = the ticket; one credit per sale); after the ticket is delivered,
--     bp_repair_after_sale gives back what was held beyond the total.
--   * bp_sale_json: deposit_order names the ticket (R-W-0042) as it names a customer order.
do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('bp_repair_held' in d) = 0 then
    n := replace(d, '  -- 1.4 cash screen: the cash handed over',
      '  -- 2.6 (0062): the deposit held on a repair ticket is taken off its delivery invoice (credit_ref = the ticket)' || chr(10) ||
      '  if co.id is null and rp.id is not null and bp_repair_held(rp.history) > 0 then' || chr(10) ||
      '    if camt > 0 then perform bp_raise(''CREDIT_INSUFFICIENT''); end if; -- one credit per sale' || chr(10) ||
      '    camt := least(bp_repair_held(rp.history), tot);' || chr(10) ||
      '  end if;' || chr(10) ||
      '  -- 1.4 cash screen: the cash handed over');
    if n = d then raise exception 'bp_sales_create: the cash screen step was not found'; end if;
    d := n;
    n := replace(d, 'case when camt > 0 and co.id is not null then co.id end)',
                    'case when camt > 0 and co.id is not null then co.id end, case when camt > 0 and rp.id is not null then rp.id end)');
    if n = d then raise exception 'bp_sales_create: the credit_ref value was not found'; end if;
    d := n;
    n := replace(d, 'where id = rp.id;', 'where id = rp.id;' || chr(10) || '    perform bp_repair_after_sale(rp.id, sid);');
    if n = d then raise exception 'bp_sales_create: the delivered step was not found'; end if;
    execute n;
  end if;
  d := pg_get_functiondef('bp_sale_json(uuid, boolean)'::regprocedure);
  if position('bp_repair_label' in d) = 0 then
    n := replace(d, '(select bp_custorder_label(o.device_code, o.order_no) from customer_orders o where o.id = s.credit_ref)',
      'coalesce((select bp_custorder_label(o.device_code, o.order_no) from customer_orders o where o.id = s.credit_ref),'
      || ' (select bp_repair_label(x.device_code, x.repair_no) from repairs x where x.id = s.credit_ref))');
    if n = d then raise exception 'bp_sale_json: deposit_order was not found'; end if;
    execute n;
  end if;
end $$;
`;export{e as default};
