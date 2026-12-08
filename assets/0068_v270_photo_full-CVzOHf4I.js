const e=`-- 0068: Crown On March POS 2.7 — big product photo viewer (approved previews product-photo-viewer A-C).
--   * product_photos_full: the full-size picture of a product (data URL made on the device: long side <= 2000 px,
--     <= 1 500 000 characters), shown in the big photo viewer at its actual size. The sale buttons keep the small
--     picture of product_photos (0016). The id is the product id.
--   * Not in the sync tables (bp_sync_pull pages by row count, and these rows are big): every device reads one picture
--     when its viewer opens (bp_product_photos_full) and sends one when it is saved (bp_product_photos_save_full).
--     The shop PC calls both as its device account; it checked the person's permission itself.
--   * Re-runnable.
create table if not exists product_photos_full (
  id uuid primary key,
  photo text,
  w int, h int,
  updated_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'product_photos_full_photo_ok') then
    alter table product_photos_full add constraint product_photos_full_photo_ok
      check (photo is null or (length(photo) <= 1500000 and photo ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'product_photos_full_dims_ok') then
    alter table product_photos_full add constraint product_photos_full_dims_ok
      check ((w is null or w between 1 and 20000) and (h is null or h between 1 and 20000));
  end if;
end $$;
alter table product_photos_full enable row level security;
revoke all on product_photos_full from anon, authenticated;

create or replace function bp_product_photo_full_check(p text) returns text language plpgsql immutable set search_path = public as $$
begin
  if p is null or p = '' then return null; end if;
  if length(p) > 1500000 then perform bp_raise('PHOTO_TOO_LARGE'); end if;
  if p !~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$' then perform bp_raise('PHOTO_INVALID'); end if;
  return p;
end $$;

-- {product_id} -> {product_id, photo, w, h} | null
create or replace function bp_product_photos_full(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); r product_photos_full;
begin
  perform bp_require(array['owner','staff','device']);
  if pid is null then perform bp_raise('INVALID_INPUT'); end if;
  select * into r from product_photos_full where id = pid and photo is not null;
  if r.id is null then return null; end if;
  return jsonb_build_object('product_id', r.id, 'photo', r.photo, 'w', r.w, 'h', r.h);
end $$;

-- {product_id, photo: data URL | null, w?, h?} -> {product_id, photo, w, h}
create or replace function bp_product_photos_save_full(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pid uuid := bp_uuid_or_null(a->>'product_id'); pr products; p text; ww int; hh int; r text;
begin
  r := bp_require(array['owner','staff','device']);
  if r <> 'device' then perform bp_need('products', 'edit'); end if;
  select * into pr from products where id = pid and deleted_at is null;
  if pr.id is null then perform bp_raise('NOT_FOUND'); end if;
  p := bp_product_photo_full_check(a->>'photo');
  ww := case when p is not null and jsonb_typeof(a->'w') = 'number' and (a->>'w')::numeric between 1 and 20000 then (a->>'w')::numeric::int end;
  hh := case when p is not null and jsonb_typeof(a->'h') = 'number' and (a->>'h')::numeric between 1 and 20000 then (a->>'h')::numeric::int end;
  insert into product_photos_full(id, photo, w, h, updated_by) values (pid, p, ww, hh, auth.uid())
  on conflict (id) do update set photo = excluded.photo, w = excluded.w, h = excluded.h, updated_by = excluded.updated_by, updated_at = now();
  if r <> 'device' then
    perform bp_log('product.photo', 'edit', 'product', pid::text, pr.name, jsonb_build_object('full', true, 'removed', p is null));
  end if;
  return jsonb_build_object('product_id', pid, 'photo', p, 'w', ww, 'h', hh);
end $$;

revoke all on function bp_product_photo_full_check(text) from public, anon, authenticated;
revoke all on function bp_product_photos_full(jsonb) from public, anon;
revoke all on function bp_product_photos_save_full(jsonb) from public, anon;
grant execute on function bp_product_photos_full(jsonb) to authenticated;
grant execute on function bp_product_photos_save_full(jsonb) to authenticated;
`;export{e as default};
