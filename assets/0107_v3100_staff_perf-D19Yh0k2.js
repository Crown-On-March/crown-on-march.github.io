const e=`-- 3.10 «الأداء والمكافآت» + «🎯 أهداف المبيعات» (approved previews staff-kpi-previews 0-9, 2026-12-15):
--   * staff_ratings (cloud only): the customer's 1-5 stars, quick tags and comment for the person who served them,
--     left once per invoice on the public invoice page (i.html). The person = the seller, or the repair's technician
--     when the invoice delivered a repair (sales_rules.perf.rate.repair).
--   * bp_invoice_public: + \`rate\` {on, name, done, tags, google_from}; bp_rate_public: the anonymous rating itself. A rating
--     at or under perf.rate.alert_at writes 'rating.low' (category 'rating') for the owner's bell and phone.
--   * bp_perf_facts (Team › «الأداء»): insights:staff + returns, repairs, day-close shortages, ratings, the rewards record;
--     bp_perf_mine («أدائي»): the same for the signed-in person only; bp_perf_targets: what the targets need (sales by
--     day, by weekday x hour, hours worked lately, who clocked in today, the person's own sales).
--   * bp_perf_reward / bp_perf_reward_cancel: the owner's bonus / warning decisions, kept in activity_log (category
--     'reward', append-only; a cancel is its own row pointing at the decision with ref_id).
--   * bp_perf_hit: «today's / the week's target reached» and «behind the pace» (category 'target', once per period).
--   * bp_perf_ratings: the ratings for the shop PC (it has no copy: the table is cloud only).
--   * bp_push_perf: low ratings and reached targets for notify-push (kind 'staff_perf', owners).
-- Who sees what (shared/perf.mjs perfAllowed, shared/targets.mjs who_shop): the owner; supervisors when perf.who =
-- 'supervisors'; people whose role has «رؤية أداء الفريق» (limit staff_perf) when perf.who = 'role'.
-- Settings live in sales_rules.perf (the cloud keeps unknown sales_rules keys). No sync change: staff_ratings stays in the cloud.

-- ============================================================================ ratings (cloud only)
create table if not exists staff_ratings (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null unique,
  user_id uuid,
  kind text not null default 'sale' check (kind in ('sale','repair')),
  stars smallint not null check (stars between 1 and 5),
  tags jsonb not null default '[]' check (jsonb_typeof(tags) = 'array' and jsonb_array_length(tags) <= 10),
  comment text check (comment is null or length(comment) <= 300),
  d text not null,
  created_at timestamptz not null default now());
create index if not exists staff_ratings_user_d on staff_ratings(user_id, d);
create index if not exists staff_ratings_d on staff_ratings(d);
alter table staff_ratings enable row level security;
revoke all on staff_ratings from anon, authenticated;

create or replace function bp_perf_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select case when jsonb_typeof(bp_sales_rules()->'perf') = 'object' then bp_sales_rules()->'perf' else '{}'::jsonb end
$$;
create or replace function bp_perf_rate_cfg() returns jsonb language sql stable security definer set search_path = public as $$
  select case when jsonb_typeof(bp_perf_cfg()->'rate') = 'object' then bp_perf_cfg()->'rate' else '{}'::jsonb end
$$;
create or replace function bp_perf_sup() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or exists (select 1 from staff_access where id = auth.uid() and preset = 'supervisor' and active = 1 and deleted_at is null)
$$;
-- may the signed-in person see the team's performance? (shared/perf.mjs perfAllowed)
create or replace function bp_perf_may() returns boolean language plpgsql stable security definer set search_path = public as $$
declare w text := coalesce(bp_perf_cfg()->>'who', 'owner');
begin
  if bp_role() = 'owner' then return true; end if;
  if bp_role() <> 'staff' then return false; end if;
  if w = 'supervisors' then return bp_perf_sup(); end if;
  if w = 'role' then return bp_lim_bool('staff_perf'); end if;
  return false;
end $$;
create or replace function bp_perf_rewards_may() returns boolean language sql stable security definer set search_path = public as $$
  select bp_role() = 'owner' or (coalesce(bp_perf_cfg()->>'rewards_who', 'owner') = 'supervisors' and bp_perf_sup())
$$;
-- the shop's figures for the targets (shared/targets.mjs who_shop): owners always; supervisors / everyone by the setting
create or replace function bp_perf_shop_may() returns boolean language plpgsql stable security definer set search_path = public as $$
declare w text := coalesce(bp_perf_cfg()#>>'{targets,who_shop}', 'supervisors');
begin
  if bp_role() = 'owner' then return true; end if;
  if bp_role() <> 'staff' then return false; end if;
  if w = 'all' then return true; end if;
  if w = 'supervisors' then return bp_perf_sup() or bp_perf_may(); end if;
  return bp_perf_may();
end $$;

-- who a sale's rating belongs to: the technician of the repair it delivered (when rate.repair), else the seller
create or replace function bp_rate_person(s sales) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare rp repairs;
begin
  if coalesce((bp_perf_rate_cfg()->>'repair')::boolean, true) then
    select * into rp from repairs where sale_id = s.id and deleted_at is null and tech_id is not null order by updated_at desc limit 1;
    if rp.id is not null then
      return jsonb_build_object('user_id', rp.tech_id, 'kind', 'repair',
        'name', coalesce((select display_name from staff_access where id = rp.tech_id), rp.tech_name));
    end if;
  end if;
  return jsonb_build_object('user_id', s.created_by, 'kind', 'sale', 'name', (select display_name from profiles where user_id = s.created_by));
end $$;

-- ============================================================================ the invoice page: + rate
create or replace function bp_invoice_public(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare tok text := coalesce(a->>'token', ''); l invoice_links; s sales; cfg jsonb; days int; st jsonb; tpl jsonb; rc jsonb; who jsonb; rate jsonb;
  pick constant text[] := array['shop_name_ar','shop_name_en','vat_number','cr_number','phone','address'];
begin
  if tok !~ '^[A-Za-z0-9_-]{22}$' then return null; end if;
  select * into l from invoice_links where token = tok;
  if l.sale_id is null or l.revoked_at is not null then return null; end if;
  select * into s from sales where id = l.sale_id and deleted_at is null;
  if s.id is null then return null; end if;
  cfg := bp_invoice_send_cfg();
  days := coalesce(nullif(cfg->>'link_days', '')::int, 365);
  if bp_add_days(left(s.sold_at, 10), days) < left(bp_now_local(), 10) then return null; end if;
  select coalesce(jsonb_object_agg(key, value), '{}') into st from settings where key = any(pick);
  tpl := coalesce((select case when value ~ '^\\s*\\{' then value::jsonb end from settings where key = 'invoice_template'), '{}'::jsonb);
  -- 3.10 the rating page before Google (shared/perf.mjs rate): on by default
  rc := bp_perf_rate_cfg();
  if coalesce((rc->>'on')::boolean, true) and s.status = 'paid' then
    who := bp_rate_person(s);
    rate := jsonb_build_object('on', true, 'name', split_part(coalesce(who->>'name', ''), ' ', 1), 'kind', who->>'kind',
      'done', exists (select 1 from staff_ratings r where r.sale_id = s.id),
      'tags', case when jsonb_typeof(rc->'tags') = 'array' then rc->'tags'
                   else '["سريعة","لطيفة","تعرف المنتج","سعر مناسب","انتظار طويل"]'::jsonb end,
      'google_from', coalesce((rc->>'google_from')::int, 4));
  else
    rate := jsonb_build_object('on', false);
  end if;
  return jsonb_build_object(
    'shop', st,
    'send', jsonb_build_object('maps_url', cfg->>'maps_url', 'review_url', cfg->>'review_url'),
    'template', jsonb_build_object('policy_ar', tpl->>'policy_ar', 'policy_en', tpl->>'policy_en', 'footer_ar', tpl->>'footer_ar'),
    'rate', rate,
    'sale', (select jsonb_object_agg(k, v) from jsonb_each(to_jsonb(s)) e(k, v)
              where k = any(array['sold_at','status','customer_name','subtotal','discount','total','vat','vat_rate','payment_method',
                                  'card_part','card_last4','cash_received','cash_change','credit_applied']))
            || jsonb_build_object(
                 'invoice_label', s.device_code || '-' || s.invoice_no,
                 'customer_phone', case when length(coalesce(s.customer_phone, '')) >= 6
                                        then left(s.customer_phone, 2) || repeat('•', length(s.customer_phone) - 5) || right(s.customer_phone, 3) end,
                 'seller_name', (select display_name from profiles where user_id = s.created_by),
                 'items', coalesce((select jsonb_agg(jsonb_build_object('name', i.name, 'qty', i.qty, 'price', i.price, 'line_total', i.line_total)
                                                      order by i.created_at, i.id)
                                     from sale_items i where i.sale_id = s.id and i.deleted_at is null), '[]'),
                 'returned_total', coalesce((select sum(total) from adjustments d where d.sale_id = s.id and d.doc_type = 'CN' and d.deleted_at is null), 0)),
    'expires_on', bp_add_days(left(s.sold_at, 10), days));
end $$;

-- {token, stars 1-5, tags: [text], comment?} -> {ok, google: review_url | null}. Once per invoice (a second rating keeps the first).
create or replace function bp_rate_public(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare tok text := coalesce(a->>'token', ''); l invoice_links; s sales; rc jsonb; who jsonb; n int; tg jsonb := '[]'; cm text; gf int; rid uuid;
  allowed jsonb; days int;
begin
  if tok !~ '^[A-Za-z0-9_-]{22}$' then perform bp_raise('NOT_FOUND'); end if;
  if coalesce(a->>'stars', '') !~ '^[1-5]$' then perform bp_raise('INVALID_INPUT'); end if;
  n := (a->>'stars')::int;
  select * into l from invoice_links where token = tok;
  if l.sale_id is null or l.revoked_at is not null then perform bp_raise('NOT_FOUND'); end if;
  select * into s from sales where id = l.sale_id and deleted_at is null and status = 'paid';
  if s.id is null then perform bp_raise('NOT_FOUND'); end if;
  days := coalesce(nullif(bp_invoice_send_cfg()->>'link_days', '')::int, 365);
  if bp_add_days(left(s.sold_at, 10), days) < left(bp_now_local(), 10) then perform bp_raise('NOT_FOUND'); end if;
  rc := bp_perf_rate_cfg();
  if not coalesce((rc->>'on')::boolean, true) then perform bp_raise('FORBIDDEN'); end if;
  allowed := case when jsonb_typeof(rc->'tags') = 'array' then rc->'tags' else '["سريعة","لطيفة","تعرف المنتج","سعر مناسب","انتظار طويل"]'::jsonb end;
  if jsonb_typeof(a->'tags') = 'array' then
    select coalesce(jsonb_agg(distinct x), '[]') into tg from jsonb_array_elements(a->'tags') x where allowed @> jsonb_build_array(x);
  end if;
  cm := nullif(left(btrim(coalesce(a->>'comment', '')), 300), '');
  gf := coalesce((rc->>'google_from')::int, 4);
  who := bp_rate_person(s);
  insert into staff_ratings(sale_id, user_id, kind, stars, tags, comment, d)
  values (s.id, nullif(who->>'user_id', '')::uuid, who->>'kind', n, tg, cm, left(bp_now_local(), 10))
  on conflict (sale_id) do nothing returning id into rid;
  if rid is not null and n <= coalesce((rc->>'alert_at')::int, 2) then
    perform bp_log('rating.low', 'rating', 'staff', who->>'user_id', who->>'name',
      jsonb_build_object('stars', n, 'tags', tg, 'comment', cm, 'sale_id', s.id, 'invoice', s.device_code || '-' || s.invoice_no,
                         'customer', s.customer_name, 'phone', s.customer_phone, 'kind', who->>'kind', 'user_id', who->>'user_id'), 'alert');
  end if;
  return jsonb_build_object('ok', true, 'saved', rid is not null,
    'google', case when gf > 0 and n >= gf then nullif(bp_invoice_send_cfg()->>'review_url', '') end);
end $$;

-- ============================================================================ the staff facts
-- the body of bp_insights_staff (0102) without the permission check, shared with Team › «الأداء»
create or replace function bp_staff_facts_core(t text, n int) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare f text := bp_add_days(t, 1 - n); t1 text := bp_add_days(t, 1); v_people jsonb; v_p jsonb; v_s jsonb;
begin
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

create or replace function bp_insights_staff(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_need('reports', 'view'); t text; n int;
begin
  a := coalesce(a, '{}');
  t := coalesce(nullif(a->>'to', ''), bp_today());
  if t !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  n := case when coalesce(a->>'days', '') ~ '^\\d{1,4}$' then (a->>'days')::int else 30 end;
  return bp_staff_facts_core(t, least(greatest(n, 1), 366));
end $$;

-- returns of each seller's invoices, repairs delivered by each technician, day-close differences by who saved them,
-- ratings, and the rewards record (the last 400 days: the warning ladder looks back). uid: only that person.
create or replace function bp_perf_extra(f text, t text, uid uuid, full_ratings boolean) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare t1 text := bp_add_days(t, 1); v_r jsonb; v_rp jsonb; v_c jsonb; v_rt jsonb; v_w jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('user_id', z.u, 'count', z.c, 'total', z.tot) order by z.u::text collate "C"), '[]') into v_r
    from (select s.created_by u, count(*) c, coalesce(sum(d.total), 0) tot from adjustments d join sales s on s.id = d.sale_id
           where d.deleted_at is null and d.purpose = 'return' and d.doc_type = 'CN' and s.created_by is not null
             and d.issued_at >= f and d.issued_at < t1 and (uid is null or s.created_by = uid) group by 1) z;
  select coalesce(jsonb_agg(jsonb_build_object('user_id', z.u, 'count', z.c) order by z.u::text collate "C"), '[]') into v_rp
    from (select r.tech_id u, count(*) c from repairs r where r.deleted_at is null and r.status = 'delivered' and r.tech_id is not null
             and r.delivered_at >= f and r.delivered_at < t1 and (uid is null or r.tech_id = uid) group by 1) z;
  select coalesce(jsonb_agg(jsonb_build_object('user_id', z.u, 'd', z.d, 'diff', z.df) order by z.d collate "C"), '[]') into v_c
    from (select c.saved_by u, c.close_date d,
                 coalesce((select sum((v.value->>'diff')::bigint) from jsonb_each(c.counts) v
                            where jsonb_typeof(v.value) = 'object' and coalesce(v.value->>'diff', '') ~ '^-?\\d+$'), 0) df
            from day_closes c where c.deleted_at is null and c.saved_by is not null and c.close_date >= f and c.close_date <= t
             and (uid is null or c.saved_by = uid)) z;
  select coalesce(jsonb_agg(jsonb_build_object('user_id', r.user_id, 'stars', r.stars, 'tags', r.tags, 'd', r.d, 'kind', r.kind,
                            'comment', case when full_ratings then r.comment end) order by r.d collate "C", r.created_at), '[]') into v_rt
    from staff_ratings r where r.d >= f and r.d <= t and r.user_id is not null and (uid is null or r.user_id = uid);
  select coalesce(jsonb_agg(bp_log_json(l) order by l.at desc), '[]') into v_w
    from (select * from activity_log l where l.category = 'reward' and l.at > now() - interval '400 days'
             and (uid is null or l.entity_id = uid::text) order by l.at desc limit 500) l;
  return jsonb_build_object('returns', v_r, 'repairs', v_rp, 'closes', v_c, 'ratings', v_rt, 'rewards', v_w);
end $$;

create or replace function bp_perf_args(a jsonb, out t text, out n int) language plpgsql stable as $$
begin
  a := coalesce(a, '{}');
  t := coalesce(nullif(a->>'to', ''), bp_today());
  if t !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  n := case when coalesce(a->>'days', '') ~ '^\\d{1,4}$' then (a->>'days')::int else 30 end;
  n := least(greatest(n, 1), 366);
end $$;

-- Team › «الأداء» and the scorecards: {to?, days?} -> insights:staff + returns, repairs, closes, ratings, rewards
create or replace function bp_perf_facts(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); p record;
begin
  if not bp_perf_may() then perform bp_raise('FORBIDDEN'); end if;
  select * into p from bp_perf_args(a);
  return bp_staff_facts_core(p.t, p.n) || bp_perf_extra(bp_add_days(p.t, 1 - p.n), p.t, null, true)
         || jsonb_build_object('rewards_may', bp_perf_rewards_may());
end $$;

-- «أدائي»: the same, only the signed-in person's own rows (+ the team's average pieces per invoice, for a tip)
create or replace function bp_perf_mine(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); p record; me uuid := auth.uid(); j jsonb; ti numeric;
begin
  if r = 'staff' and (bp_perf_cfg()->>'self') = 'false' then perform bp_raise('FORBIDDEN'); end if;
  select * into p from bp_perf_args(a);
  j := bp_staff_facts_core(p.t, p.n);
  select case when sum((x->>'count')::numeric) > 0 then round(sum((x->>'items')::numeric) / sum((x->>'count')::numeric), 1) else 0 end into ti
    from jsonb_array_elements(j->'sales') x;
  j := jsonb_build_object('from', j->'from', 'to', j->'to', 'days', j->'days',
         'people', coalesce((select jsonb_agg(x) from jsonb_array_elements(j->'people') x where x->>'id' = me::text), '[]'),
         'punches', coalesce((select jsonb_agg(x) from jsonb_array_elements(j->'punches') x where x->>'user_id' = me::text), '[]'),
         'sales', coalesce((select jsonb_agg(x) from jsonb_array_elements(j->'sales') x where x->>'user_id' = me::text), '[]'),
         'team_items', ti);
  return j || bp_perf_extra(bp_add_days(p.t, 1 - p.n), p.t, me, false);
end $$;

-- what the targets need: {today, shop, daily (63 days), hourly (8 weeks before today), dow (7 ratios), hours (worked in
-- the last 28 days), present (clocked in today), mine (own sales by day since the start of the month / last 7 days),
-- mine_repairs}. Without the shop's figures: no daily / hourly, hours = {me, _rest}, present_rest = the others' hours.
create or replace function bp_perf_targets(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); t text := bp_today(); me uuid := auth.uid(); shop boolean := bp_perf_shop_may();
  f63 text := bp_add_days(t, -62); f56 text := bp_add_days(t, -56); f28 text := bp_add_days(t, -27); fm text;
  v_daily jsonb; v_hourly jsonb; v_dow jsonb; v_hours jsonb; v_present jsonb; v_mine jsonb; v_mrep jsonb; prest numeric := 0;
begin
  fm := least(left(t, 8) || '01', bp_add_days(t, -7));
  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'total', z.tot) order by z.d), '[]') into v_daily
    from (select left(s.sold_at, 10) d, sum(s.total) tot from sales s where s.status = 'paid' and s.deleted_at is null
             and s.sold_at >= f63 and s.sold_at < bp_add_days(t, 1) group by 1) z;
  -- weekday strength from the 8 weeks before today (same as shared/targets.mjs weights(): average per weekday / mean)
  with d as (select x->>'d' d, (x->>'total')::numeric tot from jsonb_array_elements(v_daily) x where x->>'d' >= f56 and x->>'d' < t),
       w as (select extract(dow from d::date)::int k, avg(tot) v from d group by 1),
       m as (select avg(v) mv, count(*) c from w where v > 0)
  select jsonb_agg(case when m.c >= 4 and w.v is not null and m.mv > 0 then round(w.v / m.mv, 4) end order by g.k) into v_dow
    from generate_series(0, 6) g(k) left join w on w.k = g.k cross join m;
  select coalesce(jsonb_agg(jsonb_build_object('dow', z.w, 'hour', z.h, 'total', z.tot) order by z.w, z.h), '[]') into v_hourly
    from (select extract(dow from left(s.sold_at, 10)::date)::int w, substr(s.sold_at, 12, 2)::int h, sum(s.total) tot from sales s
           where s.status = 'paid' and s.deleted_at is null and s.sold_at >= f56 and s.sold_at < t group by 1, 2) z;
  with p as (select user_id u, work_date wd, min(local_at) filter (where kind = 'in') i, max(local_at) filter (where kind = 'out') o
               from attendance where deleted_at is null and work_date >= f28 and work_date <= t group by 1, 2),
       h as (select u, round(sum(greatest(0, extract(epoch from (o::timestamp - i::timestamp)) / 3600))::numeric, 1) hrs
               from p where i is not null and o is not null and o > i group by 1)
  select coalesce(jsonb_object_agg(u::text, hrs), '{}') into v_hours from h where hrs > 0;
  select coalesce(jsonb_agg(distinct user_id::text), '[]') into v_present from attendance where deleted_at is null and work_date = t and kind = 'in';
  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'total', z.tot) order by z.d), '[]') into v_mine
    from (select left(s.sold_at, 10) d, sum(s.total) tot from sales s where s.status = 'paid' and s.deleted_at is null and s.created_by = me
             and s.sold_at >= fm and s.sold_at < bp_add_days(t, 1) group by 1) z;
  select coalesce(jsonb_agg(jsonb_build_object('d', z.d, 'count', z.c) order by z.d), '[]') into v_mrep
    from (select left(r.delivered_at, 10) d, count(*) c from repairs r where r.deleted_at is null and r.status = 'delivered' and r.tech_id = me
             and r.delivered_at >= fm group by 1) z;
  if not shop then
    select coalesce(sum(value::numeric), 0) into prest from jsonb_each_text(v_hours) where key <> me::text and v_present ? key;
    v_hours := jsonb_build_object(me::text, coalesce((v_hours->>me::text)::numeric, 0),
                                  '_rest', (select coalesce(sum(value::numeric), 0) from jsonb_each_text(v_hours) where key <> me::text));
    v_present := case when v_present ? me::text then jsonb_build_array(me::text) else '[]' end;
    v_daily := null; v_hourly := null;
  end if;
  return jsonb_build_object('today', t, 'shop', shop, 'daily', v_daily, 'hourly', v_hourly, 'ndays', 8, 'dow', v_dow, 'hours', v_hours,
    'present', v_present, 'present_rest', prest, 'mine', v_mine, 'mine_repairs', v_mrep, 'me', me);
end $$;

-- the shop PC's copy has no ratings: it reads them here ({from, to, user_id?}); the PC checks who may see them
create or replace function bp_perf_ratings(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff','device']); f text := a->>'from'; t text := a->>'to'; uid uuid := bp_uuid_or_null(a->>'user_id');
begin
  if coalesce(f, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' or coalesce(t, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  if r = 'staff' and not bp_perf_may() then uid := auth.uid(); end if;
  return coalesce((select jsonb_agg(jsonb_build_object('user_id', x.user_id, 'stars', x.stars, 'tags', x.tags, 'd', x.d, 'kind', x.kind,
                    'comment', case when r <> 'staff' or bp_perf_may() then x.comment end) order by x.d, x.created_at)
                   from staff_ratings x where x.d >= f and x.d <= t and x.user_id is not null and (uid is null or x.user_id = uid)), '[]');
end $$;

-- ============================================================================ the rewards record
-- {user_id, kind: bonus|thanks|verbal|written|penalty, amount (halalas), reason, rule?, period?, decision?, notify?}
create or replace function bp_perf_reward(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); uid uuid := bp_uuid_or_null(a->>'user_id'); k text := a->>'kind'; amt bigint; nm text; lid uuid;
  rs text := left(btrim(coalesce(a->>'reason', '')), 300);
begin
  if not bp_perf_rewards_may() then perform bp_raise('FORBIDDEN'); end if;
  if uid is null or k is null or k not in ('bonus','thanks','verbal','written','penalty') or rs = '' then perform bp_raise('INVALID_INPUT'); end if;
  if coalesce(a->>'amount', '0') !~ '^\\d{1,8}$' then perform bp_raise('INVALID_INPUT'); end if;
  amt := case when k in ('thanks','verbal','written') then 0 else coalesce(nullif(a->>'amount', '')::bigint, 0) end;
  select display_name into nm from staff_access where id = uid and deleted_at is null;
  if nm is null then perform bp_raise('NOT_FOUND'); end if;
  if uid = auth.uid() and r <> 'owner' then perform bp_raise('FORBIDDEN'); end if;
  lid := bp_log(case when k in ('bonus','thanks') then 'staff.reward' else 'staff.warning' end, 'reward', 'staff', uid::text, nm,
    jsonb_build_object('user_id', uid, 'kind', k, 'amount', amt, 'reason', rs, 'rule', left(a->>'rule', 40), 'period', left(a->>'period', 10),
                       'decision', left(a->>'decision', 120), 'notify', coalesce((a->>'notify')::boolean, false)));
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

create or replace function bp_perf_reward_cancel(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); id0 uuid := bp_uuid_or_null(a->>'id'); o activity_log; lid uuid;
begin
  if not bp_perf_rewards_may() then perform bp_raise('FORBIDDEN'); end if;
  select * into o from activity_log where id = id0 and category = 'reward' and action in ('staff.reward','staff.warning');
  if o.id is null then perform bp_raise('NOT_FOUND'); end if;
  if exists (select 1 from activity_log where ref_id = o.id and action = 'staff.reward_cancel') then return null; end if;
  lid := bp_log('staff.reward_cancel', 'reward', 'staff', o.entity_id, o.entity_label,
                jsonb_build_object('reason', left(btrim(coalesce(a->>'reason', '')), 300), 'kind', o.details->>'kind'), 'info', o.id);
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

-- ============================================================================ targets reached / behind
-- {kind: 'hit' | 'behind', period: day|week|month, date, target, sold}: once per kind + period + date
create or replace function bp_perf_hit(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); k text := a->>'kind'; p text := a->>'period'; d text := a->>'date'; key text; lid uuid;
begin
  if k not in ('hit','behind') or p not in ('day','week','month') or coalesce(d, '') !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
  if coalesce(a->>'target', '') !~ '^\\d{1,12}$' or coalesce(a->>'sold', '') !~ '^-?\\d{1,12}$' then perform bp_raise('INVALID_INPUT'); end if;
  key := p || ':' || d;
  if exists (select 1 from activity_log where category = 'target' and action = 'target.' || k and entity_id = key) then return null; end if;
  lid := bp_log('target.' || k, 'target', 'target', key, d,
                jsonb_build_object('period', p, 'date', d, 'target', (a->>'target')::bigint, 'sold', (a->>'sold')::bigint));
  return (select bp_log_json(l) from activity_log l where id = lid);
end $$;

-- notify-push: low ratings and reached targets of the last 30 minutes (shared/push-plan.mjs, kind 'staff_perf', owners)
create or replace function bp_push_perf() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('perf', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'name', l.entity_label,
           'details', l.details, 'at', l.at))
         from activity_log l where ((l.category in ('rating','target') and l.action in ('rating.low','target.hit','target.behind'))
             or (l.category = 'reward' and l.action in ('staff.reward','staff.warning') and coalesce((l.details->>'notify')::boolean, false)))
          and l.created_at > now() - interval '30 minutes'), '[]'))
$$;

-- a person's own bonuses / warnings the owner chose to tell them about (the bell of «أدائي»), last 2 days, not cancelled
create or replace function bp_perf_news(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); me uuid := auth.uid();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'details', l.details, 'at', l.at) order by l.created_at)
    from activity_log l where l.category = 'reward' and l.action in ('staff.reward','staff.warning') and l.entity_id = me::text
      and coalesce((l.details->>'notify')::boolean, false) and l.created_at > now() - interval '2 days'
      and not exists (select 1 from activity_log c where c.ref_id = l.id and c.action = 'staff.reward_cancel')), '[]');
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_perf_cfg()','bp_perf_rate_cfg()','bp_perf_sup()','bp_perf_may()','bp_perf_rewards_may()','bp_perf_shop_may()',
                           'bp_rate_person(sales)','bp_staff_facts_core(text, integer)','bp_perf_extra(text, text, uuid, boolean)','bp_perf_args(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  revoke all on function bp_push_perf() from public, anon, authenticated;
  grant execute on function bp_push_perf() to service_role;
  revoke all on function bp_rate_public(jsonb) from public;
  grant execute on function bp_rate_public(jsonb) to anon, authenticated;
  revoke all on function bp_invoice_public(jsonb) from public;
  grant execute on function bp_invoice_public(jsonb) to anon, authenticated;
  foreach f in array array['bp_insights_staff(jsonb)','bp_perf_facts(jsonb)','bp_perf_mine(jsonb)','bp_perf_targets(jsonb)','bp_perf_ratings(jsonb)',
                           'bp_perf_reward(jsonb)','bp_perf_reward_cancel(jsonb)','bp_perf_hit(jsonb)','bp_perf_news(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
