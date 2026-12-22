-- Учёт по единицам: у каждой единицы техники, мебели, инструмента свой номер, состояние и история
alter table core.items add column track_units boolean not null default false;
alter table wh.doc_lines add column units jsonb;

create table core.counters (
  tenant_id uuid not null,
  key text not null,
  value bigint not null,
  primary key (tenant_id, key)
);

create table wh.units (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null references core.items(id),
  inv_no text not null,
  serial_no text,
  condition text not null default 'new'
    check (condition in ('new','used','needs_repair','in_repair','broken','written_off','returned','voided')),
  warehouse_id uuid references wh.warehouses(id),
  cost bigint check (cost >= 0),
  photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,')),
  note text,
  warranty_until date,
  attrs jsonb not null default '{}',
  created_doc_id uuid references wh.docs(id),
  created_at timestamptz not null default now(),
  unique (tenant_id, inv_no)
);
create unique index units_serial on wh.units (tenant_id, item_id, serial_no) where serial_no is not null and condition <> 'voided';
create index on wh.units (tenant_id, item_id, warehouse_id);

create table wh.unit_events (
  id bigserial primary key,
  tenant_id uuid not null,
  unit_id uuid not null references wh.units(id),
  at timestamptz not null default clock_timestamp(),
  kind text not null check (kind in ('created','moved','condition','written_off','returned','cancelled','edited')),
  doc_id uuid references wh.docs(id),
  from_condition text,
  to_condition text,
  from_warehouse uuid,
  to_warehouse uuid,
  reason text,
  photo text,
  user_id uuid
);
create index on wh.unit_events (unit_id, id);
create index on wh.unit_events (doc_id) where doc_id is not null;
create trigger unit_events_append_only before update or delete on wh.unit_events for each row execute function core.forbid_change();
