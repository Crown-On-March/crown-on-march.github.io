const e=`-- 1.9.2: the vault ledger lists two moves with the same time in the same order on the PC and on the web
-- (ties are broken by the move id on both sides; before, the order of such ties was undefined).
create or replace function bp_vaults_ledger(a jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v vaults; f text := coalesce(nullif(a->>'from', ''), bp_today()); t text; c jsonb := bp_vault_cfg(); opening bigint;
  r record; rows_ jsonb := '[]'; last jsonb; n int; bal bigint; tot jsonb; grp boolean := coalesce((a->>'group')::boolean, true);
  i int; e jsonb; ins bigint := 0; outs bigint := 0; ts bigint := 0; tr bigint := 0; te bigint := 0; tt bigint := 0; td bigint := 0; by_ text;
begin
  perform bp_require(array['owner','staff']);
  perform bp_need('vaults', 'view');
  v := bp_vault_get(a->>'vault_id');
  if not bp_vault_visible(v) then perform bp_raise('FORBIDDEN'); end if;
  t := bp_day_after(coalesce(nullif(a->>'to', ''), f));
  opening := coalesce((bp_vault_balances(f)->>(v.id::text))::bigint, 0);
  for r in
    select * from (
      select s.sold_at at, 1 g, s.sold_at o2, 'sale'::text kind, s.payment_method method, coalesce(s.device_code, 'A') || '-' || s.invoice_no label,
             s.id::text ref, (select display_name from staff_access where id = s.created_by) by_, amt.a amount, null::text note, null::text mid
        from sales s cross join lateral (select coalesce(sum(p.amount), 0)::bigint a from bp_sale_parts(s, c) p where p.vault_id = v.id and p.method <> 'move') amt
       where s.status = 'paid' and s.deleted_at is null and s.sold_at >= f and s.sold_at < t and amt.a <> 0
      union all
      select ad.issued_at, 2, ad.issued_at, case when ad.doc_type = 'CN' then 'refund' else 'debit' end, ad.method,
             ad.doc_type || '-' || ad.device_code || '-' || lpad(ad.doc_no::text, 4, '0'), ad.sale_id::text, ad.created_by_name,
             case when ad.doc_type = 'CN' then -ad.paid else ad.paid end, ad.sale_label, null
        from adjustments ad join sales s on s.id = ad.sale_id
       where ad.deleted_at is null and ad.purpose in ('return','edit') and ad.method in ('cash','card','transfer') and s.status = 'paid'
         and ad.issued_at >= f and ad.issued_at < t and coalesce(ad.paid, 0) <> 0
         and coalesce((select sv.vault_id from sale_vaults sv where sv.sale_id = ad.sale_id and sv.method = ad.method and sv.deleted_at is null
                        order by sv.amount desc limit 1), bp_vault_default(c, ad.method)) = v.id
      union all
      select ex.spent_at, 3, ex.spent_at, 'expense', ex.payment_method, coalesce(ec.name_ar, ''), ex.id::text,
             (select display_name from staff_access where id = ex.created_by), -ex.amount, ex.description, null
        from expenses ex left join expense_categories ec on ec.id = ex.category_id
       where ex.deleted_at is null and ex.spent_at >= f and ex.spent_at < t and bp_vault_default(c, ex.payment_method) = v.id
      union all
      select vm.moved_at, 4, vm.created_at::text, vm.kind, null, coalesce(vm.ref_label, ''), vm.ref_id::text, vm.created_by_name, vm.amount, vm.reason, vm.id::text
        from vault_moves vm where vm.vault_id = v.id and vm.deleted_at is null and vm.moved_at >= f and vm.moved_at < t
    ) z order by z.at, z.g, z.o2, z.mid
  loop
    n := jsonb_array_length(rows_);
    last := case when n > 0 then rows_->(n - 1) end;
    if grp and r.kind = 'sale' and last is not null and last->>'kind' = 'sale' and last->>'method' = r.method then
      by_ := last->>'by';
      if by_ is distinct from r.by_ then
        by_ := case when by_ is not null and r.by_ is not null
                    then (select string_agg(x, '، ' order by o) from (select x, min(o) o from unnest(string_to_array(by_ || '، ' || r.by_, '، ')) with ordinality u(x, o) group by x) q)
                    else coalesce(by_, r.by_) end;
      end if;
      rows_ := jsonb_set(rows_, array[(n - 1)::text], last || jsonb_build_object('amount', (last->>'amount')::bigint + r.amount,
                 'count', (last->>'count')::int + 1, 'to', r.at, 'last_label', r.label, 'by', by_));
    else
      e := jsonb_build_object('at', r.at, 'kind', r.kind, 'label', r.label, 'ref', r.ref, 'by', r.by_, 'amount', r.amount);
      if r.g <> 4 then e := e || jsonb_build_object('method', r.method); end if;
      if r.g <> 1 then e := e || jsonb_build_object('note', r.note); end if;
      if r.g = 4 then e := e || jsonb_build_object('id', r.mid); end if;
      if r.g = 1 and grp then e := e || jsonb_build_object('count', 1, 'from', r.at, 'to', r.at, 'first_label', r.label, 'last_label', r.label); end if;
      rows_ := rows_ || e;
    end if;
  end loop;
  bal := opening;
  for i in 0 .. jsonb_array_length(rows_) - 1 loop
    e := rows_->i;
    bal := bal + (e->>'amount')::bigint;
    rows_ := jsonb_set(rows_, array[i::text], e || jsonb_build_object('balance', bal));
    if (e->>'amount')::bigint > 0 then ins := ins + (e->>'amount')::bigint; else outs := outs - (e->>'amount')::bigint; end if;
    case e->>'kind'
      when 'sale' then ts := ts + (e->>'amount')::bigint;
      when 'refund' then tr := tr + (e->>'amount')::bigint;
      when 'debit' then tr := tr + (e->>'amount')::bigint;
      when 'expense' then te := te + (e->>'amount')::bigint;
      when 'transfer' then tt := tt + (e->>'amount')::bigint;
      when 'sale_move' then tt := tt + (e->>'amount')::bigint;
      when 'count_diff' then td := td + (e->>'amount')::bigint;
      else null;
    end case;
  end loop;
  tot := jsonb_build_object('in', ins, 'out', outs, 'sales', ts, 'refunds', tr, 'expenses', te, 'transfers', tt, 'diffs', td);
  return jsonb_build_object('vault', bp_vault_json(v, jsonb_build_object(v.id::text, bal)), 'from', f, 'to', to_char(t::date - 1, 'YYYY-MM-DD'),
                            'opening', opening, 'closing', bal, 'rows', rows_, 'totals', tot);
end $$;
revoke all on function bp_vaults_ledger(jsonb) from public, anon;
grant execute on function bp_vaults_ledger(jsonb) to authenticated;
`;export{e as default};
