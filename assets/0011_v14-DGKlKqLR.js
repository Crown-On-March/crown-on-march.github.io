const e=`-- 0011: Board Phone POS 1.4 — profile photos, synced appearance preference, the Insights page.
--
-- Run after 0010_v13.sql. Re-runnable: only \`create ... if not exists\`, \`create or replace\`,
-- \`alter table ... add column if not exists\`, \`insert ... on conflict\` and grants. It never removes a table,
-- a column, a row or a function, so 1.3 apps keep working against it. (0010's grant loop revokes every
-- bp_* function it does not list: if 0010 is ever run again, run this file after it.)
--
--   * user_photos: one small JPEG per person (data URL, about 256x256 px, <= 60 000 characters), shown in the
--     top bar, on the PC's PIN sign-in tiles and in the activity log. Everyone signed in may read them; a
--     person changes their own photo, the owner anyone's (bp_photos_save). The shop PC syncs the table both
--     ways (last writer wins on updated_at), so a photo set on the PC reaches the phones and the other way.
--   * user_prefs.prefs.theme: 'light' | 'dark' | 'system', only when the person turned on "same appearance on
--     all my devices" (otherwise the appearance stays on each device).
--   * bp_insights_get: the facts the Insights page is computed from (high / low demand products, sales by
--     hour, weekday, day, category). Read only; reports.view (the owner always); cost only with see_cost.
--     electron/insights.js returns the same object from the PC's database (test/cloud-sql.test.js checks).
--   * cash screen: sales.cash_received / cash_change / card_part (the cash handed over, the change, and the
--     card part of a split "rest by card" sale). bp_sales_create takes a.cash = {received, card_part?};
--     bp_by_payment / bp_by_terminal count a split sale's card part as card money. An older cloud ignores
--     the new columns; when a 1.4 PC first sees sync_rules 11 it sends those sales again and bp_sync_push
--     fills the columns in (as 0010 did for the card fields).
--   * bp_me reports sync_rules 11: a 1.4 PC holds its user_photos rows in the outbox until it sees 11.

-- ============================================================================ user_photos
create table if not exists user_photos (
  id uuid primary key,                                   -- = profiles.user_id / staff_access.id
  photo text,                                            -- 'data:image/jpeg;base64,...' or null (no photo)
  updated_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
alter table user_photos add column if not exists updated_by uuid;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'user_photos_photo_ok') then
    alter table user_photos add constraint user_photos_photo_ok
      check (photo is null or (length(photo) <= 60000 and photo ~ '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$'));
  end if;
end $$;
create index if not exists user_photos_sync_xid on user_photos(sync_xid);
alter table user_photos enable row level security;
revoke all on user_photos from anon, authenticated;
create or replace trigger user_photos_xid before update on user_photos for each row execute function bp_touch_xid();

-- ============================================================================ photos (channels photos:list / photos:save)
create or replace function bp_photo_check(p text) returns text language plpgsql immutable as $$
begin
  if p is null or p = '' then return null; end if;
  if length(p) > 60000 then perform bp_raise('PHOTO_TOO_LARGE'); end if;
  if p !~ '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$' then perform bp_raise('PHOTO_INVALID'); end if;
  return p;
end $$;

-- {} -> {"<user id>": "data:image/jpeg;base64,..."} for every person with a photo
create or replace function bp_photos_list(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']);
begin
  return coalesce((select jsonb_object_agg(id::text, photo) from user_photos where deleted_at is null and photo is not null), '{}'::jsonb);
end $$;

-- {user_id?, photo: data URL | null} -> {user_id, photo, stored:'cloud'}; own photo, or anyone's for the owner
create or replace function bp_photos_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); uid uuid; p text; who staff_access%rowtype;
begin
  if a is null or jsonb_typeof(a) <> 'object' then perform bp_raise('INVALID_INPUT'); end if;
  uid := coalesce(bp_uuid_or_null(a->>'user_id'), auth.uid());
  if uid <> auth.uid() and r <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
  select * into who from staff_access where id = uid and role in ('owner','staff') and deleted_at is null;
  if not found then perform bp_raise('NOT_FOUND'); end if;
  p := bp_photo_check(a->>'photo');
  insert into user_photos(id, photo, updated_by) values (uid, p, auth.uid())
  on conflict (id) do update set photo = excluded.photo, updated_by = excluded.updated_by, updated_at = now(), deleted_at = null;
  perform bp_log('staff.photo', 'settings', 'user', uid::text, who.display_name, jsonb_build_object('removed', p is null));
  return jsonb_build_object('user_id', uid, 'photo', p, 'stored', 'cloud');
end $$;

-- ============================================================================ prefs: + theme (spec 1.4)
create or replace function bp_prefs_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); p jsonb;
begin
  p := coalesce((select prefs from user_prefs where id = auth.uid() and deleted_at is null), '{}');
  return jsonb_build_object('shortcuts', coalesce(p->'shortcuts', '{}'))
    || case when p ? 'lang' then jsonb_build_object('lang', p->'lang') else '{}' end
    || case when p->>'theme' in ('light','dark','system') then jsonb_build_object('theme', p->'theme') else '{}' end;
end $$;

create or replace function bp_prefs_save(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); cur jsonb; defs jsonb := bp_shortcut_defaults(); k text; v jsonb; nc text; ov jsonb := '{}';
  reserved constant text[] := array['Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+Y','Ctrl+A','Ctrl+P','Ctrl+R','F5','F11','Alt+F4','Ctrl+W','Tab','Enter'];
begin
  cur := coalesce((select prefs from user_prefs where id = auth.uid() and deleted_at is null), '{}');
  if a ? 'shortcuts' then
    if jsonb_typeof(a->'shortcuts') not in ('object', 'null') then perform bp_raise('INVALID_INPUT'); end if;
    for k, v in select * from jsonb_each(coalesce(nullif(a->'shortcuts', 'null'::jsonb), '{}')) loop
      if not defs ? k or jsonb_typeof(v) = 'null' or trim(coalesce(v #>> '{}', '')) = '' then continue; end if;
      nc := bp_combo_norm(v #>> '{}');
      if nc = any(reserved) then perform bp_raise('SHORTCUT_RESERVED'); end if;
      if nc <> defs->k->>'combo' then ov := ov || jsonb_build_object(k, nc); end if;
    end loop;
    if exists (with eff as (select d.key, coalesce(ov->>d.key, d.value->>'combo') combo, d.value->>'scope' scope from jsonb_each(defs) d)
               select 1 from eff x join eff y on x.combo = y.combo and x.key < y.key
                where x.scope = y.scope or x.scope <> y.scope) then
      perform bp_raise('SHORTCUT_CONFLICT');
    end if;
    cur := cur || jsonb_build_object('shortcuts', ov);
  end if;
  if a ? 'lang' then
    if a->>'lang' in ('ar', 'en') then cur := cur || jsonb_build_object('lang', a->>'lang');
    elsif jsonb_typeof(a->'lang') = 'null' then cur := cur - 'lang';
    else perform bp_raise('INVALID_INPUT'); end if;
  end if;
  if a ? 'theme' then
    if a->>'theme' in ('light', 'dark', 'system') then cur := cur || jsonb_build_object('theme', a->>'theme');
    elsif jsonb_typeof(a->'theme') = 'null' then cur := cur - 'theme';
    else perform bp_raise('INVALID_INPUT'); end if;
  end if;
  insert into user_prefs(id, prefs) values (auth.uid(), cur)
  on conflict (id) do update set prefs = excluded.prefs, updated_at = now(), deleted_at = null;
  perform bp_log('prefs.update', 'settings', 'prefs', auth.uid()::text, null,
                 jsonb_strip_nulls(jsonb_build_object('shortcuts', cur->'shortcuts', 'lang', cur->'lang', 'theme', cur->'theme')));
  return bp_prefs_get();
end $$;

-- ============================================================================ insights (channel insights:get)
-- {to?: 'YYYY-MM-DD' (default today), days?: 1..366 (default 30)} ->
-- {from, to, days, prev_from, prev_to, see_cost, first_sale, totals:{revenue, invoices}, prev_totals,
--  products:[{id, name, category_id, price, cost, stock, track_stock, low_stock, units, revenue, prev_units, invoices,
--             last_sold, spark:[6 buckets of units]}],          -- every active product, by revenue
--  pairs:[{a, b, together}],                                    -- products bought on the same invoice, top 6
--  hours:[{dow, hour, total, count}],                           -- last 84 days ending \`to\` (dow 0 = Sunday)
--  daily:[{d, total, count}], cat_daily:[{d, cat, total}],      -- last 730 days ending \`to\`
--  categories:[{id, name_ar, name_en, color}]}
-- units / revenue = sold lines + debit-note lines - credit-note lines (returns and edits), as in the reports.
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
       and i.product_id is not null and d.issued_at >= pf and d.issued_at < t1),
  b as (select ln.*, case when d >= f then least(5, ((d::date - f::date) * 6) / n) end bk from ln),
  agg as (select pid,
      coalesce(sum(q) filter (where d >= f), 0) units, coalesce(sum(v) filter (where d >= f), 0) revenue,
      coalesce(sum(q) filter (where d < f), 0) prev_units, count(distinct sid) filter (where d >= f) invoices,
      coalesce(sum(q) filter (where bk = 0), 0) b0, coalesce(sum(q) filter (where bk = 1), 0) b1, coalesce(sum(q) filter (where bk = 2), 0) b2,
      coalesce(sum(q) filter (where bk = 3), 0) b3, coalesce(sum(q) filter (where bk = 4), 0) b4, coalesce(sum(q) filter (where bk = 5), 0) b5
    from b group by pid),
  ls as (select i.product_id pid, max(left(s.sold_at, 10)) last_sold from sale_items i join sales s on s.id = i.sale_id
          where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and i.product_id is not null and s.sold_at < t1
          group by i.product_id)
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
                 and s.sold_at >= f and s.sold_at < t1)
  select coalesce(jsonb_agg(jsonb_build_object('a', z.a, 'b', z.b, 'together', z.c) order by z.c desc, z.a collate "C", z.b collate "C"), '[]')
    into v_pairs from (
      select x.pid a, y.pid b, count(*) c from it x join it y on x.sid = y.sid and x.pid collate "C" < y.pid collate "C"
       group by x.pid, y.pid order by count(*) desc, x.pid collate "C", y.pid collate "C" limit 6) z;

  select coalesce(jsonb_agg(jsonb_build_object('dow', z.dw, 'hour', z.hr, 'total', z.tot, 'count', z.cnt) order by z.dw, z.hr), '[]')
    into v_hours from (
      select extract(dow from left(sold_at, 10)::date)::int dw, substr(sold_at, 12, 2)::int hr, sum(total) tot, count(*) cnt
        from sales where status = 'paid' and deleted_at is null and sold_at >= bp_add_days(t, -83) and sold_at < t1
       group by 1, 2) z;

  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'total', z.tot, 'count', z.cnt) order by z.d), '[]')
    into v_daily from (
      select left(sold_at, 10) d, sum(total) tot, count(*) cnt from sales
       where status = 'paid' and deleted_at is null and sold_at >= bp_add_days(t, -729) and sold_at < t1 group by 1) z;

  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'cat', z.cat, 'total', z.tot) order by z.d, coalesce(z.cat, '') collate "C"), '[]')
    into v_cat from (
      select left(s.sold_at, 10) d, p.category_id::text cat, sum(i.line_total) tot
        from sale_items i join sales s on s.id = i.sale_id left join products p on p.id = i.product_id
       where s.status = 'paid' and s.deleted_at is null and i.deleted_at is null and s.sold_at >= bp_add_days(t, -729) and s.sold_at < t1
       group by 1, 2) z;

  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name_ar', c.name_ar, 'name_en', c.name_en, 'color', c.color) order by c.id::text collate "C"), '[]')
    into v_cats from categories c where c.deleted_at is null;

  select min(left(sold_at, 10)) into v_first from sales where status = 'paid' and deleted_at is null and sold_at < t1;

  return jsonb_build_object('from', f, 'to', t, 'days', n, 'prev_from', pf, 'prev_to', pt, 'see_cost', sc, 'first_sale', v_first,
    'totals', jsonb_build_object('revenue', tot->'sales', 'invoices', tot->'count'),
    'prev_totals', jsonb_build_object('revenue', ptot->'sales', 'invoices', ptot->'count'),
    'products', v_products, 'pairs', v_pairs, 'hours', v_hours, 'daily', v_daily, 'cat_daily', v_cat, 'categories', v_cats);
end $$;

-- ============================================================================ cash screen (spec 1.4)
-- sales: the cash the customer handed over, the change given back, and the part paid by card when the
-- rest of a cash sale went on a card (split). NULL cash_received: paid the exact amount (or an older app).
alter table sales add column if not exists cash_received bigint;
alter table sales add column if not exists cash_change bigint;
alter table sales add column if not exists card_part bigint not null default 0;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'sales_cash_ok') then
    alter table sales add constraint sales_cash_ok
      check (coalesce(cash_received, 0) >= 0 and coalesce(cash_change, 0) >= 0 and card_part >= 0);
  end if;
end $$;

-- bp_sales_create: as in 0010, plus a.cash = {received, card_part?} for a cash sale
create or replace function bp_sales_create(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r text := bp_need('pos', 'add');
  it jsonb; p products; qty int; price bigint; nm text; cost bigint;
  sub bigint := 0; ctot bigint := 0; disc bigint; tot bigint; vat bigint; rate numeric; no int; sid uuid := gen_random_uuid();
  lines jsonb := '[]'; n int := 0; ts timestamptz; pm text := coalesce(a->>'paymentMethod', '');
  can_price boolean := r = 'owner' or bp_lim_bool('edit_price'); pct bigint; appr uuid := bp_uuid_or_null(a->>'approvalId');
  card jsonb := null; cs jsonb; cr jsonb := a->'credit'; camt bigint := 0; bal bigint; cn adjustments;
  cash jsonb := a->'cash'; crec bigint; cchg bigint; cpart bigint := 0; due bigint;
begin
  if coalesce(jsonb_typeof(a->'items'), '') <> 'array' or jsonb_array_length(a->'items') = 0 then perform bp_raise('EMPTY_CART'); end if;
  if pm not in ('cash','card','transfer') then perform bp_raise('INVALID_PAYMENT'); end if;
  if nullif(a->>'approvalId', '') is not null and appr is null then perform bp_raise('APPROVAL_INVALID'); end if;
  rate := bp_vat_rate();
  for it in select value from jsonb_array_elements(a->'items') with ordinality order by ordinality loop
    qty := round((it->>'qty')::numeric);
    if qty is null or qty <= 0 then perform bp_raise('INVALID_QTY'); end if;
    p := null; cost := 0; nm := it->>'name';
    if nullif(it->>'productId', '') is not null then
      select * into p from products where id = (it->>'productId')::uuid and deleted_at is null;
      if p.id is null then perform bp_raise('NOT_FOUND'); end if;
      nm := p.name; cost := p.cost;
    elsif not can_price then
      -- a custom item has a free price (spec 4.3: needs limits.edit_price)
      perform bp_raise('CUSTOM_ITEM_OWNER_ONLY');
    end if;
    price := coalesce(round((it->>'price')::numeric), p.price);
    -- without edit_price a catalogue item always sells at its catalogue price (as in 1.2)
    if not can_price and p.id is not null then price := p.price; end if;
    if price is null or price < 0 then perform bp_raise('INVALID_PRICE'); end if;
    if coalesce(nm, '') = '' then perform bp_raise('NAME_REQUIRED'); end if;
    sub := sub + price * qty; ctot := ctot + cost * qty;
    lines := lines || jsonb_build_object('pid', p.id, 'track', p.track_stock, 'qty', qty, 'price', price, 'cost', cost, 'name', nm);
  end loop;
  disc := greatest(0, least(coalesce(round((a->>'discount')::numeric), 0), sub));
  if r <> 'owner' and disc > 0 then
    if not bp_can('pos', 'edit') then
      disc := 0; -- no discount right: ignored, as 1.2 did for staff
    else
      pct := bp_lim_int('max_discount_pct');
      if disc * 100 > sub * pct then
        if appr is null then
          return bp_need_approval('discount', disc, (sub * pct) / 100, jsonb_build_object('subtotal', sub, 'discount', disc));
        end if;
        perform bp_approval_use(appr, 'discount', disc, sid);
      end if;
    end if;
  end if;
  tot := sub - disc;
  if pm = 'card' then
    cs := bp_json_setting('card_settings');
    card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                     and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
  end if;
  if jsonb_typeof(cr) = 'object' and coalesce(bp_num_or(cr->>'amount', 'INVALID_INPUT'), 0) > 0 then
    camt := round(bp_num_or(cr->>'amount', 'INVALID_INPUT'));
    select * into cn from adjustments
     where id = bp_adj_find(cr->>'ref') and doc_type = 'CN' and method in ('store_credit','exchange') and deleted_at is null for update;
    if cn.id is null then perform bp_raise('CREDIT_NOT_FOUND'); end if;
    bal := cn.total - bp_credit_used(cn.id);
    if camt > least(bal, tot) then perform bp_raise('CREDIT_INSUFFICIENT'); end if;
  end if;
  -- 1.4 cash screen: the cash handed over and the change; with card_part the rest went on a card (split)
  if pm = 'cash' and jsonb_typeof(cash) = 'object' then
    due := tot - camt;
    crec := round(bp_num_or(cash->>'received', 'INVALID_INPUT'));
    cpart := coalesce(round(bp_num_or(cash->>'card_part', 'INVALID_INPUT')), 0);
    if crec is null or crec < 0 or crec > 100000000 or cpart < 0 then perform bp_raise('INVALID_INPUT'); end if;
    if cpart > 0 then
      if crec + cpart <> due then perform bp_raise('INVALID_INPUT'); end if;
      cs := bp_json_setting('card_settings');
      card := bp_card_clean(a->'card', coalesce((cs->>'require_approval')::boolean, true)
                                       and not (r = 'owner' and coalesce((a->'card'->>'skip_approval')::boolean, false)));
      cchg := 0;
    else
      if crec < due then perform bp_raise('CASH_SHORT'); end if;
      cchg := crec - due;
    end if;
  end if;
  vat := bp_jsround(tot * rate / (100 + rate));
  update invoice_counters set next_no = next_no + 1 where device_code = 'W' returning next_no - 1 into no;
  insert into sales(id, device_code, invoice_no, customer_name, subtotal, discount, total, vat, vat_rate, cost_total, payment_method, status, note, sold_at, created_by,
                    card_provider, card_type, card_last4, card_approval, card_rrn, card_terminal, card_entry, credit_applied, credit_ref,
                    cash_received, cash_change, card_part)
  values (sid, 'W', no, nullif(a->>'customerName', ''), sub, disc, tot, vat, rate, ctot, pm, 'paid', nullif(a->>'note', ''), bp_now_local(), auth.uid(),
          card->>'provider', card->>'type', card->>'last4', card->>'approval', card->>'rrn', card->>'terminal', card->>'entry', camt, cn.id,
          crec, cchg, cpart);
  for it in select value from jsonb_array_elements(lines) with ordinality order by ordinality loop
    ts := now() + make_interval(secs => n * 0.001); n := n + 1;
    insert into sale_items(id, sale_id, product_id, name, qty, price, cost, line_total, created_at, updated_at)
    values (gen_random_uuid(), sid, nullif(it->>'pid', '')::uuid, it->>'name', (it->>'qty')::int, (it->>'price')::bigint, (it->>'cost')::bigint,
            (it->>'price')::bigint * (it->>'qty')::int, ts, ts);
    if (it->>'track')::int = 1 then
      insert into stock_moves(id, product_id, change, reason, ref_id) values (gen_random_uuid(), (it->>'pid')::uuid, -(it->>'qty')::int, 'sale', sid);
    end if;
  end loop;
  perform bp_log('sale.create', 'sale', 'sale', sid::text, 'W-' || no,
                 jsonb_strip_nulls(jsonb_build_object('total', tot, 'payment', pm, 'items', jsonb_array_length(lines), 'discount', disc,
                                                      'card_last4', card->>'last4', 'credit', nullif(camt, 0),
                                                      'cash_received', crec, 'change', cchg, 'card_part', nullif(cpart, 0),
                                                      'credit_label', case when cn.id is not null then bp_adj_label(cn.doc_type, cn.device_code, cn.doc_no) end,
                                                      'approval_id', appr)));
  return bp_sale_json(sid, bp_see_cost());
end $$;

-- payments by method: the card part of a split sale counts as card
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
    ) u where m in ('cash','card','transfer') group by m) z
$$;

create or replace function bp_by_terminal(f text, t text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('terminal', k, 'count', cnt, 'total', tot) order by tot desc), '[]') from (
    -- what was charged on the terminal: the store-credit part of a sale is not card money (as on the PC)
    select coalesce(nullif(card_terminal, ''), 'manual') k, count(*)::int cnt,
           sum(case when payment_method = 'card' then total - coalesce(credit_applied, 0) else card_part end)::bigint tot from sales
     where status = 'paid' and deleted_at is null and (payment_method = 'card' or coalesce(card_part, 0) > 0)
       and sold_at >= f and sold_at < bp_add_days(t, 1)
     group by 1) z
$$;

-- ============================================================================ me: sync_rules 11
create or replace function bp_me(a jsonb default '{}') returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(p) || jsonb_build_object('sync_rules', 11,
           'perms', case when p.role = 'owner' then bp_perm_preset('owner') else coalesce(sa.perms, bp_perm_preset('none')) end,
           'preset', coalesce(sa.preset, case when p.role = 'owner' then 'owner' else 'custom' end),
           'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
           'photo', (select ph.photo from user_photos ph where ph.id = p.user_id and ph.deleted_at is null))
         || case when p.role in ('owner','device') then coalesce((
              select jsonb_build_object('owner_id', o.user_id, 'owner_name', o.display_name)
              from profiles o where o.role = 'owner' and o.active order by o.created_at, o.user_id limit 1), '{}'::jsonb)
            else '{}'::jsonb end
  from profiles p left join staff_access sa on sa.id = p.user_id where p.user_id = auth.uid() and p.active
$$;

-- ============================================================================ sync: + user_photos (appended last)
create or replace function bp_sync_tables() returns text[] language sql immutable set search_path = public as $$
  select array['settings','categories','products','expense_categories','expenses','sales','sale_items',
               'purchases','purchase_items','stock_moves','notes',
               'staff_access','user_prefs','adjustments','adjustment_items','sale_edits','attendance','approvals','activity_log',
               'user_photos'] $$;

create or replace function bp_sync_cols(t text) returns text[] language sql immutable set search_path = public as $$
  select case t
    when 'settings'           then array['key','value','updated_at']
    when 'categories'         then array['id','name_ar','name_en','color','sort','created_at','updated_at','deleted_at']
    when 'products'           then array['id','name','category_id','barcode','price','cost','track_stock','low_stock','active','created_at','updated_at','deleted_at']
    when 'expense_categories' then array['id','name_ar','name_en','kind','color','created_at','updated_at','deleted_at']
    when 'expenses'           then array['id','category_id','amount','description','payment_method','attachment','spent_at','created_by','created_at','updated_at','deleted_at']
    when 'sales'              then array['id','device_code','invoice_no','customer_name','subtotal','discount','total','vat','vat_rate','cost_total','payment_method','status','note','sold_at','created_by','created_at','updated_at','deleted_at',
                                         'card_provider','card_type','card_last4','card_approval','card_rrn','card_terminal','card_entry','credit_applied','credit_ref',
                                         'cash_received','cash_change','card_part']
    when 'sale_items'         then array['id','sale_id','product_id','name','qty','price','cost','line_total','created_at','updated_at','deleted_at']
    when 'purchases'          then array['id','device_code','purchase_no','supplier','supplier_invoice','purchased_at','payment_method','total','item_count','qty_total','status','expense_id','photos','note','created_by','created_at','updated_at','deleted_at']
    when 'purchase_items'     then array['id','purchase_id','product_id','name','barcode','qty','unit_cost','sale_price','line_total','is_new','created_at','updated_at','deleted_at']
    when 'stock_moves'        then array['id','product_id','change','reason','ref_id','created_at','updated_at','deleted_at']
    when 'notes'              then array['id','title','body','color','pinned','done','remind_at','sale_id','visibility','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'staff_access'       then array['id','display_name','username','email','role','active','preset','perms','pin_hash','pin_set_at','phone','created_at','updated_at','deleted_at']
    when 'user_prefs'         then array['id','prefs','created_at','updated_at','deleted_at']
    when 'adjustments'        then array['id','doc_type','device_code','doc_no','sale_id','sale_label','purpose','edit_id','reason_code','reason_text','customer_name',
                                         'total','vat','vat_rate','cost_total','method','paid','card_provider','card_type','card_last4','card_approval','card_rrn',
                                         'card_terminal','card_entry','approval_id','approved_by','approved_by_name','issued_at','created_by','created_by_name',
                                         'created_at','updated_at','deleted_at']
    when 'adjustment_items'   then array['id','adjustment_id','ref_item_id','product_id','name','qty','price','cost','line_total','restock','reason_code','created_at','updated_at','deleted_at']
    when 'sale_edits'         then array['id','sale_id','version','reason_code','reason_text','before','after','cn_id','dn_id','net','device_code','created_by','created_by_name','created_at','updated_at','deleted_at']
    when 'attendance'         then array['id','user_id','user_name','kind','local_at','work_date','shift_id','device_code','device_label','source','lat','lng','accuracy_m','distance_m','created_by','created_at','updated_at','deleted_at']
    when 'approvals'          then array['id','kind','status','requested_by','requested_by_name','device_code','amount','limit_value','details','decided_by','decided_by_name','decided_at','method','used_ref','expires_at','created_at','updated_at','deleted_at']
    when 'activity_log'       then array['id','at','local_at','actor_id','actor_name','actor_role','device_code','device_label','source','action','category','entity_type','entity_id','entity_label','severity','ref_id','details','created_at']
    when 'user_photos'        then array['id','photo','updated_by','created_at','updated_at','deleted_at']
  end $$;

-- bp_sync_push: as in 0010, plus user_photos (last writer wins; only for a person of this shop; the photo
-- must be a small JPEG data URL, checked by the table's constraint)
create or replace function bp_sync_push(a jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me profiles%rowtype;
  ch jsonb; t text; r jsonb; cols text[]; collist text; setlist text; key text; c text;
  applied int := 0; rejected jsonb := '[]';
  rank constant text[] := bp_sync_tables();
  rid uuid;
begin
  perform bp_require(array['owner','device']);
  perform set_config('bp.sync', '1', true);
  select * into me from profiles where user_id = auth.uid();

  for ch in
    select e from jsonb_array_elements(coalesce(a->'changes','[]')) e
    order by array_position(rank, e->>'table'), (e->'row'->>'created_at') nulls first
  loop
    t := ch->>'table';
    r := ch->'row';
    begin
      if t is null or not (t = any(rank)) then perform bp_raise('BAD_TABLE'); end if;
      if t = 'staff_access' then perform bp_raise('READ_ONLY_TABLE'); end if;
      if r is null or jsonb_typeof(r) <> 'object' then perform bp_raise('BAD_ROW'); end if;
      cols := bp_sync_cols(t);
      key := case when t = 'settings' then 'key' else 'id' end;

      if t <> 'activity_log' then
        r := r || jsonb_build_object('updated_at', to_jsonb(least(coalesce((r->>'updated_at')::timestamptz, now()), now())));
      end if;
      if r ? 'created_at' and (r->>'created_at') is not null then
        r := r || jsonb_build_object('created_at', to_jsonb(least((r->>'created_at')::timestamptz, now())));
      end if;
      if t = 'activity_log' then
        r := r || jsonb_build_object('at', to_jsonb(least(coalesce((r->>'at')::timestamptz, now()), now())));
      end if;
      foreach c in array case t when 'user_prefs' then array['prefs'] when 'sale_edits' then array['before','after']
                                 when 'approvals' then array['details'] when 'activity_log' then array['details'] else array[]::text[] end loop
        if jsonb_typeof(r->c) = 'string' then r := r || jsonb_build_object(c, (r->>c)::jsonb); end if;
        if (r->c) is null or jsonb_typeof(r->c) = 'null' then r := r || jsonb_build_object(c, '{}'::jsonb); end if;
      end loop;
      if t in ('sales','expenses','purchases','notes') and coalesce(r->>'created_by','') = '' then
        r := r || jsonb_build_object('created_by', auth.uid());
      end if;
      if t = 'sales' and coalesce(r->>'credit_applied', '') = '' then r := r || '{"credit_applied":0}'; end if;
      if t = 'sales' and coalesce(r->>'card_part', '') = '' then r := r || '{"card_part":0}'; end if;
      if t in ('sales','purchases') then
        r := (r - 'customer_phone') || jsonb_build_object('device_code', coalesce(nullif(r->>'device_code',''), me.device_code, 'A'));
        if (r->>'device_code') in ('W','PW') then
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
      if t = 'adjustments' and (r->>'device_code') = 'W'
         and not exists (select 1 from adjustments x where x.id = (r->>'id')::uuid) then
        perform bp_raise('RESERVED_SERIES');
      end if;
      if t in ('activity_log','attendance')
         or (t = 'approvals' and not exists (select 1 from approvals x where x.id = (r->>'id')::uuid)) then
        if coalesce(r->>'source', 'pc') <> 'pc'
           or coalesce(r->>'device_code', '') in ('', 'W', 'PW')
           or (me.device_code is not null and (r->>'device_code') <> me.device_code) then
          perform bp_raise('RESERVED_SERIES');
        end if;
        if t <> 'approvals' then r := r || '{"source":"pc"}'; end if;
        r := r || jsonb_build_object('device_label', nullif(left(coalesce(r->>'device_label', ''), 60), ''));
      end if;
      if t = 'activity_log' and nullif(r->>'actor_id', '') is not null
         and not exists (select 1 from staff_access x where x.id = bp_uuid_or_null(r->>'actor_id')) then
        perform bp_raise('BAD_ACTOR');
      end if;
      if t = 'user_photos' then
        if not exists (select 1 from staff_access x where x.id = bp_uuid_or_null(r->>'id') and x.role in ('owner','staff')) then
          perform bp_raise('BAD_ACTOR');
        end if;
        r := r || jsonb_build_object('photo', bp_photo_check(r->>'photo'));
      end if;
      if t = 'purchases' and jsonb_typeof(r->'photos') is distinct from 'array' then
        r := r || jsonb_build_object('photos', coalesce((r->>'photos')::jsonb, '[]'::jsonb));
      end if;

      collist := (select string_agg(format('%I', x), ',') from unnest(cols) x);

      if t in ('sale_items','stock_moves','purchase_items','adjustments','adjustment_items','sale_edits','attendance','activity_log') then
        execute format('insert into %I (%s) select %s from jsonb_populate_record(null::%I, $1) on conflict (id) do nothing',
                       t, collist, collist, t) using r;
      elsif t = 'sales' then
        execute format('insert into sales (%s) select %s from jsonb_populate_record(null::sales, $1) on conflict (id) do update
                          set status = case when sales.status = ''paid'' and excluded.status = ''void'' then ''void'' else sales.status end,
                              card_provider = coalesce(sales.card_provider, excluded.card_provider),
                              card_type = coalesce(sales.card_type, excluded.card_type),
                              card_last4 = coalesce(sales.card_last4, excluded.card_last4),
                              card_approval = coalesce(sales.card_approval, excluded.card_approval),
                              card_rrn = coalesce(sales.card_rrn, excluded.card_rrn),
                              card_terminal = coalesce(sales.card_terminal, excluded.card_terminal),
                              card_entry = coalesce(sales.card_entry, excluded.card_entry),
                              credit_applied = case when sales.credit_applied = 0 then excluded.credit_applied else sales.credit_applied end,
                              credit_ref = coalesce(sales.credit_ref, excluded.credit_ref),
                              cash_received = coalesce(sales.cash_received, excluded.cash_received),
                              cash_change = coalesce(sales.cash_change, excluded.cash_change),
                              card_part = case when sales.card_part = 0 then excluded.card_part else sales.card_part end,
                              updated_at = greatest(sales.updated_at, excluded.updated_at)
                          where (sales.status = ''paid'' and excluded.status = ''void'')
                             or (sales.credit_applied = 0 and excluded.credit_applied > 0)
                             or (sales.card_entry is null and excluded.card_entry is not null)
                             or (sales.cash_received is null and excluded.cash_received is not null)
                             or (sales.card_part = 0 and excluded.card_part > 0)', collist, collist) using r;
      elsif t = 'purchases' then
        execute format('insert into purchases (%s) select %s from jsonb_populate_record(null::purchases, $1) on conflict (id) do update
                          set status = case when excluded.status = ''void'' then ''void'' else purchases.status end,
                              photos = (select coalesce(jsonb_agg(distinct x), ''[]'') from jsonb_array_elements(purchases.photos || excluded.photos) x),
                              updated_at = greatest(purchases.updated_at, excluded.updated_at)
                          where (excluded.status = ''void'' and purchases.status <> ''void'')
                             or not (purchases.photos @> excluded.photos)', collist, collist) using r;
      elsif t = 'approvals' then
        execute format('insert into approvals (%s) select %s from jsonb_populate_record(null::approvals, $1) on conflict (id) do update
                          set status = excluded.status, decided_by = excluded.decided_by, decided_by_name = excluded.decided_by_name,
                              decided_at = excluded.decided_at, method = excluded.method, used_ref = excluded.used_ref,
                              updated_at = greatest(approvals.updated_at, excluded.updated_at)
                          where bp_approval_rank(excluded.status) > bp_approval_rank(approvals.status)', collist, collist) using r;
      else
        setlist := (select string_agg(format('%I = excluded.%I', x, x), ',') from unnest(cols) x where x not in ('id','key','created_at','created_by','created_by_name'));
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

-- ============================================================================ grants
-- new client channels for signed-in users; the helper is not callable by clients. Functions replaced here
-- keep the grants 0010 gave them (create or replace keeps privileges); they are stated again for clarity.
revoke all on function bp_photo_check(text) from public, anon, authenticated;
revoke all on function bp_photos_list(jsonb) from public, anon;
revoke all on function bp_photos_save(jsonb) from public, anon;
revoke all on function bp_insights_get(jsonb) from public, anon;
grant execute on function bp_photos_list(jsonb) to authenticated;
grant execute on function bp_photos_save(jsonb) to authenticated;
grant execute on function bp_insights_get(jsonb) to authenticated;
revoke all on function bp_prefs_get(jsonb) from public, anon;
revoke all on function bp_prefs_save(jsonb) from public, anon;
grant execute on function bp_prefs_get(jsonb) to authenticated;
grant execute on function bp_prefs_save(jsonb) to authenticated;
revoke all on function bp_me(jsonb) from public, anon;
grant execute on function bp_me(jsonb) to authenticated;
revoke all on function bp_sync_push(jsonb) from public, anon;
grant execute on function bp_sync_push(jsonb) to authenticated;
revoke all on function bp_sync_tables() from public, anon, authenticated;
revoke all on function bp_sync_cols(text) from public, anon, authenticated;
`;export{e as default};
