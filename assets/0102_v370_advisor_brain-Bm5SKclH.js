const e=`-- 3.7 (advisor-brain previews 0-4, approved 2026-12-14): the smart advisor reads brands and who sold what.
-- Mirror of electron/insights.js; the advisor itself runs on the device (src/lib/advisor.js, src/lib/advisorBrain.js).
--   * bp_insights_get: each product carries its \`brand\` and its main product's \`parent_brand\` (a sub product without a
--     brand takes the main's), each category its \`parent_id\` (a brand under a section gives its products a brand);
--   * bp_insights_staff: each seller row carries the manual \`discount\` and the \`items\` (pieces) sold.
-- The settings live in sales_rules.advisor.brands / .perf (bp_setting_check ignores unknown advisor keys). No sync change.

create or replace function bp_insights_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); sc boolean := bp_see_cost();
  t text; n int; f text; pt text; pf text; t1 text; tot jsonb; ptot jsonb;
  v_products jsonb; v_pairs jsonb; v_hours jsonb; v_daily jsonb; v_cat jsonb; v_cats jsonb; v_first text;
  br uuid; br_def boolean := false; arch boolean;
begin
  a := coalesce(a, '{}');
  t := coalesce(nullif(a->>'to', ''), bp_today());
  if t !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  n := case when coalesce(a->>'days', '') ~ '^\\d{1,4}$' then (a->>'days')::int else 30 end;
  n := least(greatest(n, 1), 366);
  f := bp_add_days(t, 1 - n); pt := bp_add_days(f, -1); pf := bp_add_days(pt, 1 - n); t1 := bp_add_days(t, 1);
  tot := bp_range_totals(f, t); ptot := bp_range_totals(pf, pt);
  -- 3.4: \`branch\` narrows the products part to one branch (only with 2+ active branches; an unknown id = the whole shop)
  if coalesce(a->>'branch', '') <> '' then
    br := bp_uuid_or_null(a->>'branch');
    if br is null then perform bp_raise('INVALID_INPUT'); end if;
    if not bp_br_on() or not exists (select 1 from branches x where x.id = br and x.deleted_at is null) then br := null; end if;
  end if;
  br_def := br is not null and br = bp_br_default();
  arch := br is null or br_def;

  with ln as (
    select i.product_id pid, left(s.sold_at, 10) d, i.qty q, i.line_total v, s.id sid
      from sale_items i join sales s on s.id = i.sale_id
     where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.product_id is not null
       and s.sold_at >= pf and s.sold_at < t1 and (br is null or bp_br_eff(s.branch_id) = br)
    union all
    select i.product_id, left(d.issued_at, 10), case when d.doc_type = 'DN' then i.qty else -i.qty end,
           case when d.doc_type = 'DN' then i.line_total else -i.line_total end, null
      from adjustment_items i join adjustments d on d.id = i.adjustment_id join sales s on s.id = d.sale_id
     where i.deleted_at is null and d.deleted_at is null and d.purpose in ('return','edit') and s.status = 'paid'
       and i.product_id is not null and d.issued_at >= pf and d.issued_at < t1 and (br is null or bp_br_eff(s.branch_id) = br)
    union all -- 1.9.8: the archive's items linked to a product
    select x.product_id, left(x.doc_at, 10), x.q, x.v, case when x.kind = 'sale' then x.sid end from bp_arch_lines() x
     where arch and x.product_id is not null and x.doc_at >= pf and x.doc_at < t1),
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
               and (br is null or bp_br_eff(s.branch_id) = br)
            union all
            select x.product_id, left(x.doc_at, 10) from bp_arch_lines() x where arch and x.kind = 'sale' and x.product_id is not null and x.doc_at < t1) q
          group by pid),
  -- 3.4: the first day in stock (in the branch) and the branch's stock
  ar as (select m.product_id pid, min(to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD')) d from stock_moves m
          where m.deleted_at is null and m.change > 0 and to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD') < t1
            and (br is null or bp_br_eff(m.branch_id) = br) group by m.product_id),
  bq as (select m.product_id pid, coalesce(sum(m.change), 0) q from stock_moves m
          where br is not null and m.deleted_at is null and bp_br_eff(m.branch_id) = br group by m.product_id)
  select coalesce(jsonb_agg(x.j order by x.rev desc, x.nm collate "C", x.idt collate "C"), '[]') into v_products from (
    select coalesce(g.revenue, 0) rev, p.name nm, p.id::text idt,
      jsonb_build_object('id', p.id, 'name', p.name, 'category_id', p.category_id, 'price', p.price, 'cost', case when sc then p.cost end,
        'stock', case when br is null then p.stock else coalesce(q.q, 0) end, 'track_stock', p.track_stock, 'low_stock', p.low_stock,
        'arrived', coalesce(r.d, to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD')),
        'units', coalesce(g.units, 0), 'revenue', coalesce(g.revenue, 0), 'prev_units', coalesce(g.prev_units, 0),
        'invoices', coalesce(g.invoices, 0), 'last_sold', l.last_sold, 'brand', p.brand, 'parent_brand', m.brand,
        'spark', jsonb_build_array(coalesce(g.b0, 0), coalesce(g.b1, 0), coalesce(g.b2, 0), coalesce(g.b3, 0), coalesce(g.b4, 0), coalesce(g.b5, 0))) j
    from products p left join products m on m.id = p.parent_id left join agg g on g.pid = p.id left join ls l on l.pid = p.id left join ar r on r.pid = p.id left join bq q on q.pid = p.id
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

  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name_ar', c.name_ar, 'name_en', c.name_en, 'color', c.color, 'parent_id', c.parent_id) order by c.id::text collate "C"), '[]')
    into v_cats from categories c where c.deleted_at is null;

  select min(left(sold_at, 10)) into v_first from (select sold_at, total from sales where status = 'paid' and deleted_at is null union all select doc_at, total from sales_archive where bp_arch_on() and kind = 'sale' and deleted_at is null) sa where sold_at < t1;

  return jsonb_build_object('from', f, 'to', t, 'days', n, 'prev_from', pf, 'prev_to', pt, 'see_cost', sc, 'first_sale', v_first, 'branch', br,
    'totals', jsonb_build_object('revenue', tot->'sales', 'invoices', tot->'count'),
    'prev_totals', jsonb_build_object('revenue', ptot->'sales', 'invoices', ptot->'count'),
    'products', v_products, 'pairs', v_pairs, 'hours', v_hours, 'daily', v_daily, 'cat_daily', v_cat, 'categories', v_cats);
end $$;

revoke all on function bp_insights_get(jsonb) from public, anon;
grant execute on function bp_insights_get(jsonb) to authenticated;

create or replace function bp_insights_staff(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); t text; n int; f text; t1 text; v_people jsonb; v_p jsonb; v_s jsonb;
begin
  a := coalesce(a, '{}');
  t := coalesce(nullif(a->>'to', ''), bp_today());
  if t !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  n := case when coalesce(a->>'days', '') ~ '^\\d{1,4}$' then (a->>'days')::int else 30 end;
  n := least(greatest(n, 1), 366);
  f := bp_add_days(t, 1 - n); t1 := bp_add_days(t, 1);
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.display_name, 'role', s.role, 'preset', case when s.role = 'owner' then 'owner' else s.preset end)
                            order by case when s.role = 'owner' then 0 else 1 end, s.display_name collate "C", s.id::text collate "C"), '[]')
    into v_people from staff_access s where s.deleted_at is null and s.active = 1 and s.role in ('owner','staff');
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'user_id', x.user_id, 'kind', x.kind, 'local_at', x.local_at, 'work_date', x.work_date,
                            'shift_id', x.shift_id, 'method', x.method, 'needs_review', coalesce(x.needs_review, false))
                            order by x.local_at collate "C", x.id::text collate "C"), '[]')
    into v_p from attendance x where x.deleted_at is null and x.work_date >= f and x.work_date <= t;
  select coalesce(jsonb_agg(jsonb_build_object('user_id', z.u, 'd', z.d, 'hour', z.h, 'total', z.tot, 'count', z.cnt, 'discount', z.disc, 'items', z.itm)
                            order by z.u::text collate "C", z.d collate "C", z.h), '[]')
    into v_s from (select s.created_by u, left(s.sold_at, 10) d, substr(s.sold_at, 12, 2)::int h, sum(s.total) tot, count(*) cnt,
                          coalesce(sum(s.discount), 0) disc,
                          coalesce(sum((select sum(i.qty) from sale_items i where i.sale_id = s.id and i.deleted_at is null)), 0) itm
                     from sales s where s.status = 'paid' and s.deleted_at is null and s.created_by is not null and s.sold_at >= f and s.sold_at < t1
                    group by 1, 2, 3) z;
  return jsonb_build_object('from', f, 'to', t, 'days', n, 'people', v_people, 'punches', v_p, 'sales', v_s);
end $$;

revoke all on function bp_insights_staff(jsonb) from public, anon;
grant execute on function bp_insights_staff(jsonb) to authenticated;
`;export{e as default};
