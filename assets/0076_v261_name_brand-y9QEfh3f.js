const e=`-- «Product name, Brand» (Crown On March POS, approved previews brand-name 1-3, 2026-12-08).
--   * bp_sale_json: a sub product (variant) without a brand of its own gives its main product's brand, so receipts,
--     the A4 invoice and the invoice link page print «Product name, Brand» for variants too (the PC does the same).
--   The settings themselves live in sales_rules.prodnames.full (the cloud keeps unknown keys of sales_rules), so
--   nothing else changes. No sync change (sync_rules stays 30).
-- Paste in the Supabase SQL Editor (project «Board Phone POS») after 0075. It is safe to run twice.

do $$ declare d text; n text;
begin
  d := pg_get_functiondef('bp_sale_json(uuid, boolean)'::regprocedure);
  if position('pbb.brand' in d) = 0 then
    n := replace(d, '''brand'', pr.brand, ',
      '''brand'', coalesce(pr.brand, (select pbb.brand from products pbb where pbb.id = pr.parent_id)), ');
    if n = d then raise exception 'bp_sale_json: the item brand was not found'; end if;
    execute n;
  end if;
end $$;
`;export{e as default};
