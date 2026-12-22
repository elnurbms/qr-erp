-- Модуль склада. Остаток = сумма wh.moves; wh.balances и wh.batch_stock —
-- ускорители, которые меняются в той же транзакции, что и движения.
create schema if not exists wh;

create table wh.warehouses (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  location_id uuid,
  name text not null,
  kind text not null check (kind in ('store','bar','kitchen','central','van','employee','transit')),
  -- склад, с которого списываются продажи этой точки
  sales_default boolean not null default false,
  unique (tenant_id, id),
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id),
  foreign key (tenant_id, location_id) references core.locations(tenant_id, id)
);
create unique index on wh.warehouses (location_id) where sales_default;
create unique index on wh.warehouses (tenant_id, company_id) where kind = 'transit';

create table wh.item_settings (
  item_id uuid primary key references core.items(id),
  tenant_id uuid not null,
  is_alcohol boolean not null default false,
  abv numeric(5,2),
  track_batches boolean not null default false,
  track_expiry boolean not null default false
);

create table wh.recipes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null,
  valid_from timestamptz not null,
  yield_qty numeric(18,3) not null check (yield_qty > 0),
  unique (item_id, valid_from),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

create table wh.recipe_lines (
  recipe_id uuid not null references wh.recipes(id) on delete cascade,
  component_item_id uuid not null references core.items(id),
  qty_net numeric(18,3) not null check (qty_net > 0),
  qty_gross numeric(18,3) not null check (qty_gross >= qty_net),
  primary key (recipe_id, component_item_id)
);

create table wh.reasons (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  code text not null,
  name text not null,
  unique (tenant_id, code)
);

create table wh.docs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  business_unit_id uuid,
  type text not null check (type in ('receipt','write_off','transfer','transfer_receive','return_to_supplier',
                                     'surplus','opening','sale','sale_return','count_adjust')),
  number bigserial,
  doc_date timestamptz not null,
  status text not null default 'draft' check (status in ('draft','posted','cancelled','held')),
  warehouse_from uuid,
  warehouse_to uuid,
  partner_id uuid,
  reason_id uuid references wh.reasons(id),
  order_ref text,
  base_doc_id uuid references wh.docs(id),
  source text not null default 'manual' check (source in ('manual','pos','wolt','bolt','api')),
  external_id text,
  payload_hash text,
  payload jsonb,              -- исходный чек кассы, для отложенных и разбора
  created_by uuid,
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  cancelled_at timestamptz,
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id),
  foreign key (tenant_id, warehouse_from) references wh.warehouses(tenant_id, id),
  foreign key (tenant_id, warehouse_to) references wh.warehouses(tenant_id, id),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id),
  check (warehouse_from is null or warehouse_to is null or warehouse_from <> warehouse_to)
);
create unique index docs_external on wh.docs (tenant_id, source, external_id) where external_id is not null;

create table wh.doc_lines (
  id uuid primary key default gen_random_uuid(),
  doc_id uuid not null references wh.docs(id),
  tenant_id uuid not null,
  line_no int not null,
  item_id uuid not null,
  pack_id uuid,
  qty numeric(18,3) not null check (qty > 0),
  qty_base numeric(18,3) not null check (qty_base > 0),
  price bigint,              -- гяпики за единицу строки
  lot_no text,
  expires_at date,
  received_qty numeric(18,3), -- для перемещений
  return_to_stock boolean,    -- для возвратов покупателя
  unique (doc_id, line_no),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

create table wh.batches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null references core.items(id),
  partner_id uuid,
  lot_no text,
  received_at timestamptz not null,
  expires_at date,
  unit_cost numeric(18,4)
);

create table wh.moves (
  id bigserial primary key,
  tenant_id uuid not null,
  doc_id uuid not null references wh.docs(id),
  line_id uuid references wh.doc_lines(id),
  item_id uuid not null,
  warehouse_id uuid not null,
  batch_id uuid references wh.batches(id),
  qty numeric(18,3) not null check (qty <> 0),
  cost bigint not null,       -- изменение стоимости остатка, гяпики
  moved_at timestamptz not null,
  reverses bigint references wh.moves(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (tenant_id, warehouse_id) references wh.warehouses(tenant_id, id)
);
create index on wh.moves (warehouse_id, item_id, moved_at);
create index on wh.moves (doc_id);
create trigger moves_append_only before update or delete on wh.moves
  for each row execute function core.forbid_change();

create table wh.balances (
  tenant_id uuid not null,
  warehouse_id uuid not null,
  item_id uuid not null,
  qty numeric(18,3) not null default 0,
  cost bigint not null default 0,
  last_unit_cost numeric(18,4),
  primary key (warehouse_id, item_id)
);

create table wh.batch_stock (
  tenant_id uuid not null,
  warehouse_id uuid not null,
  batch_id uuid not null references wh.batches(id),
  item_id uuid not null,
  qty numeric(18,3) not null default 0,
  primary key (warehouse_id, batch_id)
);

create table wh.stock_rules (
  tenant_id uuid not null,
  warehouse_id uuid not null,
  item_id uuid not null,
  min_qty numeric(18,3),
  max_qty numeric(18,3),
  primary key (warehouse_id, item_id)
);

create table wh.counts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  warehouse_id uuid not null,
  status text not null default 'open' check (status in ('open','completed','cancelled')),
  blind boolean not null default false,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  result_doc_id uuid references wh.docs(id),
  foreign key (tenant_id, warehouse_id) references wh.warehouses(tenant_id, id)
);
create unique index one_open_count on wh.counts (warehouse_id) where status = 'open';

create table wh.count_lines (
  count_id uuid not null references wh.counts(id),
  item_id uuid not null,
  counted_qty numeric(18,3) not null check (counted_qty >= 0),
  counted_at timestamptz not null,
  primary key (count_id, item_id)
);

-- Строки продаж с неизвестным товаром: чек не теряется, строка ждёт разбора
create table wh.unmatched_sale_lines (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  doc_id uuid not null references wh.docs(id),
  product_code text not null,
  qty numeric(18,3) not null,
  problem text not null,
  created_at timestamptz not null default now()
);
