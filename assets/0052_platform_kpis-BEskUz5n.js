const e=`-- 0052: the owner's KPIs (Admin > KPIs). Each KPI is a score out of 100 with the counts behind it (null while there is
-- nothing to measure yet), plus the numbers for the charts. Read-only: no table, nothing stored.
--   activation  trials whose person signed in / trials given (replaced ones not counted)
--   conversion  paying clients / clients whose trial is over or who pay
--   active      clients with a live trial or paying / all clients
--   approval    join requests approved / answered
--   response    join requests answered within 24 h / answered + still open after 24 h
--   readiness   platform checklist: every admin has an authenticator, support contact, own domain, Join now open,
--               at least one client
-- score = the average of the KPIs that have data.
create or replace function bp_platform_kpis(a jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare s jsonb; mfa uuid[] := '{}'; k jsonb := '[]'; chk jsonb; n int; d int; sc numeric;
begin
  perform bp_platform_require_admin();
  s := bp_platform_settings();
  if to_regclass('auth.mfa_factors') is not null then
    execute 'select coalesce(array_agg(distinct user_id), ''{}'') from auth.mfa_factors where status::text = ''verified''' into mfa;
  end if;

  -- activation
  select count(*) filter (where claimed_at is not null), count(*) into n, d
    from platform_trials where revoke_reason is distinct from 'replaced';
  k := k || jsonb_build_object('id', 'activation', 'num', n, 'den', d);
  -- conversion
  select count(*) filter (where c.status = 'active'),
         count(*) filter (where c.status = 'active' or exists (select 1 from platform_trials t where t.client_id = c.id and t.revoke_reason is distinct from 'replaced'
           and (t.expires_at <= now() or t.revoked_at is not null))
           and not exists (select 1 from platform_trials t where t.client_id = c.id and t.revoked_at is null and t.expires_at > now()))
    into n, d from platform_clients c;
  k := k || jsonb_build_object('id', 'conversion', 'num', n, 'den', d);
  -- active
  select count(*) filter (where c.status = 'active' or exists (select 1 from platform_trials t where t.client_id = c.id and t.revoked_at is null and t.expires_at > now())),
         count(*) into n, d from platform_clients c;
  k := k || jsonb_build_object('id', 'active', 'num', n, 'den', d);
  -- approval
  select count(*) filter (where status = 'approved'), count(*) filter (where status <> 'new') into n, d from platform_join_requests;
  k := k || jsonb_build_object('id', 'approval', 'num', n, 'den', d);
  -- response
  select count(*) filter (where status <> 'new' and decided_at <= created_at + interval '24 hours'),
         count(*) filter (where status <> 'new' or created_at < now() - interval '24 hours') into n, d from platform_join_requests;
  k := k || jsonb_build_object('id', 'response', 'num', n, 'den', d);
  -- readiness
  chk := jsonb_build_array(
    jsonb_build_object('id', 'mfa', 'ok', not exists (select 1 from platform_admins pa where not (pa.user_id = any(mfa)))),
    jsonb_build_object('id', 'support', 'ok', coalesce(s->>'support_phone', '') <> '' or coalesce(s->>'support_whatsapp', '') <> '' or coalesce(s->>'support_email', '') <> ''),
    jsonb_build_object('id', 'domain', 'ok', coalesce(s->>'domain', '') <> ''),
    jsonb_build_object('id', 'join', 'ok', coalesce((s->>'join_open')::boolean, true)),
    jsonb_build_object('id', 'clients', 'ok', exists (select 1 from platform_clients)));
  select count(*) filter (where (x->>'ok')::boolean), count(*) into n, d from jsonb_array_elements(chk) x;
  k := k || jsonb_build_object('id', 'readiness', 'num', n, 'den', d);

  -- each KPI's value, and the overall score
  select coalesce(jsonb_agg(x || jsonb_build_object('value', case when (x->>'den')::int > 0 then round(100.0 * (x->>'num')::int / (x->>'den')::int) end)), '[]')
    into k from jsonb_array_elements(k) x;
  select round(avg((x->>'value')::numeric)) into sc from jsonb_array_elements(k) x where x->>'value' is not null;

  return jsonb_build_object(
    'score', sc,
    'kpis', k,
    'checklist', chk,
    -- the last 8 weeks (Saturday to Friday, Riyadh), oldest first
    'weeks', (select coalesce(jsonb_agg(jsonb_build_object('start', w::date,
        'clients', (select count(*) from platform_clients c where (c.created_at at time zone 'Asia/Riyadh')::date >= w::date and (c.created_at at time zone 'Asia/Riyadh')::date < w::date + 7),
        'trials', (select count(*) from platform_trials t where t.revoke_reason is distinct from 'replaced' and (t.created_at at time zone 'Asia/Riyadh')::date >= w::date and (t.created_at at time zone 'Asia/Riyadh')::date < w::date + 7),
        'joins', (select count(*) from platform_join_requests j where (j.created_at at time zone 'Asia/Riyadh')::date >= w::date and (j.created_at at time zone 'Asia/Riyadh')::date < w::date + 7))
        order by w), '[]')
      from generate_series((now() at time zone 'Asia/Riyadh')::date - ((extract(isodow from now() at time zone 'Asia/Riyadh')::int + 1) % 7) - 49,
                           (now() at time zone 'Asia/Riyadh')::date, interval '7 days') w),
    'trials', (select jsonb_build_object(
        'live', count(*) filter (where revoked_at is null and expires_at > now() + interval '3 days'),
        'soon', count(*) filter (where revoked_at is null and expires_at > now() and expires_at <= now() + interval '3 days'),
        'ended', count(*) filter (where revoked_at is null and expires_at <= now()),
        'revoked', count(*) filter (where revoke_reason = 'revoked'))
      from platform_trials),
    'types', (select coalesce(jsonb_agg(jsonb_build_object('type', business_type, 'n', cnt_t) order by cnt_t desc, business_type), '[]')
      from (select business_type, count(*) cnt_t from platform_clients group by 1) x));
end $$;

revoke all on function bp_platform_kpis(jsonb) from public, anon;
grant execute on function bp_platform_kpis(jsonb) to authenticated;
`;export{e as default};
