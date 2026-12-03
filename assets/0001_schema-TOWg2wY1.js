const e=`-- Board Phone POS cloud schema.
-- The shop PC keeps its own SQLite copy and syncs through bp_sync_push / bp_sync_pull.
-- Web/phone clients never touch tables directly: every read and write is a SECURITY DEFINER
-- function that checks the caller's role (RLS is on with no policies = no direct access).

create extension if not exists "uuid-ossp" with schema extensions;

-- ---------- helpers ----------
create or replace function bp_now_local() returns text language sql stable as
$$ select to_char(now() at time zone 'Asia/Riyadh', 'YYYY-MM-DD HH24:MI:SS') $$;
create or replace function bp_today() returns text language sql stable as
$$ select to_char(now() at time zone 'Asia/Riyadh', 'YYYY-MM-DD') $$;
create or replace function bp_add_days(d text, n int) returns text language sql immutable as
$$ select to_char(d::date + n, 'YYYY-MM-DD') $$;
-- JavaScript Math.round semantics (half rounds up toward +infinity)
create or replace function bp_jsround(x numeric) returns bigint language sql immutable as
$$ select floor(x + 0.5)::bigint $$;
create or replace function bp_raise(code text) returns void language plpgsql as
$$ begin raise exception '%', code using errcode = 'P0001'; end $$;

-- ---------- tables ----------
create table profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null,
  username text unique,
  role text not null check (role in ('owner','staff','device')),
  active boolean not null default true,
  device_code text,
  can_expenses boolean not null default true,
  created_at timestamptz not null default now()
);

create table settings (
  key text primary key, value text,
  updated_at timestamptz not null default now(),
  sync_xid xid8 not null default pg_current_xact_id()
);

create table categories (
  id uuid primary key, name_ar text not null, name_en text not null, color text,
  sort int not null default 0,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);

create table products (
  id uuid primary key, name text not null, category_id uuid references categories(id),
  barcode text, price bigint not null, cost bigint not null default 0,
  track_stock int not null default 1, stock int not null default 0,
  low_stock int not null default 3, active int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);
create index on products(barcode);
create index on products(category_id);

create table sales (
  id uuid primary key, device_code text not null default 'A', invoice_no int not null,
  customer_name text, customer_phone text,
  subtotal bigint not null, discount bigint not null default 0, total bigint not null, vat bigint not null, vat_rate numeric not null,
  cost_total bigint not null default 0,
  payment_method text not null check (payment_method in ('cash','card','transfer')),
  status text not null default 'paid' check (status in ('paid','void')),
  note text, sold_at text not null, created_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id(),
  unique (device_code, invoice_no)
);
create index on sales(sold_at);

create table sale_items (
  id uuid primary key, sale_id uuid not null references sales(id),
  product_id uuid references products(id), name text not null,
  qty int not null check (qty > 0), price bigint not null, cost bigint not null default 0, line_total bigint not null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);
create index on sale_items(sale_id);
create index on sale_items(product_id);

create table expense_categories (
  id uuid primary key, name_ar text not null, name_en text not null,
  kind text not null default 'variable' check (kind in ('fixed','variable','stock')), color text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);

create table expenses (
  id uuid primary key, category_id uuid not null references expense_categories(id),
  amount bigint not null check (amount > 0), description text,
  payment_method text not null check (payment_method in ('cash','card','transfer')),
  attachment text, spent_at text not null, created_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);
create index on expenses(spent_at);

create table stock_moves (
  id uuid primary key, product_id uuid not null references products(id),
  change int not null, reason text not null, ref_id uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  sync_xid xid8 not null default pg_current_xact_id()
);
create index on stock_moves(product_id);

create table invoice_counters (device_code text primary key, next_no int not null);
insert into invoice_counters values ('W', 1001);

create table audit_log (
  id bigserial primary key, at timestamptz not null default now(), user_id uuid,
  action text not null, detail jsonb
);

create index on settings(sync_xid);
create index on categories(sync_xid);
create index on products(sync_xid);
create index on sales(sync_xid);
create index on sale_items(sync_xid);
create index on expense_categories(sync_xid);
create index on expenses(sync_xid);
create index on stock_moves(sync_xid);

-- every row change gets the writing transaction's id (used by the commit-safe pull cursor)
create or replace function bp_touch_xid() returns trigger language plpgsql as
$$ begin new.sync_xid := pg_current_xact_id(); return new; end $$;
do $$ declare t text; begin
  foreach t in array array['settings','categories','products','sales','sale_items','expense_categories','expenses','stock_moves'] loop
    execute format('create trigger %I_xid before update on %I for each row execute function bp_touch_xid()', t, t);
  end loop;
end $$;

-- stock on the server is derived from the stock_moves ledger
create or replace function bp_stock_from_moves() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.deleted_at is null then update products set stock = stock + new.change where id = new.product_id; end if;
  elsif tg_op = 'UPDATE' then
    if old.deleted_at is null and new.deleted_at is not null then
      update products set stock = stock - old.change where id = old.product_id;
    elsif old.deleted_at is not null and new.deleted_at is null then
      update products set stock = stock + new.change where id = new.product_id;
    end if;
  end if;
  return null;
end $$;
create trigger stock_moves_apply after insert or update on stock_moves for each row execute function bp_stock_from_moves();

-- lock everything down: no direct table access for anon/authenticated
do $$ declare t text; begin
  foreach t in array array['profiles','settings','categories','products','sales','sale_items','expense_categories','expenses','stock_moves','invoice_counters','audit_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;

-- ---------- roles ----------
create or replace function bp_role() returns text language sql stable security definer set search_path = public as
$$ select role from profiles where user_id = auth.uid() and active $$;

create or replace function bp_require(roles text[]) returns text language plpgsql stable security definer set search_path = public as $$
declare r text := bp_role();
begin
  if r is null or not (r = any(roles)) then perform bp_raise('FORBIDDEN'); end if;
  return r;
end $$;

-- ---------- storage ----------
insert into storage.buckets (id, name, public) values ('attachments', 'attachments', false) on conflict do nothing;
insert into storage.buckets (id, name, public, file_size_limit) values ('releases', 'releases', true, 52428800) on conflict do nothing;

create policy "members read attachments" on storage.objects for select to authenticated
  using (bucket_id = 'attachments' and bp_role() in ('owner','staff','device'));
create policy "members upload attachments" on storage.objects for insert to authenticated
  with check (bucket_id = 'attachments' and bp_role() in ('owner','staff','device'));
`;export{e as default};
