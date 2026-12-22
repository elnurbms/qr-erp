-- Цена продажи и фото товара, заказы поставщикам, оплаты контрагентам
alter table core.items add column sale_price bigint check (sale_price >= 0);
alter table core.items add column photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,'));

create table wh.purchase_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  number bigserial,
  partner_id uuid not null,
  warehouse_id uuid not null,
  status text not null default 'open' check (status in ('open','closed','cancelled')),
  expected_at date,
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id),
  foreign key (tenant_id, warehouse_id) references wh.warehouses(tenant_id, id)
);
create index on wh.purchase_orders (tenant_id, status);
create table wh.purchase_order_lines (
  order_id uuid not null references wh.purchase_orders(id),
  line_no int not null,
  item_id uuid not null references core.items(id),
  qty numeric(18,3) not null check (qty > 0),
  price bigint not null check (price >= 0),
  primary key (order_id, line_no)
);
alter table wh.docs add column purchase_order_id uuid references wh.purchase_orders(id);
create index on wh.docs (purchase_order_id) where purchase_order_id is not null;

create table core.payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  partner_id uuid not null,
  direction text not null default 'out' check (direction in ('out','in')),
  amount bigint not null check (amount > 0),
  paid_at timestamptz not null,
  method text not null default 'bank' check (method in ('bank','cash','card')),
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id),
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id)
);
create index on core.payments (tenant_id, partner_id);
