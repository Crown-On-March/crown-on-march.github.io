const e=`-- Loyalty points «نقاط الولاء» (loyalty previews 1-5, approved 2026-12-09). Mirror of electron/loyalty.js and
-- shared/loyalty.mjs. Paste after 0084 (offers). Safe to run twice.
--   * loyalty_moves: one append-only ledger per customer mobile (loy_key = 05XXXXXXXX); balances, levels and expiries are
--     computed from it (bp_loy_info), so nothing runs on a timer.
--   * sales.loy (JSON text, the sale's snapshot), products.loy_pct / categories.loy_pct (null = follow, 0..200).
--   * bp_sales_create: the points discount + gift shelf (part of sales.discount, never in the F4 limit) and the moves;
--     bp_returns_create: the returned share of points (value off the refund / balance under 0 / PIN); bp_sales_void.
--   * RPCs bp_loyalty_lookup / history / adjust / report. Settings: sales_rules.loyalty.
--   * permissions: limits.loy_redeem (missing = allowed), limits.loy_adjust (owner only by default); PIN actions
--     loy_redeem / loy_f4 / loy_short.
--   * sync: loyalty_moves joins bp_sync_tables / bp_sync_cols, sales.loy, products / categories.loy_pct; sync_rules 33.

create table if not exists loyalty_moves (
  id uuid primary key default gen_random_uuid(), loy_key text not null, contact_id text,
  kind text not null check (kind in ('earn','redeem','back','refund','bonus','adjust','gift')),
  points bigint not null, amt bigint not null default 0, sale_id uuid, adj_id uuid, ref_label text, note text, gift text,
  device_code text, created_by text, created_by_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id());
create index if not exists loyalty_moves_sync_xid on loyalty_moves(sync_xid);
create index if not exists loyalty_moves_key on loyalty_moves(loy_key, created_at);
create index if not exists loyalty_moves_sale on loyalty_moves(sale_id);
create or replace trigger loyalty_moves_xid before update on loyalty_moves for each row execute function bp_touch_xid();
alter table loyalty_moves enable row level security;
revoke all on loyalty_moves from anon, authenticated;
alter table sales add column if not exists loy text;
alter table products add column if not exists loy_pct integer;
alter table categories add column if not exists loy_pct integer;

-- ============================================================================ settings (shared/loyalty.mjs DEFAULT_LOYALTY)
create or replace function bp_loy_cfg() returns jsonb language plpgsql stable set search_path = public as $$
declare r jsonb := coalesce(bp_sale_rules()->'loyalty', '{}'); d jsonb; t jsonb;
begin
  if jsonb_typeof(r) <> 'object' then r := '{}'; end if;
  d := jsonb_build_object('on', true, 'rate', 1, 'val100', 100, 'vat', 'incl', 'types', jsonb_build_object('stock', 100, 'service', 100, 'demand', 100),
    'offer', true, 'f4', 'net', 'avail', 'now', 'welcome', 50, 'bday', 200, 'bday_from', 1, 'min', 500, 'max_pct', 50, 'with_f4', 'allow',
    'confirm', 'none', 'expiry_m', 12, 'remind_days', 30, 'ret_short', 'deduct', 'new_cust', 'auto', 'receipt', 'full', 'wa_line', true,
    'window_m', 12, 'gifts', '[]'::jsonb,
    'tiers', '[{"id":"bronze","icon":"🥉","ar":"برونزي","en":"Bronze","from":0,"x":100,"gift_pts":0,"gift":""},
               {"id":"silver","icon":"🥈","ar":"فضي","en":"Silver","from":100000,"x":125,"gift_pts":100,"gift":""},
               {"id":"gold","icon":"🥇","ar":"ذهبي","en":"Gold","from":300000,"x":150,"gift_pts":0,"gift":"واقي شاشة"},
               {"id":"diamond","icon":"💎","ar":"ماسي","en":"Diamond","from":700000,"x":200,"gift_pts":0,"gift":"شاحن 20W"}]'::jsonb);
  d := d || (r - 'types' - 'tiers' - 'gifts');
  if jsonb_typeof(r->'types') = 'object' then d := jsonb_set(d, '{types}', (d->'types') || (r->'types')); end if;
  if jsonb_typeof(r->'tiers') = 'array' and jsonb_array_length(r->'tiers') > 0 then
    select jsonb_agg(x order by coalesce((x->>'from')::bigint, 0)) into t from jsonb_array_elements(r->'tiers') x;
    t := jsonb_set(t, '{0,from}', '0');
    d := jsonb_set(d, '{tiers}', t);
  end if;
  if jsonb_typeof(r->'gifts') = 'array' then d := jsonb_set(d, '{gifts}', r->'gifts'); end if;
  return d;
end $$;

-- one key per mobile (shared/loyalty.mjs loyKey)
create or replace function bp_loy_key(p text) returns text language sql immutable set search_path = public as $$
  select case when length(e) between 9 and 15 then e end from (
    select case when d ~ '^9665[0-9]{8}$' then '0' || substr(d, 4) when d ~ '^5[0-9]{8}$' then '0' || d else d end e from (
      select regexp_replace(regexp_replace(translate(coalesce(p, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'), '\\D', '', 'g'), '^00', '') d) x) y
$$;
create or replace function bp_loy_value(pts bigint, cfg jsonb) returns bigint language sql immutable as $$
  select floor(greatest(coalesce(pts, 0), 0) * (cfg->>'val100')::numeric / 100)::bigint
$$;
create or replace function bp_loy_contact(k text) returns contacts language sql stable set search_path = public as $$
  select c from contacts c where c.deleted_at is null and (bp_loy_key(c.phone) = k or bp_loy_key(c.phone2) = k) order by c.created_at limit 1
$$;

-- ============================================================================ the ledger (shared/loyalty.mjs ledger)
create or replace function bp_loy_info(k text, cfg jsonb, now_ timestamptz default now(), want_hist boolean default false) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare m loyalty_moves; lp bigint[] := '{}'; lexp timestamptz[] := '{}'; lat timestamptz[] := '{}'; lsale uuid[] := '{}'; lkind text[] := '{}'; lid uuid[] := '{}';
  n int := 0; i int; debt bigint := 0; bal bigint := 0; p bigint; ad bigint; need bigint; t bigint; cnt int := 0; earned bigint := 0; first_at timestamptz;
  expm int := coalesce((cfg->>'expiry_m')::int, 12); hist jsonb := '[]'; spend bigint; live bigint := 0; pend bigint := 0; soon_p bigint := 0; soon_at timestamptz;
  rd int := coalesce((bp_sale_rules()->>'return_days')::int, 0); lim timestamptz; ti int := 0; tiers jsonb := cfg->'tiers'; gifts jsonb;
begin
  for m in select * from loyalty_moves where loy_key = k and deleted_at is null order by created_at, id::text loop
    if expm > 0 then
      for i in 1..n loop
        if lp[i] > 0 and lexp[i] <= m.created_at then
          bal := bal - lp[i];
          if want_hist then hist := hist || jsonb_build_object('id', 'exp:' || lid[i], 'kind', 'expire', 'points', -lp[i], 'created_at', lexp[i], 'balance', bal, 'note', left(lat[i]::text, 10)); end if;
          lp[i] := 0;
        end if;
      end loop;
    end if;
    p := m.points;
    if p > 0 then
      ad := p;
      if debt > 0 then t := least(debt, ad); debt := debt - t; ad := ad - t; end if;
      if ad > 0 then
        n := n + 1; lp[n] := ad; lat[n] := m.created_at; lid[n] := m.id; lsale[n] := m.sale_id; lkind[n] := m.kind;
        lexp[n] := case when expm > 0 then m.created_at + make_interval(months => expm) else 'infinity'::timestamptz end;
      end if;
      earned := earned + p;
    elsif p < 0 then
      need := -p;
      if m.sale_id is not null then
        for i in 1..n loop exit when need = 0;
          if lp[i] > 0 and lsale[i] = m.sale_id then t := least(need, lp[i]); lp[i] := lp[i] - t; need := need - t; end if;
        end loop;
      end if;
      for i in 1..n loop exit when need = 0;
        if lp[i] > 0 then t := least(need, lp[i]); lp[i] := lp[i] - t; need := need - t; end if;
      end loop;
      debt := debt + need;
    end if;
    bal := bal + p; cnt := cnt + 1; first_at := coalesce(first_at, m.created_at);
    if want_hist then hist := hist || ((to_jsonb(m) - 'sync_xid') || jsonb_build_object('balance', bal)); end if;
  end loop;
  if expm > 0 then
    for i in 1..n loop
      if lp[i] > 0 and lexp[i] <= now_ then
        bal := bal - lp[i];
        if want_hist then hist := hist || jsonb_build_object('id', 'exp:' || lid[i], 'kind', 'expire', 'points', -lp[i], 'created_at', lexp[i], 'balance', bal, 'note', left(lat[i]::text, 10)); end if;
        lp[i] := 0;
      end if;
    end loop;
  end if;
  lim := now_ + make_interval(days => greatest(coalesce((cfg->>'remind_days')::int, 30), 0));
  if lim = now_ then lim := now_ + interval '30 days'; end if;
  for i in 1..n loop
    if lp[i] > 0 then
      live := live + lp[i];
      if cfg->>'avail' = 'after_return' and rd > 0 and lkind[i] = 'earn' and lat[i] + make_interval(days => rd) > now_ then pend := pend + lp[i]; end if;
      if expm > 0 and lexp[i] <= lim then soon_p := soon_p + lp[i]; soon_at := least(coalesce(soon_at, lexp[i]), lexp[i]); end if;
    end if;
  end loop;
  select greatest(0, coalesce(sum(case when kind = 'back' then -abs(amt) else abs(amt) end), 0)) into spend from loyalty_moves
   where loy_key = k and deleted_at is null and kind in ('earn','back') and created_at >= now_ - make_interval(months => coalesce((cfg->>'window_m')::int, 12));
  for i in 0..jsonb_array_length(tiers) - 1 loop
    if spend >= coalesce((tiers->i->>'from')::bigint, 0) then ti := i; end if;
  end loop;
  select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'gift', b.gift, 'at', b.created_at) order by b.created_at), '[]') into gifts from loyalty_moves b
   where b.loy_key = k and b.deleted_at is null and b.kind = 'bonus' and b.note like 'tier:%' and b.gift is not null
     and not exists (select 1 from loyalty_moves g where g.loy_key = k and g.kind = 'gift' and g.note = 'done:' || b.id::text and g.deleted_at is null);
  return jsonb_build_object('balance', live - debt, 'spendable', greatest(0, live - debt - pend), 'pending', pend, 'spend', spend,
    'tier', tiers->ti, 'tier_index', ti,
    'next', case when ti + 1 < jsonb_array_length(tiers) then (tiers->(ti + 1)) || jsonb_build_object('need', greatest(0, (tiers->(ti + 1)->>'from')::bigint - spend)) end,
    'soon', case when soon_p > 0 then jsonb_build_object('points', soon_p, 'at', soon_at) end, 'gifts', gifts,
    'earned', earned, 'first', first_at, 'moves', cnt)
    || case when want_hist then jsonb_build_object('history', (select coalesce(jsonb_agg(h order by o desc), '[]') from jsonb_array_elements(hist) with ordinality x(h, o))) else '{}'::jsonb end;
end $$;

create or replace function bp_loy_add(k text, cid text, kind_ text, pts bigint, amt_ bigint, sid uuid, aid uuid, lbl text, note_ text, gift_ text, at_ timestamptz default now())
returns uuid language plpgsql security definer set search_path = public as $$
declare nid uuid := gen_random_uuid();
begin
  insert into loyalty_moves(id, loy_key, contact_id, kind, points, amt, sale_id, adj_id, ref_label, note, gift, device_code, created_by, created_by_name, created_at, updated_at)
  values (nid, k, cid, kind_, coalesce(pts, 0), coalesce(amt_, 0), sid, aid, lbl, note_, gift_, 'W', auth.uid()::text,
          (select display_name from profiles where user_id = auth.uid()), at_, at_);
  return nid;
end $$;

create or replace function bp_loy_out(k text, info jsonb, cfg jsonb) returns jsonb language sql stable set search_path = public as $$
  select (info - 'history') || jsonb_build_object('on', true, 'key', k, 'value', bp_loy_value((info->>'spendable')::bigint, cfg), 'is_new', (info->>'moves')::int = 0,
    'contact', (select jsonb_build_object('id', c.id, 'name', c.name) from bp_loy_contact(k) c where c.id is not null))
$$;

-- ============================================================================ the sale
-- Before the totals: the points discount + the gifts (checked). base = the invoice after F4, f4 = the F4 discount.
create or replace function bp_loy_pre(a jsonb, base bigint, f4 bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cfg jsonb := bp_loy_cfg(); req jsonb := coalesce(a->'loyalty', '{}'); k text := bp_loy_key(a->>'customerPhone');
  use_ bigint := greatest(0, coalesce(round((req->>'use')::numeric), 0)); it jsonb; p products; g jsonb; gamt bigint := 0; gpts bigint := 0; gl jsonb := '[]';
  info jsonb; v bigint; cap bigint; force text[] := '{}';
begin
  if jsonb_typeof(req) <> 'object' then req := '{}'; end if;
  if (req->>'join') = 'false' then return null; end if;
  for it in select value from jsonb_array_elements(case when jsonb_typeof(a->'items') = 'array' then a->'items' else '[]' end) loop
    if coalesce((it->>'loyGift')::boolean, false) then
      select * into p from products where id = bp_uuid_or_null(it->>'productId') and deleted_at is null;
      g := (select x from jsonb_array_elements(cfg->'gifts') x where lower(x->>'product_id') = lower(p.id::text) limit 1);
      if p.id is null or g is null or p.kind in ('demand','credit') or coalesce(round((it->>'price')::numeric), p.price) <> p.price then perform bp_raise('LOY_GIFT_INVALID'); end if;
      gamt := gamt + p.price * round((it->>'qty')::numeric); gpts := gpts + (g->>'pts')::bigint * round((it->>'qty')::numeric);
      gl := gl || jsonb_build_object('pid', p.id, 'qty', round((it->>'qty')::numeric), 'amount', p.price * round((it->>'qty')::numeric));
    end if;
  end loop;
  if not coalesce((cfg->>'on')::boolean, true) or k is null then
    if use_ > 0 or gpts > 0 then perform bp_raise(case when k is null then 'PHONE_REQUIRED' else 'LOY_OFF' end); end if;
    return null;
  end if;
  info := bp_loy_info(k, cfg);
  if use_ > 0 or gpts > 0 then
    if bp_role() <> 'owner' and (bp_limit('loy_redeem') #>> '{}')::boolean is false then force := force || 'loy_redeem'::text; end if;
    if f4 > 0 and cfg->>'with_f4' = 'pin' and bp_role() <> 'owner' then force := force || 'loy_f4'::text; end if;
    if cardinality(force) > 0 and bp_uuid_or_null(req->>'approvalId') is null then perform bp_raise('LOY_PIN'); end if;
    if f4 > 0 and cfg->>'with_f4' = 'block' then perform bp_raise('LOY_WITH_F4'); end if;
    if use_ > 0 and use_ < (cfg->>'min')::bigint then perform bp_raise('LOY_MIN'); end if;
    if use_ + gpts > (info->>'spendable')::bigint then perform bp_raise('LOY_SHORT'); end if;
    v := bp_loy_value(use_, cfg);
    cap := floor(greatest(0, base - gamt) * (cfg->>'max_pct')::numeric / 100);
    if v > cap then perform bp_raise('LOY_MAX'); end if;
  end if;
  return jsonb_build_object('key', k, 'use', use_, 'value', coalesce(v, 0) + gamt, 'points', use_ + gpts, 'gifts', gl, 'gift_amount', gamt,
                            'info', info, 'force', to_jsonb(force), 'approval', req->>'approvalId', 'name', a->>'customerName', 'phone', a->>'customerPhone');
end $$;

-- After the sale row: the moves + the snapshot (sales.loy)
create or replace function bp_loy_post(sid uuid, lp jsonb, f4 bigint) returns void
language plpgsql security definer set search_path = public as $$
declare cfg jsonb := bp_loy_cfg(); k text; s sales; c contacts; cid text; lbl text; ti0 int; ti1 int; info jsonb; tiers jsonb;
  allamt numeric := 0; elig numeric := 0; gamt numeric; ptsoff numeric; off_ numeric; rest numeric; base numeric := 0; pts bigint := 0; r record; pct int; g jsonb;
  rate numeric := coalesce((cfg->>'rate')::numeric, 1); tx numeric; i int; t jsonb; mid uuid; force text[];
begin
  if lp is null then return; end if;
  k := lp->>'key'; s := (select x from sales x where x.id = sid);
  lbl := s.device_code || '-' || s.invoice_no;
  force := coalesce((select array_agg(x) from jsonb_array_elements_text(lp->'force') x), '{}');
  if cardinality(force) > 0 then perform bp_sw_rep('{}', force, bp_uuid_or_null(lp->>'approval'), sid); end if;
  c := bp_loy_contact(k);
  if c.id is null and cfg->>'new_cust' = 'auto' and nullif(trim(coalesce(lp->>'name', '')), '') is not null then
    perform bp_contact_ensure(lp->>'name', bp_phone_clean(lp->>'phone'), 'client');
    c := bp_loy_contact(k);
  end if;
  cid := c.id::text;
  ti0 := coalesce((lp->'info'->>'tier_index')::int, 0);
  tx := coalesce((lp->'info'->'tier'->>'x')::numeric, 100);
  -- what earns (shared/loyalty.mjs earnOf)
  if coalesce((cfg->>'on')::boolean, true) and rate > 0 and not (f4 > 0 and cfg->>'f4' = 'no') then
    for r in select i.line_total, i.product_id, i.name, i.qty, i.price, i.offer_price, p.kind, p.loy_pct ppct, cg.loy_pct cpct
             from sale_items i left join products p on p.id = i.product_id left join categories cg on cg.id = p.category_id
             where i.sale_id = sid and i.deleted_at is null loop
      if r.product_id is null and r.name = 'رسوم خدمة تمارا' then continue; end if;
      if r.offer_price is not null and cfg->>'offer' = 'false' then allamt := allamt + greatest(r.line_total, 0); continue; end if;
      pct := case when r.product_id is null then (cfg->'types'->>'service')::int when r.kind = 'credit' then 0
                  when r.ppct is not null then r.ppct when r.cpct is not null then r.cpct
                  when r.kind = 'service' then (cfg->'types'->>'service')::int when r.kind = 'demand' then (cfg->'types'->>'demand')::int
                  else (cfg->'types'->>'stock')::int end;
      allamt := allamt + greatest(r.line_total, 0);
      g := (select x from jsonb_array_elements(lp->'gifts') x where (x->>'pid')::uuid = r.product_id limit 1);
      elig := elig + greatest(r.line_total - case when g is null then 0 else least(coalesce((g->>'amount')::numeric, 0), r.line_total) end, 0) * pct / 100;
    end loop;
    gamt := coalesce((lp->>'gift_amount')::numeric, 0);
    ptsoff := greatest(0, coalesce((lp->>'value')::numeric, 0) - gamt);
    off_ := (case when cfg->>'f4' = 'net' then f4 else 0 end) + ptsoff;
    rest := greatest(0, allamt - gamt);
    if allamt > 0 and elig > 0 and rest > 0 then
      base := elig * greatest(0, rest - off_) / rest;
      if cfg->>'vat' = 'excl' and coalesce(s.vat_rate, 0) > 0 then base := base * 100 / (100 + s.vat_rate); end if;
      base := floor(base);
      pts := floor(base * rate * tx / 10000);
    end if;
  end if;
  if coalesce((lp->>'points')::bigint, 0) > 0 then
    perform bp_loy_add(k, cid, 'redeem', -(lp->>'points')::bigint, (lp->>'value')::bigint, sid, null, lbl, null, null, now());
  end if;
  if pts > 0 or base > 0 then perform bp_loy_add(k, cid, 'earn', pts, base::bigint, sid, null, lbl, null, null, now()); end if;
  if coalesce((lp->'info'->>'moves')::int, 0) = 0 and coalesce((cfg->>'welcome')::bigint, 0) > 0 and (pts > 0 or base > 0) then
    perform bp_loy_add(k, cid, 'bonus', (cfg->>'welcome')::bigint, 0, sid, null, lbl, 'welcome', null, now());
  end if;
  -- a level reached: its gift (points and / or a present to hand over), once per level
  info := bp_loy_info(k, cfg); ti1 := (info->>'tier_index')::int; tiers := cfg->'tiers';
  if ti1 > ti0 then
    for i in ti0 + 1..ti1 loop
      t := tiers->i;
      if (coalesce((t->>'gift_pts')::bigint, 0) > 0 or coalesce(t->>'gift', '') <> '')
         and not exists (select 1 from loyalty_moves where loy_key = k and kind = 'bonus' and note = 'tier:' || (t->>'id') and deleted_at is null) then
        perform bp_loy_add(k, cid, 'bonus', coalesce((t->>'gift_pts')::bigint, 0), 0, null, null, null, 'tier:' || (t->>'id'), nullif(t->>'gift', ''), now());
      end if;
    end loop;
    info := bp_loy_info(k, cfg);
  end if;
  update sales set loy = jsonb_build_object('k', k, 'e', pts, 'u', coalesce((lp->>'points')::bigint, 0), 'd', coalesce((lp->>'value')::bigint, 0), 'b', base::bigint,
      't', info->'tier'->>'id', 'bal', (info->>'balance')::bigint, 'sp', (info->>'spend')::bigint,
      'soon', case when info->'soon' is not null and info->'soon' <> 'null'::jsonb then jsonb_build_object('p', (info->'soon'->>'points')::bigint, 'at', info->'soon'->>'at') end)::text
   where id = sid;
end $$;

-- ============================================================================ returns / voids
create or replace function bp_loy_ret_plan(s sales, tot bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare l jsonb; cfg jsonb := bp_loy_cfg(); sh numeric; bk bigint; rf bigint; am bigint; info jsonb; have bigint; short bigint;
begin
  if s.loy is null or s.loy !~ '^\\s*\\{' then return null; end if;
  l := s.loy::jsonb;
  if coalesce(l->>'k', '') = '' then return null; end if;
  sh := case when s.total > 0 then least(1, tot::numeric / s.total) else 1 end;
  bk := round(coalesce((l->>'e')::numeric, 0) * sh); rf := round(coalesce((l->>'u')::numeric, 0) * sh); am := round(coalesce((l->>'b')::numeric, 0) * sh);
  info := bp_loy_info(l->>'k', cfg);
  have := greatest(0, (info->>'balance')::bigint) + rf;
  short := greatest(0, bk - have);
  return jsonb_build_object('key', l->>'k', 'back', bk, 'refund', rf, 'amt', am, 'short', short, 'short_value', bp_loy_value(short, cfg),
    'mode', cfg->>'ret_short', 'deduct', short > 0 and cfg->>'ret_short' = 'deduct', 'pin', short > 0 and cfg->>'ret_short' = 'pin' and bp_role() <> 'owner');
end $$;
-- take \`amount\` off a return's lines, from the last one backwards
create or replace function bp_loy_cut(outl jsonb, amount bigint) returns jsonb language plpgsql immutable as $$
declare i int; left_ bigint := greatest(amount, 0); lt bigint; t bigint;
begin
  for i in reverse jsonb_array_length(outl) - 1..0 loop
    exit when left_ = 0;
    lt := (outl->i->>'line_total')::bigint; t := least(lt, left_);
    outl := jsonb_set(outl, array[i::text, 'line_total'], to_jsonb(lt - t));
    left_ := left_ - t;
  end loop;
  return outl;
end $$;
create or replace function bp_loy_ret_post(s sales, rid uuid, lp jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare k text; cid text; lbl text; bk bigint;
begin
  if lp is null then return; end if;
  k := lp->>'key'; cid := (bp_loy_contact(k)).id::text;
  lbl := (select bp_adj_label(doc_type, device_code, doc_no) from adjustments where id = rid);
  if (lp->>'refund')::bigint > 0 then perform bp_loy_add(k, cid, 'refund', (lp->>'refund')::bigint, 0, s.id, rid, lbl, null, null, now()); end if;
  bk := (lp->>'back')::bigint - case when (lp->>'deduct')::boolean then (lp->>'short')::bigint else 0 end;
  if bk > 0 or (lp->>'amt')::bigint > 0 then
    perform bp_loy_add(k, cid, 'back', -bk, (lp->>'amt')::bigint, s.id, rid, lbl,
                       case when (lp->>'deduct')::boolean and (lp->>'short')::bigint > 0 then 'deduct:' || (lp->>'short') end, null, now() + interval '1 millisecond');
  end if;
end $$;
create or replace function bp_loy_void(sid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s sales; l jsonb; rf bigint; bk bigint; am bigint; cid text; lbl text;
begin
  select * into s from sales where id = sid;
  if s.loy is null or s.loy !~ '^\\s*\\{' then return; end if;
  l := s.loy::jsonb;
  if exists (select 1 from loyalty_moves where sale_id = sid and note = 'void' and deleted_at is null) then return; end if;
  select coalesce(sum(case when kind = 'redeem' then -points when kind = 'refund' then -points else 0 end), 0),
         coalesce(sum(case when kind in ('earn','back') then points else 0 end), 0),
         coalesce(sum(case when kind = 'earn' then amt when kind = 'back' then -amt else 0 end), 0)
    into rf, bk, am from loyalty_moves where sale_id = sid and deleted_at is null;
  cid := (bp_loy_contact(l->>'k')).id::text; lbl := s.device_code || '-' || s.invoice_no;
  if rf > 0 then perform bp_loy_add(l->>'k', cid, 'refund', rf, 0, sid, null, lbl, 'void', null, now()); end if;
  if bk > 0 or am > 0 then perform bp_loy_add(l->>'k', cid, 'back', -bk, am, sid, null, lbl, 'void', null, now() + interval '1 millisecond'); end if;
end $$;

-- ============================================================================ RPCs
create or replace function bp_loyalty_lookup(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cfg jsonb := bp_loy_cfg(); k text := bp_loy_key(a->>'phone'); info jsonb; c contacts; b text; tag text;
begin
  if not (bp_role() = 'owner' or bp_can('customers', 'view') or bp_can('pos', 'add')) then perform bp_raise('FORBIDDEN'); end if;
  if not coalesce((cfg->>'on')::boolean, true) then return jsonb_build_object('on', false); end if;
  if k is null then return jsonb_build_object('on', true, 'key', null); end if;
  info := bp_loy_info(k, cfg);
  c := bp_loy_contact(k);
  if c.id is not null and coalesce((cfg->>'bday')::bigint, 0) > 0 and (info->>'moves')::int > 0 and (info->>'tier_index')::int >= coalesce((cfg->>'bday_from')::int, 1) then
    b := case when c.extra ~ '^\\s*\\{' then c.extra::jsonb->>'birthday' end;
    tag := 'bday:' || extract(year from bp_today()::date)::int;
    if b ~ '^\\d{4}-\\d{2}-\\d{2}$' and substr(b, 6, 2)::int = extract(month from bp_today()::date)::int
       and not exists (select 1 from loyalty_moves where loy_key = k and kind = 'bonus' and note = tag and deleted_at is null) then
      perform bp_loy_add(k, c.id::text, 'bonus', (cfg->>'bday')::bigint, 0, null, null, null, tag, null, now());
      info := bp_loy_info(k, cfg);
    end if;
  end if;
  return bp_loy_out(k, info, cfg);
end $$;

create or replace function bp_loyalty_history(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cfg jsonb := bp_loy_cfg(); k text := bp_loy_key(a->>'phone'); info jsonb;
begin
  if not (bp_role() = 'owner' or bp_can('customers', 'view') or bp_can('pos', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  if k is null then return jsonb_build_object('key', null, 'history', '[]'::jsonb); end if;
  info := bp_loy_info(k, cfg, now(), true);
  return bp_loy_out(k, info, cfg) || jsonb_build_object('history',
    (select coalesce(jsonb_agg(h), '[]') from (select h from jsonb_array_elements(info->'history') h limit least(500, coalesce((a->>'limit')::int, 200))) x));
end $$;

create or replace function bp_loyalty_adjust(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k text := bp_loy_key(a->>'phone'); c contacts; m loyalty_moves; pts bigint; note_ text := nullif(trim(coalesce(a->>'note', '')), '');
begin
  if not (bp_role() = 'owner' or bp_lim_bool('loy_adjust')) then perform bp_raise('FORBIDDEN'); end if;
  if k is null then perform bp_raise('INVALID_PHONE'); end if;
  c := bp_loy_contact(k);
  if nullif(a->>'giftDone', '') is not null then
    select * into m from loyalty_moves where id = bp_uuid_or_null(a->>'giftDone') and loy_key = k and kind = 'bonus';
    if m.id is null or m.gift is null then perform bp_raise('NOT_FOUND'); end if;
    perform bp_loy_add(k, c.id::text, 'gift', 0, 0, null, null, null, 'done:' || m.id::text, m.gift, now());
    perform bp_log('loyalty.gift', 'edit', 'contact', coalesce(c.id::text, k), coalesce(c.name, k), jsonb_build_object('gift', m.gift));
  else
    pts := round(coalesce((a->>'points')::numeric, 0));
    if pts = 0 or abs(pts) > 10000000 then perform bp_raise('INVALID_NUMBER'); end if;
    if note_ is null then perform bp_raise('REASON_REQUIRED'); end if;
    perform bp_loy_add(k, c.id::text, 'adjust', pts, 0, null, null, null, left(note_, 200), null, now());
    perform bp_log('loyalty.adjust', 'edit', 'contact', coalesce(c.id::text, k), coalesce(c.name, k), jsonb_build_object('points', pts, 'note', note_));
  end if;
  return bp_loyalty_history(jsonb_build_object('phone', k));
end $$;

create or replace function bp_loyalty_report(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare cfg jsonb := bp_loy_cfg(); f text := coalesce(nullif(left(a->>'from', 10), ''), '0000'); t text := coalesce(nullif(left(a->>'to', 10), ''), '9999');
  custs jsonb; n bigint; m bigint;
begin
  if not (bp_role() = 'owner' or bp_can('reports', 'view')) then perform bp_raise('FORBIDDEN'); end if;
  select coalesce(jsonb_agg(x), '[]') into custs from (
    select jsonb_build_object('key', k, 'name', (select c.name from bp_loy_contact(k) c), 'balance', (i->>'balance')::bigint, 'spend', (i->>'spend')::bigint,
           'tier', i->'tier'->>'id', 'soon', i->'soon', 'last_at', la, 'next_need', (i->'next'->>'need')::bigint) x
    from (select loy_key k, max(created_at) la, bp_loy_info(loy_key, cfg) i from loyalty_moves where deleted_at is null group by loy_key) z) y;
  select count(*), count(*) filter (where loy is not null) into n, m from sales where status = 'paid' and deleted_at is null and left(sold_at, 10) between f and t;
  return jsonb_build_object(
    'earned', (select coalesce(sum(points), 0) from loyalty_moves where deleted_at is null and points > 0 and kind <> 'refund' and left((created_at at time zone 'Asia/Riyadh')::text, 10) between f and t),
    'redeemed', (select coalesce(sum(-points), 0) from loyalty_moves where deleted_at is null and kind = 'redeem' and left((created_at at time zone 'Asia/Riyadh')::text, 10) between f and t),
    'liability', (select coalesce(sum(bp_loy_value(greatest(0, (x->>'balance')::bigint), cfg)), 0) from jsonb_array_elements(custs) x),
    'members', jsonb_array_length(custs), 'share', case when n > 0 then round(m * 100.0 / n) else 0 end,
    'top', (select coalesce(jsonb_agg(x order by (x->>'spend')::bigint desc), '[]') from (select x from jsonb_array_elements(custs) x order by (x->>'spend')::bigint desc limit 20) q),
    'expiring', (select coalesce(jsonb_agg(x order by x->'soon'->>'at'), '[]') from (select x from jsonb_array_elements(custs) x where jsonb_typeof(x->'soon') = 'object' order by x->'soon'->>'at' limit 100) q),
    'near', (select coalesce(jsonb_agg(x order by (x->>'next_need')::bigint), '[]') from (select x from jsonb_array_elements(custs) x where (x->>'next_need')::bigint between 1 and 50000 order by (x->>'next_need')::bigint limit 50) q),
    'away', (select coalesce(jsonb_agg(x order by x->>'last_at'), '[]') from (select x from jsonb_array_elements(custs) x where (x->>'last_at')::timestamptz < now() - interval '60 days' and (x->>'balance')::bigint > 0 order by x->>'last_at' limit 100) q),
    'adjusts', (select coalesce(jsonb_agg(jsonb_build_object('at', created_at, 'key', loy_key, 'name', (select c.name from bp_loy_contact(loy_key) c), 'points', points, 'note', note, 'by', created_by_name) order by created_at desc), '[]')
                from (select * from loyalty_moves where kind = 'adjust' and deleted_at is null order by created_at desc limit 100) q));
end $$;

-- the earn % of one product or category (its window; null = follow) — its own call so the saves stay as they are
create or replace function bp_loyalty_pct(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pct int := case when a->>'pct' is null or a->>'pct' = '' then null else round((a->>'pct')::numeric)::int end; i uuid := bp_uuid_or_null(a->>'id'); n int;
begin
  if not (bp_role() = 'owner' or bp_can('settings', 'edit')) then perform bp_raise('FORBIDDEN'); end if;
  if pct is not null and pct not in (0, 25, 50, 100, 150, 200) then perform bp_raise('INVALID_NUMBER'); end if;
  if a->>'target' = 'product' then update products set loy_pct = pct, updated_at = now() where id = i and deleted_at is null;
  elsif a->>'target' = 'category' then update categories set loy_pct = pct, updated_at = now() where id = i and deleted_at is null;
  else perform bp_raise('INVALID_INPUT'); end if;
  get diagnostics n = row_count;
  if n = 0 then perform bp_raise('NOT_FOUND'); end if;
  return jsonb_build_object('id', i, 'loy_pct', pct);
end $$;

-- ============================================================================ bp_sales_create / bp_returns_create / bp_sales_void
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sales_create(jsonb)'::regprocedure);
  if position('bp_loy_pre' in d) = 0 then
    d := regexp_replace(d, 'declare r text := bp_need\\(''pos'', ''add''\\);', 'declare r text := bp_need(''pos'', ''add''); loyp jsonb := null; loyv bigint := 0; f4 bigint := 0;');
    d := replace(d, E'  tot := sub - disc;\\n', E'  -- loyalty points (0085): the points discount + gifts, never in the F4 limit\\n  f4 := disc; loyp := bp_loy_pre(a, sub - coalesce(fee_price, 0) - disc, disc);\\n  loyv := least(coalesce((loyp->>''value'')::bigint, 0), sub - disc); disc := disc + loyv;\\n  tot := sub - disc;\\n');
    d := replace(d, 'return bp_sale_json(sid, bp_see_cost());', 'perform bp_loy_post(sid, loyp, f4); return bp_sale_json(sid, bp_see_cost());');
    if position('loyp jsonb' in d) = 0 or position('bp_loy_pre(a' in d) = 0 or position('bp_loy_post(sid' in d) = 0 then raise exception 'bp_sales_create: a loyalty step was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_returns_create(jsonb)'::regprocedure);
  if position('bp_loy_ret_plan' in d) = 0 then
    d := replace(d, 'res jsonb;
begin', 'res jsonb; lpl jsonb; lap uuid := bp_uuid_or_null(a->>''loyApprovalId'');
begin');
    d := replace(d, E'  select coalesce(sum((x->>''line_total'')::bigint), 0) into tot from jsonb_array_elements(outl) x;\\n',
      E'  select coalesce(sum((x->>''line_total'')::bigint), 0) into tot from jsonb_array_elements(outl) x;\\n'
      || E'  -- loyalty points (0085): points already spent: their value comes off the refund / the balance goes under 0 / a PIN\\n'
      || E'  lpl := bp_loy_ret_plan(s, tot);\\n'
      || E'  if lpl is not null and (lpl->>''deduct'')::boolean then\\n'
      || E'    outl := bp_loy_cut(outl, (lpl->>''short_value'')::bigint);\\n'
      || E'    select coalesce(sum((x->>''line_total'')::bigint), 0) into tot from jsonb_array_elements(outl) x;\\n'
      || E'  end if;\\n'
      || E'  if lpl is not null and (lpl->>''pin'')::boolean then\\n'
      || E'    if lap is null then return bp_fail(''LOY_PIN'', jsonb_build_object(''actions'', jsonb_build_array(''loy_short''), ''short'', (lpl->>''short'')::bigint)); end if;\\n'
      || E'    perform bp_sw_rep(''{}'', array[''loy_short''], lap, rid);\\n'
      || E'  end if;\\n');
    d := replace(d, '  res := bp_adj_json(rid, bp_see_cost());
  perform bp_log(''return.create''', '  perform bp_loy_ret_post(s, rid, lpl);
  res := bp_adj_json(rid, bp_see_cost());
  perform bp_log(''return.create''');
    if position('lap uuid' in d) = 0 or position('bp_loy_ret_plan(s, tot)' in d) = 0 or position('bp_loy_ret_post(s, rid' in d) = 0 then raise exception 'bp_returns_create: a loyalty step was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_sales_void(jsonb)'::regprocedure);
  if position('bp_loy_void' in d) = 0 then
    d := regexp_replace(d, '(\\n\\s*return bp_sale_json\\(sid, bp_see_cost\\(\\)\\);\\s*\\nend)', E'\\n  perform bp_loy_void(sid);\\\\1');
    if position('bp_loy_void' in d) = 0 then raise exception 'bp_sales_void: the end was not found'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ permissions: loy_redeem, loy_adjust (shared/perms.json)
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_perms_normalize(jsonb)'::regprocedure);
  if position('''loy_adjust''' in d) = 0 then
    d := regexp_replace(d, '''bal_topup''', '''bal_topup'',''loy_adjust''');
    d := regexp_replace(d, '''prod_photo_replace''\\]', '''prod_photo_replace'',''loy_redeem'']');
    if position('''loy_adjust''' in d) = 0 or position('''loy_redeem''' in d) = 0 then raise exception 'bp_perms_normalize: the lists were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_perm_preset(text)'::regprocedure);
  if position('loy_redeem' in d) = 0 then
    d := replace(d, '"bal_see":true', '"bal_see":true,"loy_redeem":true');
    if position('loy_redeem' in d) = 0 then raise exception 'bp_perm_preset: the presets were not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_auth_approve(jsonb)'::regprocedure);
  if position('''loy_short''' in d) = 0 then
    d := replace(d, '''bal_short''', '''bal_short'',''loy_redeem'',''loy_f4'',''loy_short''');
    if position('''loy_short''' in d) = 0 then raise exception 'bp_auth_approve: the actions list was not found'; end if;
    execute d;
  end if;
end $$;
-- staff saved before this file keep their rights: loy_redeem from their preset
update staff_access sa set perms = jsonb_set(sa.perms, '{limits,loy_redeem}', to_jsonb(coalesce((case when sa.preset in ('cashier','supervisor','accountant','owner') then bp_perm_preset(sa.preset) end->'limits'->>'loy_redeem')::boolean, false)))
 where sa.perms is not null and jsonb_typeof(sa.perms->'limits') = 'object' and not (sa.perms->'limits' ? 'loy_redeem')
   and coalesce((case when sa.preset in ('cashier','supervisor','accountant','owner') then bp_perm_preset(sa.preset) end)->'limits' ? 'loy_redeem', false);

-- ============================================================================ sync: loyalty_moves + the new columns, sync_rules 33
do $$ declare d text;
begin
  d := pg_get_functiondef('bp_sync_tables()'::regprocedure);
  if position('''loyalty_moves''' in d) = 0 then
    d := regexp_replace(d, '''\\]', ''',''loyalty_moves'']');
    if position('''loyalty_moves''' in d) = 0 then raise exception 'bp_sync_tables: the list was not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''loyalty_moves''' in d) = 0 then
    d := regexp_replace(d, '(when ''sales''\\s+then array\\[[^\\]]*)\\]', '\\1,''loy'']');
    d := regexp_replace(d, '(when ''products''\\s+then array\\[[^\\]]*)\\]', '\\1,''loy_pct'']');
    d := regexp_replace(d, '(when ''categories''\\s+then array\\[[^\\]]*)\\]', '\\1,''loy_pct'']');
    d := regexp_replace(d, '(when ''customer_orders'')', 'when ''loyalty_moves''    then array[''id'',''loy_key'',''contact_id'',''kind'',''points'',''amt'',''sale_id'',''adj_id'',''ref_label'',''note'',''gift'',''device_code'',''created_by'',''created_by_name'',''created_at'',''updated_at'',''deleted_at'']
    \\1');
    if position('''loyalty_moves''' in d) = 0 or position('''loy''' in d) = 0 or position('''loy_pct''' in d) = 0 then raise exception 'bp_sync_cols: lists not found'; end if;
    execute d;
  end if;
  d := pg_get_functiondef('bp_me(jsonb)'::regprocedure);
  d := regexp_replace(d, '''sync_rules'', [0-9]+', '''sync_rules'', 33');
  execute d;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  foreach f in array array['bp_loyalty_lookup(jsonb)', 'bp_loyalty_history(jsonb)', 'bp_loyalty_adjust(jsonb)', 'bp_loyalty_report(jsonb)', 'bp_loyalty_pct(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- inside only
  foreach f in array array['bp_loy_cfg()', 'bp_loy_info(text,jsonb,timestamptz,boolean)', 'bp_loy_add(text,text,text,bigint,bigint,uuid,uuid,text,text,text,timestamptz)',
                           'bp_loy_out(text,jsonb,jsonb)', 'bp_loy_pre(jsonb,bigint,bigint)', 'bp_loy_post(uuid,jsonb,bigint)', 'bp_loy_ret_plan(sales,bigint)',
                           'bp_loy_ret_post(sales,uuid,jsonb)', 'bp_loy_void(uuid)', 'bp_loy_contact(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;

-- ============================================================================ shortcuts: Alt+P «استبدال نقاط الولاء» (fixed key)
-- >>> GENERATED by scripts/gen-shortcuts-sql.mjs from shared/shortcuts.mjs (do not edit by hand)
create or replace function bp_shortcut_defaults() returns jsonb language sql immutable set search_path = public as $$
  select '{"help":{"combo":"F1","scope":"global"},"shortcuts":{"combo":"?","scope":"global"},"search":{"combo":"Ctrl+K","scope":"global"},"switchUser":{"combo":"Ctrl+Shift+L","scope":"global"},"close":{"combo":"Esc","scope":"global"},"clockIn":{"combo":"Ctrl+Shift+I","scope":"global"},"clockOut":{"combo":"Ctrl+Shift+O","scope":"global"},"newPurchase":{"combo":"Ctrl+Shift+P","scope":"global"},"newExpense":{"combo":"Ctrl+Shift+E","scope":"global"},"newInvoice":{"combo":"F7","scope":"pos"},"productSearch":{"combo":"F2","scope":"pos"},"customer":{"combo":"F3","scope":"pos"},"discount":{"combo":"F4","scope":"pos"},"holdInvoice":{"combo":"F8","scope":"pos"},"quickReturn":{"combo":"F6","scope":"pos"},"checkout":{"combo":"F9","scope":"pos"},"cardPay":{"combo":"F10","scope":"pos"},"printLast":{"combo":"F12","scope":"pos"},"sendWhatsapp":{"combo":"Alt+W","scope":"pos"},"clearItems":{"combo":"Ctrl+Delete","scope":"pos"},"clearInvoice":{"combo":"Alt+Delete","scope":"pos"},"removeLast":{"combo":"Ctrl+Backspace","scope":"pos"},"undoClear":{"combo":"Alt+Z","scope":"pos"}}'::jsonb
$$;
create or replace function bp_shortcut_fixed() returns text[] language sql immutable set search_path = public as $$
  select array['Alt','Ctrl+F1','Ctrl+Shift+A','Ctrl+S','Ctrl+Shift+S','Alt+1','Alt+2','Alt+3','Alt+4','Ctrl+Enter','Ctrl+1','Ctrl+2','Ctrl+3','Ctrl+4','Ctrl+5','Ctrl+6','Ctrl+7','Ctrl+8','Ctrl+9','Alt+Y','Alt+N','Alt+P']::text[]
$$;
create or replace function bp_shortcut_reserved() returns text[] language sql immutable set search_path = public as $$
  select array['Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+Y','Ctrl+A','Ctrl+P','Ctrl+R','F5','F11','Alt+F4','Ctrl+W','Tab','Enter','Ctrl+Shift+W','Ctrl+Shift+Z']::text[]
$$;
-- <<< GENERATED
`;export{e as default};
