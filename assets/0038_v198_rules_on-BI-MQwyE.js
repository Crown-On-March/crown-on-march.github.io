const e=`-- 0038: Board Phone POS 1.9.8 — turns the approved Build 1 sale rules on for the shop (b5 name + mobile required,
-- b6 review question required, new customers saved to contacts). Applied once with the release after 0030; the owner
-- can change them in Settings › Sale screen. Kept apart from 0030 so the SQL tests start from the 1.9.7 behaviour.
-- the approved Build 1 values, once (the owner can change them in Settings › Sale screen)
insert into settings(key, value, updated_at)
values ('sales_rules', '{"edit_window_h":24,"return_days":7,"cust_name_req":true,"cust_phone_req":true,"save_contact":true,"review_ask":"required","sup_name_req":true,"sup_phone_req":true,"save_supplier":true}', now())
on conflict (key) do update set
  value = ((case when settings.value ~ '^\\s*\\{' then settings.value::jsonb else '{}'::jsonb end)
           || '{"cust_name_req":true,"cust_phone_req":true,"save_contact":true,"review_ask":"required","sup_name_req":true,"sup_phone_req":true,"save_supplier":true}'::jsonb)::text,
  updated_at = greatest(now(), settings.updated_at + interval '1 millisecond')
where not (case when settings.value ~ '^\\s*\\{' then settings.value::jsonb else '{}'::jsonb end) ? 'review_ask';


-- b2: the shop's trial started on 30/11/2026 (14 days), unless the owner already set one
update settings set
  value = ((case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end)
           || '{"trial":{"start":"2026-11-30","days":14,"remind":3,"pick":["sales","numbers","vaults"]}}'::jsonb)::text,
  updated_at = greatest(now(), updated_at + interval '1 millisecond')
where key = 'sales_rules' and not (case when value ~ '^\\s*\\{' then value::jsonb else '{}'::jsonb end) ? 'trial';
`;export{e as default};
