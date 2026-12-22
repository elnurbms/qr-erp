-- Выдача техники сотрудникам и на объекты с возвратом. Единица остаётся на остатке своего склада, у неё появляется держатель.
alter table wh.unit_events drop constraint unit_events_kind_check;
alter table wh.unit_events add constraint unit_events_kind_check
  check (kind in ('created','moved','condition','written_off','returned','cancelled','edited','repair','meter','issued','back','lost'));
alter table wh.unit_events add column issue_id uuid;

create table wh.sites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  name text not null check (length(name) between 1 and 200),
  address text,
  partner_id uuid,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id)
);
create unique index sites_name on wh.sites (tenant_id, lower(name));

create table wh.issues (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  number bigint not null,
  user_id uuid references core.users(id),
  site_id uuid references wh.sites(id),
  due_back date,
  note text,
  from_issue_id uuid references wh.issues(id),
  status text not null default 'open' check (status in ('open','closed')),
  issued_by uuid,
  issued_at timestamptz not null default now(),
  ack_at timestamptz,
  closed_at timestamptz,
  unique (tenant_id, number),
  check (user_id is not null or site_id is not null)
);
create index on wh.issues (tenant_id, status, issued_at);
create index on wh.issues (tenant_id, user_id) where user_id is not null;
create index on wh.issues (tenant_id, site_id) where site_id is not null;

create table wh.issue_lines (
  id bigserial primary key,
  issue_id uuid not null references wh.issues(id),
  unit_id uuid not null references wh.units(id),
  warehouse_id uuid references wh.warehouses(id),
  closed_at timestamptz,
  close_kind text check (close_kind in ('returned','transferred','lost')),
  return_condition text,
  return_note text,
  return_photo text check (return_photo is null or (length(return_photo) <= 400000 and return_photo ~ '^data:image/(jpeg|png|webp);base64,')),
  closed_by uuid,
  repair_id uuid references wh.repairs(id),
  unique (issue_id, unit_id),
  check ((closed_at is null) = (close_kind is null))
);
create unique index issue_lines_one_open on wh.issue_lines (unit_id) where closed_at is null;
