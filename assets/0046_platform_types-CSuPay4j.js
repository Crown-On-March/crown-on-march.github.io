const e=`-- 0046: every business type's full layout (shared/business-types.mjs): five more types (bakery, pharmacy, perfume,
-- barbershop, laundry), six more planned features, and an icon on each category. Only additions, so every client
-- and layout saved under 0044 stays valid. test/web/platform.test.mjs keeps these lists equal to the JS ones.

create or replace function bp_platform_types() returns text[] language sql immutable set search_path = public as $$
  select array['restaurant','coffee_shop','bakery','clothing','fruit_veg','bookstore','phone_store','supermarket','mini_market','pharmacy','perfume','salon','barbershop','tailoring','laundry']
$$;

create or replace function bp_platform_layout_check(l jsonb) returns void language plpgsql immutable set search_path = public as $$
declare feats text[] := array['orders','contacts','repairs','roster','calendar','vaults','dayclose','labels','variants','tables','kitchen','modifiers','weighing','expiry','queue','commission','loyalty','delivery','deposits','serials'];
begin
  if l is null or jsonb_typeof(l) <> 'object' or length(l::text) > 20000
     or exists (select 1 from jsonb_object_keys(l) k where k not in ('features', 'categories', 'sale_screen')) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
  if l ? 'features' and (jsonb_typeof(l->'features') <> 'object'
      or exists (select 1 from jsonb_each(l->'features') f where not (f.key = any(feats)) or jsonb_typeof(f.value) <> 'boolean')) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
  if l ? 'categories' and (jsonb_typeof(l->'categories') <> 'array' or jsonb_array_length(l->'categories') > 40
      or exists (select 1 from jsonb_array_elements(l->'categories') c
                 where jsonb_typeof(c) <> 'object' or jsonb_typeof(c->'ar') <> 'string' or jsonb_typeof(c->'en') <> 'string'
                    or length(btrim(c->>'ar')) not between 1 and 60 or length(c->>'en') > 60
                    or (c ? 'icon' and (jsonb_typeof(c->'icon') <> 'string' or length(c->>'icon') > 16))
                    or exists (select 1 from jsonb_object_keys(c) k where k not in ('ar', 'en', 'icon')))) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
  if l ? 'sale_screen' and (jsonb_typeof(l->'sale_screen') <> 'object'
      or exists (select 1 from jsonb_object_keys(l->'sale_screen') k where k not in ('view', 'photos'))
      or (l->'sale_screen' ? 'view' and coalesce(l->'sale_screen'->>'view', '') not in ('grid', 'list'))
      or (l->'sale_screen' ? 'photos' and jsonb_typeof(l->'sale_screen'->'photos') <> 'boolean')) then
    perform bp_raise('LAYOUT_INVALID');
  end if;
end $$;

`;export{e as default};
