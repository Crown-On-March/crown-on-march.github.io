const e=`-- 3.4 audit (2026-12-11): database access + rate limits. Safe to run more than once.
-- 1. Helper functions that read shop data without a role check are only for other (SECURITY DEFINER) functions:
--    nobody calls them over the API, so no signed-in account (or the public) may run them directly.
revoke execute on function public.bp_ws_buyer_vat(text) from public, anon, authenticated;
revoke execute on function public.bp_prodinfo() from public, anon, authenticated;
revoke execute on function public.bp_prodnames() from public, anon, authenticated;

-- 2. A fixed search path for the 3.3 helpers (branches, loyalty, transfers)
alter function public.bp_br_staff(text) set search_path = public, pg_temp;
alter function public.bp_br_row(branches) set search_path = public, pg_temp;
alter function public.bp_loy_value(bigint, jsonb) set search_path = public, pg_temp;
alter function public.bp_loy_cut(jsonb, bigint) set search_path = public, pg_temp;
alter function public.bp_xfer_json(stock_transfers, boolean) set search_path = public, pg_temp;

-- 3. pc_seen is written by bp_pc_seen only (row rules already refuse direct access): no table rights for API roles
revoke all on table public.pc_seen from anon, authenticated;

-- 4. Phone-to-PC link code: 5 wrong codes in 10 minutes lock that account's code tries for 10 minutes
create table if not exists public.scan_link_fails (
  user_id uuid not null,
  at timestamptz not null default now()
);
create index if not exists scan_link_fails_user_at on public.scan_link_fails (user_id, at);
alter table public.scan_link_fails enable row level security;
revoke all on table public.scan_link_fails from anon, authenticated;

create or replace function public.bp_scanlink_claim(a jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare ru jsonb := bp_scanlink_rule(); c jsonb := bp_scanlink_cfg(); l scan_links; how text; st text;
        k text := nullif(regexp_replace(coalesce(a->>'code', ''), '\\D', '', 'g'), ''); dev text := left(nullif(trim(a->>'device'), ''), 64);
begin
  if not (c->>'on')::boolean then perform bp_raise('SCANLINK_OFF'); end if;
  if not (ru->>'use')::boolean then perform bp_raise('FORBIDDEN'); end if;
  perform bp_scanlink_tidy();
  if k is not null then
    if c->>'methods' = 'qr' then perform bp_raise('SCANLINK_QR_ONLY'); end if;
    delete from scan_link_fails where at < now() - interval '1 day';
    if (select count(*) from scan_link_fails where user_id = auth.uid() and at > now() - interval '10 minutes') >= 5 then
      perform bp_raise('SCANLINK_LOCKED');
    end if;
    select * into l from scan_links where status = 'open' and code = k and code_until > now() for update;
    how := 'code';
    if l.id is null then
      -- kept (no exception): the wrong try is counted
      insert into scan_link_fails (user_id) values (auth.uid());
      return bp_fail('SCANLINK_CODE');
    end if;
  elsif nullif(a->>'token', '') is not null then
    select * into l from scan_links where id = bp_uuid_or_null(a->>'id') and status = 'open' and token = a->>'token' and code_until > now() for update;
    how := 'qr';
  else
    if c->>'methods' <> 'all' then perform bp_raise('SCANLINK_QR_ONLY'); end if;
    select * into l from scan_links where id = bp_uuid_or_null(a->>'id') and status = 'open' and last_at > now() - interval '3 minutes' for update;
    how := 'list';
  end if;
  if l.id is null then perform bp_raise('SCANLINK_CODE'); end if;
  if not (ru->>'any')::boolean and l.pc_actor is distinct from auth.uid() then perform bp_raise('SCANLINK_OWN_PC'); end if;
  -- this phone's earlier link to the same PC ends (one link per phone and PC)
  update scan_links set status = 'ended', ended_at = now(), end_reason = 'replaced'
   where status in ('pending','active') and phone_user = auth.uid() and coalesce(phone_device, '') = coalesce(dev, '') and pc_user = l.pc_user
     and coalesce(pc_device, '') = coalesce(l.pc_device, '');
  st := case when how = 'list' and (c->>'approve_list')::boolean then 'pending' else 'active' end;
  update scan_links set phone_user = auth.uid(), phone_name = left(coalesce(nullif(trim(a->>'name'), ''), bp_actor_name()), 60), phone_device = dev,
         status = st, via = how, claimed_at = now(), last_at = now(), code = null, token = null
   where id = l.id returning * into l;
  return bp_scanlink_json(l);
end $$;
`;export{e as default};
