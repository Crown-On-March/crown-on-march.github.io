const e=`-- 0039: Board Phone POS 1.9.8 — the old program's sales in Reports and Insights (mirror of the PC's migration v21,
-- electron/archive.js and electron/repo.js / insights.js).
--  * sales_archive_lines: the items of an archived invoice or return (imported from the "بنود المبيعات" sheet after the
--    sales / returns sheets). A re-import of a document's items replaces them (deleted_batch keeps the replaced ones
--    for the undo). product_id / category_id are matched at import: the barcode of a product in the shop, then the
--    category's Arabic / English name. A blank cost takes the linked product's cost.
--  * sales_archive.lines_count / cost_total (null while an item's cost is unknown).
--  * sales_rules.data_io.archive_in_reports (default off): when on, the archive counts in bp_range_totals (P&L, sales,
--    VAT, returns), bp_by_payment, bp_top_products, the sales by category and bp_insights_get. Stock, vaults and invoice
--    numbers never change.
-- Safe to run twice.
alter table sales_archive add column if not exists lines_count int not null default 0;
alter table sales_archive add column if not exists cost_total bigint;

create table if not exists sales_archive_lines (
  id uuid primary key default gen_random_uuid(),
  archive_id uuid not null references sales_archive(id),
  kind text not null check (kind in ('sale', 'return')),
  doc_at text not null,
  barcode text, name text not null, category text, product_id uuid, category_id uuid,
  qty int not null check (qty >= 1), price bigint not null check (price >= 0), line_total bigint not null, cost bigint check (cost is null or cost >= 0),
  batch_id uuid not null, deleted_batch uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists sales_archive_lines_doc on sales_archive_lines(archive_id);
create index if not exists sales_archive_lines_at on sales_archive_lines(doc_at);
create index if not exists sales_archive_lines_batch on sales_archive_lines(batch_id);
create index if not exists sales_archive_lines_sync_xid on sales_archive_lines(sync_xid);
alter table sales_archive_lines enable row level security;
revoke all on sales_archive_lines from anon, authenticated;

-- does the archive count in Reports and Insights (Settings › Import & export)
create or replace function bp_arch_on() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((bp_sale_rules()->'data_io'->>'archive_in_reports')::boolean, false)
$$;

-- the archive's live items as sale lines (returns negative); empty while the setting is off
create or replace function bp_arch_lines() returns table(product_id uuid, category_id uuid, name text, doc_at text, sid uuid, kind text, q bigint, v bigint, c bigint)
language sql stable security definer set search_path = public as $$
  select l.product_id, l.category_id, l.name, l.doc_at, s.id, l.kind,
         case when l.kind = 'sale' then l.qty else -l.qty end::bigint, case when l.kind = 'sale' then l.line_total else -l.line_total end,
         case when l.kind = 'sale' then coalesce(l.cost, 0) * l.qty else -coalesce(l.cost, 0) * l.qty end
    from sales_archive_lines l join sales_archive s on s.id = l.archive_id
   where bp_arch_on() and l.deleted_at is null and s.deleted_at is null
$$;

-- the archive's payment text -> cash / card / transfer / credit (shared/dataio.mjs payOf)
create or replace function bp_pay_of(v text) returns text language sql immutable set search_path = public as $$
  select case lower(regexp_replace(trim(coalesce(v, '')), '\\s+', ' ', 'g'))
    when 'نقدي' then 'cash' when 'نقد' then 'cash' when 'كاش' then 'cash' when 'cash' then 'cash'
    when 'بطاقة' then 'card' when 'مدى' then 'card' when 'شبكة' then 'card' when 'card' then 'card' when 'mada' then 'card'
    when 'تحويل' then 'transfer' when 'transfer' then 'transfer'
    when 'آجل' then 'credit' when 'اجل' then 'credit' when 'credit' then 'credit' end
$$;

-- recount one archive document from its live items
create or replace function bp_archive_recount(aid uuid) returns void language plpgsql security definer set search_path = public as $$
declare n int; c bigint; unk int;
begin
  select count(*), sum(cost * qty), count(*) filter (where cost is null) into n, c, unk from sales_archive_lines where archive_id = aid and deleted_at is null;
  update sales_archive set lines_count = n, cost_total = case when n > 0 and unk = 0 then coalesce(c, 0) end,
         updated_at = greatest(now(), updated_at + interval '1 millisecond') where id = aid;
end $$;

-- {rows: [{doc_no, kind, barcode, name, category, qty, price, cost}] (money in halalas, price = unit price with VAT),
--  dry_run, file_name, batch_id?} -> {created, docs, skipped, errors, batch_id, dry_run}
create or replace function bp_archive_lines(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare rws jsonb := a->'rows'; dry boolean := coalesce((a->>'dry_run')::boolean, false);
  b uuid := coalesce(bp_uuid_or_null(a->>'batch_id'), gen_random_uuid()); r jsonb; i int := 0;
  created int := 0; skipped int := 0; errs jsonb := '[]'; ok jsonb := '[]'; docs uuid[] := '{}';
  no text; k text; nm text; q numeric; pr numeric; co numeric; aid uuid; da text; p products; cid uuid;
  fname text := nullif(left(trim(coalesce(a->>'file_name', '')), 200), ''); x jsonb; d uuid;
begin
  perform bp_need('sales', 'view');
  perform bp_io_gate('import');
  if exists (select 1 from trial_resets where kind = 'official' and deleted_at is null) then perform bp_raise('ARCHIVE_CLOSED'); end if;
  if rws is null or jsonb_typeof(rws) <> 'array' or jsonb_array_length(rws) = 0 then perform bp_raise('IMPORT_EMPTY'); end if;
  if jsonb_array_length(rws) > 20000 then perform bp_raise('IMPORT_TOO_MANY'); end if;
  for r in select y from jsonb_array_elements(rws) y loop
    i := i + 1;
    if jsonb_typeof(r) <> 'object' then r := '{}'; end if;
    no := nullif(trim(coalesce(r->>'doc_no', '')), '');
    k := case when coalesce(r->>'kind', '') in ('', 'sale') then 'sale' when r->>'kind' = 'return' then 'return' end;
    nm := nullif(trim(coalesce(r->>'name', '')), '');
    if no is null or length(no) > 60 then errs := errs || jsonb_build_object('row', i, 'field', 'doc_no', 'code', 'REQUIRED'); skipped := skipped + 1; continue; end if;
    if k is null then errs := errs || jsonb_build_object('row', i, 'field', 'kind', 'code', 'INVALID_INPUT'); skipped := skipped + 1; continue; end if;
    if nm is null then errs := errs || jsonb_build_object('row', i, 'field', 'name', 'code', 'REQUIRED'); skipped := skipped + 1; continue; end if;
    q := case when jsonb_typeof(r->'qty') = 'number' then (r->>'qty')::numeric end;
    if q is null or q <> round(q) or q < 1 or q > 1e6 then errs := errs || jsonb_build_object('row', i, 'field', 'qty', 'code', 'INVALID_QTY'); skipped := skipped + 1; continue; end if;
    pr := case when jsonb_typeof(r->'price') = 'number' then (r->>'price')::numeric end;
    if pr is null or pr <> round(pr) or pr < 0 or pr > 1e10 then errs := errs || jsonb_build_object('row', i, 'field', 'price', 'code', 'INVALID_NUMBER'); skipped := skipped + 1; continue; end if;
    co := case when jsonb_typeof(r->'cost') = 'number' then (r->>'cost')::numeric end;
    if jsonb_typeof(r->'cost') not in ('number', 'null') and r ? 'cost' and coalesce(r->>'cost', '') <> '' or (co is not null and (co <> round(co) or co < 0 or co > 1e10)) then
      errs := errs || jsonb_build_object('row', i, 'field', 'cost', 'code', 'INVALID_NUMBER'); skipped := skipped + 1; continue; end if;
    select id, doc_at into aid, da from sales_archive where kind = k and lower(doc_no) = lower(no) and deleted_at is null limit 1;
    if aid is null then errs := errs || jsonb_build_object('row', i, 'field', 'doc_no', 'code', 'ARCHIVE_DOC_MISSING'); skipped := skipped + 1; continue; end if;
    ok := ok || jsonb_build_object('aid', aid, 'da', da, 'k', k, 'bc', nullif(left(trim(coalesce(r->>'barcode', '')), 60), ''), 'nm', left(nm, 200),
                                   'cat', nullif(left(trim(coalesce(r->>'category', '')), 80), ''), 'q', q, 'pr', pr, 'co', co);
    if not (aid = any (docs)) then docs := docs || aid; end if;
    created := created + 1;
  end loop;
  if not dry then
    update sales_archive_lines set deleted_at = now(), deleted_batch = b, updated_at = now() where archive_id = any (docs) and deleted_at is null;
    for x in select y from jsonb_array_elements(ok) y loop
      p := null; cid := null;
      if x->>'bc' is not null then select * into p from products where barcode = x->>'bc' and deleted_at is null order by created_at limit 1; end if;
      cid := p.category_id;
      if cid is null and x->>'cat' is not null then
        select id into cid from categories where deleted_at is null and (lower(trim(name_ar)) = lower(x->>'cat') or lower(trim(name_en)) = lower(x->>'cat')) order by created_at limit 1;
      end if;
      insert into sales_archive_lines(archive_id, kind, doc_at, barcode, name, category, product_id, category_id, qty, price, line_total, cost, batch_id)
      values ((x->>'aid')::uuid, x->>'k', x->>'da', x->>'bc', x->>'nm', x->>'cat', p.id, cid, (x->>'q')::int, (x->>'pr')::bigint,
              (x->>'q')::int * (x->>'pr')::bigint, coalesce((x->>'co')::bigint, p.cost), b);
    end loop;
    foreach d in array docs loop perform bp_archive_recount(d); end loop;
    perform bp_log('import.apply', 'import', 'sales', null, fname,
                   jsonb_build_object('entity', 'archive_lines', 'file_name', fname, 'rows', jsonb_array_length(rws), 'created', created,
                                      'docs', cardinality(docs), 'skipped', skipped, 'errors', jsonb_array_length(errs), 'batch_id', b));
  end if;
  return jsonb_build_object('created', created, 'docs', cardinality(docs), 'unchanged', 0, 'skipped', skipped, 'errors', errs, 'batch_id', b, 'dry_run', dry);
end $$;

-- {kind?, from?, to?} -> the live items of the live archive documents (cost hidden without see_cost)
create or replace function bp_archive_lines_list(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k text := coalesce(a->>'kind', ''); f text := coalesce(a->>'from', ''); t text := coalesce(a->>'to', ''); sc boolean := bp_see_cost();
begin
  perform bp_need('sales', 'view');
  return coalesce((select jsonb_agg(jsonb_build_object('doc_no', s.doc_no, 'kind', l.kind, 'doc_at', l.doc_at, 'barcode', l.barcode, 'name', l.name,
                                                       'category', l.category, 'qty', l.qty, 'price', l.price, 'cost', case when sc then l.cost end)
                                    order by l.doc_at desc, s.doc_no, l.created_at, l.id)
    from sales_archive_lines l join sales_archive s on s.id = l.archive_id
   where l.deleted_at is null and s.deleted_at is null and (k not in ('sale', 'return') or l.kind = k)
     and (f = '' or l.doc_at >= f) and (t = '' or l.doc_at < t || ' 99')), '[]');
end $$;

create or replace function bp_data_io_check(t jsonb) returns void language plpgsql immutable set search_path = public as $$
begin
  if t is null or jsonb_typeof(t) = 'null' then return; end if;
  if jsonb_typeof(t) <> 'object'
     or (t ? 'format' and coalesce(t->>'format', '') not in ('xlsx','csv','pdf','bpbak'))
     or (t ? 'on_exist' and coalesce(t->>'on_exist', '') not in ('ask','skip','update'))
     or (t ? 'stock' and coalesce(t->>'stock', '') not in ('replace','add'))
     or (t ? 'who_import' and coalesce(t->>'who_import', '') not in ('owner','perm'))
     or (t ? 'who_export' and coalesce(t->>'who_export', '') not in ('owner','perm'))
     or exists (select 1 from unnest(array['phone_norm','vat_incl','backup','weekly','log','archive_in_reports']) x where t ? x and jsonb_typeof(t->x) <> 'boolean') then
    perform bp_raise('TEMPLATE_INVALID');
  end if;
end $$;

create or replace function bp_range_totals(f text, t text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare rs record; re record; ad record; ac record; ar record; v_sales bigint; v_vat bigint; v_cogs bigint; net_sales bigint; gross bigint;
begin
  select coalesce(sum(total),0) sales, coalesce(sum(vat),0) vat, coalesce(sum(cost_total),0) cogs, coalesce(sum(discount),0) discount, count(*) cnt
    into rs from sales where status = 'paid' and deleted_at is null and sold_at >= f and sold_at < bp_add_days(t, 1);
  select coalesce(sum(d.total) filter (where d.doc_type = 'CN'), 0) cn_total, coalesce(sum(d.total) filter (where d.doc_type = 'DN'), 0) dn_total,
         coalesce(sum(d.vat) filter (where d.doc_type = 'CN'), 0) cn_vat, coalesce(sum(d.vat) filter (where d.doc_type = 'DN'), 0) dn_vat,
         coalesce(sum(d.total) filter (where d.doc_type = 'CN' and d.purpose = 'return'), 0) returns,
         count(*) filter (where d.doc_type = 'CN' and d.purpose = 'return') returns_count
    into ad from adjustments d join sales s on s.id = d.sale_id
   where d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid' and d.issued_at >= f and d.issued_at < bp_add_days(t, 1);
  select coalesce(sum(i.cost * i.qty) filter (where d.doc_type = 'CN' and i.restock in ('stock','none')), 0) cn_cost,
         coalesce(sum(i.cost * i.qty) filter (where d.doc_type = 'DN'), 0) dn_cost,
         coalesce(sum(i.cost * i.qty) filter (where d.doc_type = 'CN' and i.restock = 'damaged'), 0) damaged
    into ac from adjustment_items i join adjustments d on d.id = i.adjustment_id join sales s on s.id = d.sale_id
   where i.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
     and d.issued_at >= f and d.issued_at < bp_add_days(t, 1);
  select coalesce(sum(case when c.kind <> 'stock' then e.amount end),0) opex,
         coalesce(sum(case when c.kind = 'stock' then e.amount end),0) stock,
         coalesce(sum(case when c.kind = 'fixed' then e.amount end),0) fixed,
         coalesce(sum(case when c.kind = 'variable' then e.amount end),0) variable,
         coalesce(sum(e.amount),0) total
    into re from expenses e join expense_categories c on c.id = e.category_id
    where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1);
  -- 1.9.8: the old program's archive (sales_rules.data_io.archive_in_reports)
  select coalesce(sum(total) filter (where kind = 'sale'), 0) st, coalesce(sum(vat) filter (where kind = 'sale'), 0) sv,
         coalesce(sum(cost_total) filter (where kind = 'sale'), 0) sc, count(*) filter (where kind = 'sale') sn,
         coalesce(sum(abs(total)) filter (where kind = 'return'), 0) rt, coalesce(sum(abs(vat)) filter (where kind = 'return'), 0) rv,
         coalesce(sum(cost_total) filter (where kind = 'return'), 0) rc, count(*) filter (where kind = 'return') rn
    into ar from sales_archive where bp_arch_on() and deleted_at is null and doc_at >= f and doc_at < bp_add_days(t, 1);
  v_sales := rs.sales - ad.cn_total + ad.dn_total + ar.st - ar.rt; v_vat := rs.vat - ad.cn_vat + ad.dn_vat + ar.sv - ar.rv;
  v_cogs := rs.cogs - ac.cn_cost + ac.dn_cost + ar.sc - ar.rc;
  net_sales := v_sales - v_vat; gross := net_sales - v_cogs;
  return jsonb_build_object('sales', v_sales, 'vat', v_vat, 'netSales', net_sales, 'cogs', v_cogs, 'discount', rs.discount, 'count', rs.cnt + ar.sn,
    'gross', gross, 'opex', re.opex, 'fixed', re.fixed, 'variable', re.variable, 'stockPurchases', re.stock, 'expensesTotal', re.total,
    'net', gross - re.opex, 'returns', ad.returns + ar.rt, 'returnsCount', ad.returns_count + ar.rn, 'damagedCost', ac.damaged);
end $$;

create or replace function bp_by_payment(f text, t text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('payment_method', m, 'total', tot, 'count', cnt) order by m), '[]') from (
    select m, sum(amt)::bigint tot, sum(c)::int cnt from (
      select payment_method m, total - credit_applied - coalesce(card_part, 0) amt, 1 c from sales
       where status = 'paid' and deleted_at is null and sold_at >= f and sold_at < bp_add_days(t, 1)
      union all
      -- 1.4: the card part of a split cash sale is card money
      select 'card', card_part, 0 from sales
       where status = 'paid' and deleted_at is null and coalesce(card_part, 0) > 0 and sold_at >= f and sold_at < bp_add_days(t, 1)
      union all
      select d.method, case when d.doc_type = 'CN' then -d.paid else d.paid end, 0 from adjustments d join sales s on s.id = d.sale_id
       where d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid' and d.issued_at >= f and d.issued_at < bp_add_days(t, 1)
      union all
      -- 1.9.8: the archive (its payment text read as cash / card / transfer; anything else counts as cash)
      select coalesce(bp_pay_of(payment), 'cash'), case when kind = 'sale' then abs(total) else -abs(total) end, case when kind = 'sale' then 1 else 0 end
        from sales_archive where bp_arch_on() and deleted_at is null and doc_at >= f and doc_at < bp_add_days(t, 1)
    ) u where m in ('cash','card','transfer') group by m) z
$$;

create or replace function bp_top_products(f text, t text, show boolean) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x order by (x->>'revenue')::bigint desc), '[]') from (
    select jsonb_build_object('name', min(name), 'qty', sum(qty), 'revenue', sum(rev), 'profit', case when show then sum(prof) end) x from (
      select coalesce(i.product_id::text, i.name) k, i.name, i.qty, i.line_total rev, i.line_total - i.cost * i.qty prof
        from sale_items i join sales s on s.id = i.sale_id
       where s.status = 'paid' and s.sold_at >= f and s.sold_at < bp_add_days(t, 1)
      union all
      select coalesce(ai.product_id::text, ai.name), ai.name,
             case when d.doc_type = 'CN' then -ai.qty else ai.qty end,
             case when d.doc_type = 'CN' then -ai.line_total else ai.line_total end,
             case when d.doc_type = 'CN' then -(ai.line_total - case when ai.restock in ('stock','none') then ai.cost * ai.qty else 0 end)
                  else ai.line_total - ai.cost * ai.qty end
        from adjustment_items ai join adjustments d on d.id = ai.adjustment_id join sales s on s.id = d.sale_id
       where ai.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
         and d.issued_at >= f and d.issued_at < bp_add_days(t, 1)
      union all
      select coalesce(x.product_id::text, x.name), x.name, x.q, x.v, x.v - x.c from bp_arch_lines() x
       where x.doc_at >= f and x.doc_at < bp_add_days(t, 1)
    ) u group by k order by sum(rev) desc limit 10) z
$$;

create or replace function bp_reports_get(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost();
  f text := a->>'from'; t text := a->>'to'; days int; series jsonb := '[]'; d text; rr jsonb; st text; nx text; aa text; bb text;
begin
  if f is null or t is null then perform bp_raise('RANGE_REQUIRED'); end if;
  days := (t::date - f::date) + 1;
  if days <= 62 then
    d := f;
    while d <= t loop
      rr := bp_range_totals(d, d);
      series := series || jsonb_build_object('label', d, 'sales', rr->'sales', 'expenses', rr->'expensesTotal', 'net', case when sc then rr->'net' end);
      d := bp_add_days(d, 1);
    end loop;
  else
    st := left(f, 8) || '01';
    while st <= t loop
      nx := to_char(st::date + interval '1 month', 'YYYY-MM-DD');
      aa := greatest(st, f); bb := least(bp_add_days(nx, -1), t);
      rr := bp_range_totals(aa, bb);
      series := series || jsonb_build_object('label', left(st, 7), 'sales', rr->'sales', 'expenses', rr->'expensesTotal', 'net', case when sc then rr->'net' end);
      st := nx;
    end loop;
  end if;
  return jsonb_build_object('from', f, 'to', t, 'totals', bp_hide_cost(bp_range_totals(f, t), sc), 'series', series,
    'topProducts', bp_top_products(f, t, sc),
    'expensesByCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', c.name_ar, 'name_en', c.name_en, 'kind', c.kind, 'color', c.color, 'total', sum(e.amount), 'count', count(*)) x
        from expenses e join expense_categories c on c.id = e.category_id
        where e.deleted_at is null and e.spent_at >= f and e.spent_at < bp_add_days(t, 1) group by c.id) z), '[]'),
    'byPayment', bp_by_payment(f, t),
    'byTerminal', bp_by_terminal(f, t),
    'salesByCategory', coalesce((select jsonb_agg(x order by (x->>'total')::bigint desc) from (
        select jsonb_build_object('name_ar', coalesce(c.name_ar,'أخرى'), 'name_en', coalesce(c.name_en,'Other'), 'color', coalesce(c.color,'#6B7088'),
                                  'total', sum(u.total)) x
        from (select p.category_id cid, i.line_total total from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id
               where s.status = 'paid' and s.sold_at >= f and s.sold_at < bp_add_days(t, 1)
              union all -- 1.9.8: the archive's sold items
              select x.category_id, x.v from bp_arch_lines() x where x.kind = 'sale' and x.doc_at >= f and x.doc_at < bp_add_days(t, 1)) u
        left join categories c on c.id = u.cid group by c.id, c.name_ar, c.name_en, c.color) z), '[]'));
end $$;

create or replace function bp_insights_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost();
  t text; n int; f text; pt text; pf text; t1 text; tot jsonb; ptot jsonb;
  v_products jsonb; v_pairs jsonb; v_hours jsonb; v_daily jsonb; v_cat jsonb; v_cats jsonb; v_first text;
begin
  a := coalesce(a, '{}');
  t := coalesce(nullif(a->>'to', ''), bp_today());
  if t !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  n := case when coalesce(a->>'days', '') ~ '^\\d{1,4}$' then (a->>'days')::int else 30 end;
  n := least(greatest(n, 1), 366);
  f := bp_add_days(t, 1 - n); pt := bp_add_days(f, -1); pf := bp_add_days(pt, 1 - n); t1 := bp_add_days(t, 1);
  tot := bp_range_totals(f, t); ptot := bp_range_totals(pf, pt);

  with ln as (
    select i.product_id pid, left(s.sold_at, 10) d, i.qty q, i.line_total v, s.id sid
      from sale_items i join sales s on s.id = i.sale_id
     where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.product_id is not null
       and s.sold_at >= pf and s.sold_at < t1
    union all
    select i.product_id, left(d.issued_at, 10), case when d.doc_type = 'DN' then i.qty else -i.qty end,
           case when d.doc_type = 'DN' then i.line_total else -i.line_total end, null
      from adjustment_items i join adjustments d on d.id = i.adjustment_id join sales s on s.id = d.sale_id
     where i.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
       and i.product_id is not null and d.issued_at >= pf and d.issued_at < t1
    union all -- 1.9.8: the archive's items linked to a product
    select x.product_id, left(x.doc_at, 10), x.q, x.v, case when x.kind = 'sale' then x.sid end from bp_arch_lines() x
     where x.product_id is not null and x.doc_at >= pf and x.doc_at < t1),
  b as (select ln.*, case when d >= f then least(5, ((d::date - f::date) * 6) / n) end bk from ln),
  agg as (select pid,
      coalesce(sum(q) filter (where d >= f), 0) units, coalesce(sum(v) filter (where d >= f), 0) revenue,
      coalesce(sum(q) filter (where d < f), 0) prev_units, count(distinct sid) filter (where d >= f) invoices,
      coalesce(sum(q) filter (where bk = 0), 0) b0, coalesce(sum(q) filter (where bk = 1), 0) b1, coalesce(sum(q) filter (where bk = 2), 0) b2,
      coalesce(sum(q) filter (where bk = 3), 0) b3, coalesce(sum(q) filter (where bk = 4), 0) b4, coalesce(sum(q) filter (where bk = 5), 0) b5
    from b group by pid),
  ls as (select pid, max(d) last_sold from (
            select i.product_id pid, left(s.sold_at, 10) d from sale_items i join sales s on s.id = i.sale_id
             where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.product_id is not null and s.sold_at < t1
            union all
            select x.product_id, left(x.doc_at, 10) from bp_arch_lines() x where x.kind = 'sale' and x.product_id is not null and x.doc_at < t1) q
          group by pid)
  select coalesce(jsonb_agg(x.j order by x.rev desc, x.nm collate "C", x.idt collate "C"), '[]') into v_products from (
    select coalesce(g.revenue, 0) rev, p.name nm, p.id::text idt,
      jsonb_build_object('id', p.id, 'name', p.name, 'category_id', p.category_id, 'price', p.price, 'cost', case when sc then p.cost end,
        'stock', p.stock, 'track_stock', p.track_stock, 'low_stock', p.low_stock,
        'units', coalesce(g.units, 0), 'revenue', coalesce(g.revenue, 0), 'prev_units', coalesce(g.prev_units, 0),
        'invoices', coalesce(g.invoices, 0), 'last_sold', l.last_sold,
        'spark', jsonb_build_array(coalesce(g.b0, 0), coalesce(g.b1, 0), coalesce(g.b2, 0), coalesce(g.b3, 0), coalesce(g.b4, 0), coalesce(g.b5, 0))) j
    from products p left join agg g on g.pid = p.id left join ls l on l.pid = p.id
    where p.deleted_at is null and p.active = 1) x;

  with it as (select distinct s.id sid, i.product_id::text pid from sale_items i join sales s on s.id = i.sale_id
               where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.product_id is not null
                 and s.sold_at >= f and s.sold_at < t1
              union
              select x.sid, x.product_id::text from bp_arch_lines() x where x.kind = 'sale' and x.product_id is not null and x.doc_at >= f and x.doc_at < t1)
  select coalesce(jsonb_agg(jsonb_build_object('a', z.a, 'b', z.b, 'together', z.c) order by z.c desc, z.a collate "C", z.b collate "C"), '[]')
    into v_pairs from (
      select x.pid a, y.pid b, count(*) c from it x join it y on x.sid = y.sid and x.pid collate "C" < y.pid collate "C"
       group by x.pid, y.pid order by count(*) desc, x.pid collate "C", y.pid collate "C" limit 6) z;

  select coalesce(jsonb_agg(jsonb_build_object('dow', z.dw, 'hour', z.hr, 'total', z.tot, 'count', z.cnt) order by z.dw, z.hr), '[]')
    into v_hours from (
      select extract(dow from left(sold_at, 10)::date)::int dw, substr(sold_at, 12, 2)::int hr, sum(total) tot, count(*) cnt
        from (select sold_at, total from sales where status = 'paid' and deleted_at is null union all select doc_at, total from sales_archive where bp_arch_on() and kind = 'sale' and deleted_at is null) sa where sold_at >= bp_add_days(t, -83) and sold_at < t1
       group by 1, 2) z;

  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'total', z.tot, 'count', z.cnt) order by z.d), '[]')
    into v_daily from (
      select left(sold_at, 10) d, sum(total) tot, count(*) cnt from (select sold_at, total from sales where status = 'paid' and deleted_at is null union all select doc_at, total from sales_archive where bp_arch_on() and kind = 'sale' and deleted_at is null) sa
       where sold_at >= bp_add_days(t, -729) and sold_at < t1 group by 1) z;

  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'cat', z.cat, 'total', z.tot) order by z.d, coalesce(z.cat, '') collate "C"), '[]')
    into v_cat from (
      select q.dd d, q.cc cat, sum(q.vv) tot from (
        select left(s.sold_at, 10) dd, p.category_id::text cc, i.line_total vv
          from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id
         where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and s.sold_at >= bp_add_days(t, -729) and s.sold_at < t1
        union all
        select left(x.doc_at, 10), x.category_id::text, x.v from bp_arch_lines() x
         where x.kind = 'sale' and x.doc_at >= bp_add_days(t, -729) and x.doc_at < t1) q
       group by 1, 2) z;

  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name_ar', c.name_ar, 'name_en', c.name_en, 'color', c.color) order by c.id::text collate "C"), '[]')
    into v_cats from categories c where c.deleted_at is null;

  select min(left(sold_at, 10)) into v_first from (select sold_at, total from sales where status = 'paid' and deleted_at is null union all select doc_at, total from sales_archive where bp_arch_on() and kind = 'sale' and deleted_at is null) sa where sold_at < t1;

  return jsonb_build_object('from', f, 'to', t, 'days', n, 'prev_from', pf, 'prev_to', pt, 'see_cost', sc, 'first_sale', v_first,
    'totals', jsonb_build_object('revenue', tot->'sales', 'invoices', tot->'count'),
    'prev_totals', jsonb_build_object('revenue', ptot->'sales', 'invoices', ptot->'count'),
    'products', v_products, 'pairs', v_pairs, 'hours', v_hours, 'daily', v_daily, 'cat_daily', v_cat, 'categories', v_cats);
end $$;

create or replace function bp_archive_undo(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare b uuid := bp_uuid_or_null(a->>'batch_id'); r text := bp_require(array['owner','staff']); n int;
begin
  perform bp_need('sales', 'view');
  if b is null then perform bp_raise('INVALID_INPUT'); end if;
  if r <> 'owner' and exists (select 1 from sales_archive where batch_id = b and deleted_at is null and created_by is distinct from auth.uid()) then
    perform bp_raise('FORBIDDEN'); end if;
  update sales_archive set deleted_at = now(), updated_at = greatest(now(), updated_at + interval '1 millisecond') where batch_id = b and deleted_at is null;
  get diagnostics n = row_count;
  -- 1.9.8: a batch of archive items only: the import rule; items of this batch go, the items they replaced come back
  if n = 0 and r <> 'owner' then perform bp_io_gate('import'); end if;
  update sales_archive_lines set deleted_at = now(), updated_at = now() where batch_id = b and deleted_at is null;
  update sales_archive_lines set deleted_at = null, deleted_batch = null, updated_at = now() where deleted_batch = b;
  perform bp_archive_recount(id) from (select distinct archive_id id from sales_archive_lines where batch_id = b) q;
  perform bp_log('import.undo', 'import', 'archive', null, null, jsonb_build_object('batch_id', b, 'removed', n));
  return jsonb_build_object('removed', n);
end $$;

revoke all on function bp_arch_on() from public, anon, authenticated;
revoke all on function bp_arch_lines() from public, anon, authenticated;
revoke all on function bp_archive_recount(uuid) from public, anon, authenticated;
revoke all on function bp_archive_lines(jsonb) from public, anon;
revoke all on function bp_archive_lines_list(jsonb) from public, anon;
grant execute on function bp_archive_lines(jsonb) to authenticated;
grant execute on function bp_archive_lines_list(jsonb) to authenticated;
`;export{e as default};
