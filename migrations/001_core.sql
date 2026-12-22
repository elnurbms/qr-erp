-- Ядро QR ERP: общие справочники для всех модулей.
-- Правила (документ «QR ERP: архитектура и модули»): UUID, tenant_id + company_id
-- на деловых строках, суммы целым числом в гяпиках, количества numeric(18,3).

create extension if not exists pgcrypto;
create schema if not exists core;

create table core.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table core.companies (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  voen text,
  -- документы с датой не позже этой проводит только владелец
  closed_until timestamptz,
  unique (tenant_id, id)
);

create table core.business_units (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  unique (tenant_id, id)
);

create table core.locations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  company_id uuid not null,
  code text not null,
  name text not null,
  unique (tenant_id, code),
  unique (tenant_id, id),
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id)
);

create table core.users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  role text not null check (role in ('owner','manager','storekeeper','cashier','device')),
  unique (tenant_id, id)
);

create table core.api_tokens (
  token_hash text primary key,
  tenant_id uuid not null references core.tenants(id),
  user_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references core.users(tenant_id, id)
);

create table core.partners (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  voen text,
  kind text not null default 'supplier' check (kind in ('supplier','customer','both')),
  unique (tenant_id, id)
);

create table core.items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  code text not null,
  name text not null,
  kind text not null check (kind in ('goods','ingredient','semi','dish','service','consumable','tare','kit')),
  base_uom text not null,
  unique (tenant_id, code),
  unique (tenant_id, id)
);

create table core.item_packs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null,
  name text not null,
  factor numeric(18,3) not null check (factor > 0),
  unique (tenant_id, id),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

create table core.barcodes (
  tenant_id uuid not null,
  code text not null,
  item_id uuid not null,
  pack_id uuid,
  kind text not null default 'ean' check (kind in ('ean','internal','weight')),
  primary key (tenant_id, code),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

-- Префиксы весовых штрихкодов (EAN-13 вида PP CCCCC WWWWW K)
create table core.settings (
  tenant_id uuid not null references core.tenants(id),
  key text not null,
  value jsonb not null,
  primary key (tenant_id, key)
);

create table core.audit_log (
  id bigserial primary key,
  tenant_id uuid not null,
  module text not null,
  user_id uuid,
  action text not null,
  object_type text not null,
  object_id uuid,
  before jsonb,
  after jsonb,
  at timestamptz not null default now()
);
create index on core.audit_log (tenant_id, object_id);

create table core.webhooks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  url text not null,
  secret text not null,
  events text[] not null
);

create table core.outbox (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  module text not null,
  event text not null check (event ~ '^[a-z]+\.[a-z_]+\.[a-z_]+$'),
  payload jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

create table core.outbox_deliveries (
  outbox_id uuid not null references core.outbox(id),
  webhook_id uuid not null references core.webhooks(id),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  delivered_at timestamptz,
  last_error text,
  primary key (outbox_id, webhook_id)
);
create index on core.outbox_deliveries (next_attempt_at) where delivered_at is null;

-- Журнал аудита только дополняется
create function core.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger audit_log_append_only before update or delete on core.audit_log
  for each row execute function core.forbid_change();
