-- Ремонт и плановое обслуживание (ТО) техники: заявки, мастер или подрядчик, запчасти со склада, расходы, графики ТО
alter table wh.unit_events drop constraint unit_events_kind_check;
alter table wh.unit_events add constraint unit_events_kind_check
  check (kind in ('created','moved','condition','written_off','returned','cancelled','edited','repair','meter'));
alter table wh.unit_events add column repair_id uuid;
alter table wh.units add column meter numeric(14,1) check (meter >= 0);
alter table core.items add column meter_unit text check (meter_unit in ('h','km','cycles'));

create table wh.maint_plans (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null references core.items(id),
  name text not null check (length(name) between 1 and 200),
  every_days int check (every_days between 1 and 3650),
  every_meter numeric(14,1) check (every_meter > 0),
  warn_days int not null default 7 check (warn_days between 0 and 365),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  check (every_days is not null or every_meter is not null)
);
create index on wh.maint_plans (tenant_id, item_id);

create table wh.repairs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  number bigint not null,
  unit_id uuid not null references wh.units(id),
  kind text not null default 'repair' check (kind in ('repair','maintenance')),
  plan_id uuid references wh.maint_plans(id),
  status text not null default 'open' check (status in ('open','in_work','done','cancelled')),
  problem text not null check (length(problem) between 1 and 2000),
  photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,')),
  performer text check (performer in ('own','contractor')),
  master_id uuid references core.users(id),
  partner_id uuid,
  due_on date,
  under_warranty boolean not null default false,
  prev_condition text,
  started_at timestamptz,
  finished_at timestamptz,
  labor_cost bigint not null default 0 check (labor_cost >= 0),
  result text,
  result_condition text,
  meter numeric(14,1) check (meter >= 0),
  cancel_reason text,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (tenant_id, number),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id)
);
create unique index repairs_one_open on wh.repairs (unit_id) where status in ('open','in_work');
create index on wh.repairs (tenant_id, status, created_at);
create index on wh.repairs (tenant_id, partner_id) where partner_id is not null;
create index on wh.repairs (plan_id, unit_id, finished_at) where status = 'done';

create table wh.repair_parts (
  repair_id uuid not null references wh.repairs(id),
  doc_id uuid not null references wh.docs(id),
  primary key (repair_id, doc_id)
);
create index on wh.repair_parts (doc_id);
