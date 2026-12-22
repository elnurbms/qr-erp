// @bun
// src/db.ts
var {SQL } = globalThis.Bun;
function connect(url = process.env.DATABASE_URL) {
  if (!url)
    throw new Error("DATABASE_URL is not set");
  return new SQL(url, { max: 20 });
}
function inTx(sql, fn) {
  const any = sql;
  return typeof any.savepoint === "function" ? any.savepoint(fn) : any.begin(fn);
}

// migrations/001_core.sql
var _001_core_default = `-- \u042F\u0434\u0440\u043E QR ERP: \u043E\u0431\u0449\u0438\u0435 \u0441\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438 \u0434\u043B\u044F \u0432\u0441\u0435\u0445 \u043C\u043E\u0434\u0443\u043B\u0435\u0439.
-- \u041F\u0440\u0430\u0432\u0438\u043B\u0430 (\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \xABQR ERP: \u0430\u0440\u0445\u0438\u0442\u0435\u043A\u0442\u0443\u0440\u0430 \u0438 \u043C\u043E\u0434\u0443\u043B\u0438\xBB): UUID, tenant_id + company_id
-- \u043D\u0430 \u0434\u0435\u043B\u043E\u0432\u044B\u0445 \u0441\u0442\u0440\u043E\u043A\u0430\u0445, \u0441\u0443\u043C\u043C\u044B \u0446\u0435\u043B\u044B\u043C \u0447\u0438\u0441\u043B\u043E\u043C \u0432 \u0433\u044F\u043F\u0438\u043A\u0430\u0445, \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u0430 numeric(18,3).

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
  -- \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B \u0441 \u0434\u0430\u0442\u043E\u0439 \u043D\u0435 \u043F\u043E\u0437\u0436\u0435 \u044D\u0442\u043E\u0439 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446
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

-- \u041F\u0440\u0435\u0444\u0438\u043A\u0441\u044B \u0432\u0435\u0441\u043E\u0432\u044B\u0445 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u043E\u0432 (EAN-13 \u0432\u0438\u0434\u0430 PP CCCCC WWWWW K)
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
  event text not null check (event ~ '^[a-z]+\\.[a-z_]+\\.[a-z_]+$'),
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

-- \u0416\u0443\u0440\u043D\u0430\u043B \u0430\u0443\u0434\u0438\u0442\u0430 \u0442\u043E\u043B\u044C\u043A\u043E \u0434\u043E\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F
create function core.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger audit_log_append_only before update or delete on core.audit_log
  for each row execute function core.forbid_change();
`;

// migrations/002_wh.sql
var _002_wh_default = `-- \u041C\u043E\u0434\u0443\u043B\u044C \u0441\u043A\u043B\u0430\u0434\u0430. \u041E\u0441\u0442\u0430\u0442\u043E\u043A = \u0441\u0443\u043C\u043C\u0430 wh.moves; wh.balances \u0438 wh.batch_stock \u2014
-- \u0443\u0441\u043A\u043E\u0440\u0438\u0442\u0435\u043B\u0438, \u043A\u043E\u0442\u043E\u0440\u044B\u0435 \u043C\u0435\u043D\u044F\u044E\u0442\u0441\u044F \u0432 \u0442\u043E\u0439 \u0436\u0435 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438, \u0447\u0442\u043E \u0438 \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u044F.
create schema if not exists wh;

create table wh.warehouses (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  location_id uuid,
  name text not null,
  kind text not null check (kind in ('store','bar','kitchen','central','van','employee','transit')),
  -- \u0441\u043A\u043B\u0430\u0434, \u0441 \u043A\u043E\u0442\u043E\u0440\u043E\u0433\u043E \u0441\u043F\u0438\u0441\u044B\u0432\u0430\u044E\u0442\u0441\u044F \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u044D\u0442\u043E\u0439 \u0442\u043E\u0447\u043A\u0438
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
  payload jsonb,              -- \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0439 \u0447\u0435\u043A \u043A\u0430\u0441\u0441\u044B, \u0434\u043B\u044F \u043E\u0442\u043B\u043E\u0436\u0435\u043D\u043D\u044B\u0445 \u0438 \u0440\u0430\u0437\u0431\u043E\u0440\u0430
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
  price bigint,              -- \u0433\u044F\u043F\u0438\u043A\u0438 \u0437\u0430 \u0435\u0434\u0438\u043D\u0438\u0446\u0443 \u0441\u0442\u0440\u043E\u043A\u0438
  lot_no text,
  expires_at date,
  received_qty numeric(18,3), -- \u0434\u043B\u044F \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0439
  return_to_stock boolean,    -- \u0434\u043B\u044F \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u043E\u0432 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F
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
  cost bigint not null,       -- \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u0438 \u043E\u0441\u0442\u0430\u0442\u043A\u0430, \u0433\u044F\u043F\u0438\u043A\u0438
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

-- \u0421\u0442\u0440\u043E\u043A\u0438 \u043F\u0440\u043E\u0434\u0430\u0436 \u0441 \u043D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u043C \u0442\u043E\u0432\u0430\u0440\u043E\u043C: \u0447\u0435\u043A \u043D\u0435 \u0442\u0435\u0440\u044F\u0435\u0442\u0441\u044F, \u0441\u0442\u0440\u043E\u043A\u0430 \u0436\u0434\u0451\u0442 \u0440\u0430\u0437\u0431\u043E\u0440\u0430
create table wh.unmatched_sale_lines (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  doc_id uuid not null references wh.docs(id),
  product_code text not null,
  qty numeric(18,3) not null,
  problem text not null,
  created_at timestamptz not null default now()
);
`;

// migrations/003_reports.sql
var _003_reports_default = `-- \u0421\u0443\u043C\u043C\u0430 \u0441\u0442\u0440\u043E\u043A\u0438 \u0447\u0435\u043A\u0430 (\u0433\u044F\u043F\u0438\u043A\u0438, \u043F\u043E\u0441\u043B\u0435 \u0441\u043A\u0438\u0434\u043E\u043A) \u2014 \u0434\u043B\u044F \u043E\u0442\u0447\u0451\u0442\u0430 \u043E \u043C\u0430\u0440\u0436\u0435. \u0423 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430 \u2014 \u0434\u043E\u043B\u044F \u0441\u0443\u043C\u043C\u044B \u043F\u0440\u043E\u0434\u0430\u043D\u043D\u043E\u0439 \u0441\u0442\u0440\u043E\u043A\u0438.
alter table wh.doc_lines add column amount bigint check (amount >= 0);
create index on wh.docs (tenant_id, type, doc_date);
create index on wh.moves (line_id);
`;

// src/migrate.ts
var MIGRATIONS = [
  ["001_core.sql", _001_core_default],
  ["002_wh.sql", _002_wh_default],
  ["003_reports.sql", _003_reports_default]
];
async function migrate(sql) {
  await sql.unsafe(`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await sql`select name from public.schema_migrations`).map((r) => r.name));
  for (const [f, text] of MIGRATIONS) {
    if (done.has(f))
      continue;
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into public.schema_migrations (name) values (${f})`;
    });
  }
}
if (false) {}

// src/qty.ts
function toMilli(v) {
  const s = typeof v === "number" ? v.toFixed(3) : v.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s))
    throw new HttpError(400, "bad_quantity", `\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E: ${v}`);
  const neg = s.startsWith("-");
  const [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  if (f.length > 3 && /[1-9]/.test(f.slice(3)))
    throw new HttpError(400, "bad_quantity", `\u0411\u043E\u043B\u044C\u0448\u0435 \u0442\u0440\u0451\u0445 \u0437\u043D\u0430\u043A\u043E\u0432 \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u044F\u0442\u043E\u0439: ${v}`);
  const m = Number(i) * 1000 + Number((f + "000").slice(0, 3));
  if (!Number.isSafeInteger(m))
    throw new HttpError(400, "bad_quantity", `\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E: ${v}`);
  return neg ? -m : m;
}
function fromMilli(m) {
  const neg = m < 0;
  const a = Math.abs(m);
  return `${neg ? "-" : ""}${Math.floor(a / 1000)}.${String(a % 1000).padStart(3, "0")}`;
}
function mulMilli(a, b) {
  const p = BigInt(a) * BigInt(b);
  const q = p / 1000n;
  const r = p % 1000n;
  const adj = (r < 0n ? -r : r) * 2n >= 1000n ? p < 0n ? -1n : 1n : 0n;
  return Number(q + adj);
}
function mulDiv(a, num, den) {
  if (den === 0)
    throw new Error("division by zero");
  const p = BigInt(a) * BigInt(num);
  const d = BigInt(den);
  let q = p / d;
  const r = p % d;
  const twice = (r < 0n ? -r : r) * 2n;
  const dd = d < 0n ? -d : d;
  if (twice >= dd)
    q += p < 0n !== d < 0n ? -1n : 1n;
  return Number(q);
}

class HttpError extends Error {
  status;
  code;
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// src/core/auth.ts
async function hashToken(token) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(buf).toString("hex");
}
async function authenticate(sql, header) {
  const m = header?.match(/^Bearer\s+(\S+)$/);
  if (!m)
    throw new HttpError(401, "unauthorized", "\u041D\u0443\u0436\u0435\u043D \u0442\u043E\u043A\u0435\u043D");
  const rows = await sql`
    select t.tenant_id, u.id as user_id, u.role
    from core.api_tokens t join core.users u on u.id = t.user_id and u.tenant_id = t.tenant_id
    where t.token_hash = ${await hashToken(m[1])}`;
  if (!rows.length)
    throw new HttpError(401, "unauthorized", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0442\u043E\u043A\u0435\u043D");
  return { tenantId: rows[0].tenant_id, userId: rows[0].user_id, role: rows[0].role };
}
var rank = { device: 0, cashier: 1, storekeeper: 2, manager: 3, owner: 4 };
function requireRole(ctx, min) {
  if (rank[ctx.role] < rank[min])
    throw new HttpError(403, "forbidden", "\u041D\u0435\u0434\u043E\u0441\u0442\u0430\u0442\u043E\u0447\u043D\u043E \u043F\u0440\u0430\u0432");
}
function canSeeCost(ctx) {
  return rank[ctx.role] >= rank.storekeeper;
}

// src/core/events.ts
async function emit(tx, tenantId, event, payload) {
  const [row] = await tx`
    insert into core.outbox (tenant_id, module, event, payload)
    values (${tenantId}, ${event.split(".")[0]}, ${event}, ${JSON.stringify(payload)}::text::jsonb)
    returning id`;
  await tx`
    insert into core.outbox_deliveries (outbox_id, webhook_id)
    select ${row.id}, w.id from core.webhooks w
    where w.tenant_id = ${tenantId} and ${event} = any(w.events)`;
  return row.id;
}
async function audit(tx, a) {
  await tx`
    insert into core.audit_log (tenant_id, module, user_id, action, object_type, object_id, before, after)
    values (${a.tenantId}, ${a.module}, ${a.userId ?? null}, ${a.action}, ${a.objectType}, ${a.objectId ?? null},
            ${a.before === undefined ? null : JSON.stringify(a.before)}::text::jsonb,
            ${a.after === undefined ? null : JSON.stringify(a.after)}::text::jsonb)`;
}

// src/core/admin.ts
var KINDS = ["goods", "ingredient", "semi", "dish", "service", "consumable", "tare", "kit"];
var WH_KINDS = ["store", "bar", "kitchen", "central", "van", "employee"];
var isUuid = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
var str = (v, name, max = 200) => {
  if (typeof v !== "string" || !v.trim() || v.length > max)
    throw new HttpError(400, "bad_field", `\u041F\u043E\u043B\u0435 ${name} \u043E\u0431\u044F\u0437\u0430\u0442\u0435\u043B\u044C\u043D\u043E`);
  return v.trim();
};
async function own(tx, table, tenantId, id, what) {
  if (!isUuid(id))
    throw new HttpError(400, "bad_ref", `\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E: ${what}`);
  const rows = await tx.unsafe(`select id from ${table} where tenant_id = $1 and id = $2`, [tenantId, id]);
  if (!rows.length)
    throw new HttpError(400, "bad_ref", `\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E: ${what}`);
}
async function insertTenant(tx, name, ownerName, givenToken) {
  if (givenToken !== undefined && givenToken.length < 32)
    throw new Error("bootstrap token too short");
  const [t] = await tx`insert into core.tenants (name) values (${name}) returning id`;
  const [u] = await tx`insert into core.users (tenant_id, name, role) values (${t.id}, ${ownerName}, 'owner') returning id`;
  const token = givenToken ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  await tx`insert into core.api_tokens (token_hash, tenant_id, user_id) values (${await hashToken(token)}, ${t.id}, ${u.id})`;
  return { tenantId: t.id, userId: u.id, token };
}
async function bootstrapIfEmpty(sql, name, ownerName, token) {
  if (token.length < 32)
    throw new Error("bootstrap token too short");
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(4242001)`;
    const [{ n }] = await tx`select count(*)::int as n from core.tenants`;
    if (n > 0)
      return false;
    await insertTenant(tx, name, ownerName, token);
    return true;
  });
}
async function createUser(sql, ctx, b) {
  requireRole(ctx, "owner");
  if (!["owner", "manager", "storekeeper", "cashier", "device"].includes(b?.role))
    throw new HttpError(400, "bad_role", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u0440\u043E\u043B\u044C");
  return sql.begin(async (tx) => {
    const [u] = await tx`insert into core.users (tenant_id, name, role) values (${ctx.tenantId}, ${str(b.name, "name")}, ${b.role}) returning id`;
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await tx`insert into core.api_tokens (token_hash, tenant_id, user_id) values (${await hashToken(token)}, ${ctx.tenantId}, ${u.id})`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "user", objectId: u.id, after: { role: b.role } });
    return { id: u.id, token };
  });
}
async function createCompany(sql, ctx, b) {
  requireRole(ctx, "owner");
  const [c] = await sql`insert into core.companies (tenant_id, name, voen) values (${ctx.tenantId}, ${str(b?.name, "name")}, ${b.voen ?? null}) returning id`;
  return { id: c.id };
}
async function closePeriod(sql, ctx, id, b) {
  requireRole(ctx, "owner");
  const until = b?.closed_until === null ? null : new Date(b?.closed_until);
  if (until && Number.isNaN(until.getTime()))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, id, "\u044E\u0440\u043B\u0438\u0446\u043E");
    await tx`update core.companies set closed_until = ${until} where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "close_period", objectType: "company", objectId: id, after: b });
    return { id, closed_until: until };
  });
}
async function createLocation(sql, ctx, b) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, b?.company_id, "\u044E\u0440\u043B\u0438\u0446\u043E");
    const [l] = await tx`insert into core.locations (tenant_id, company_id, code, name)
                         values (${ctx.tenantId}, ${b.company_id}, ${str(b.code, "code", 50)}, ${str(b.name, "name")})
                         on conflict (tenant_id, code) do nothing returning id`;
    if (!l)
      throw new HttpError(409, "duplicate", "\u0422\u043E\u0447\u043A\u0430 \u0441 \u0442\u0430\u043A\u0438\u043C \u043A\u043E\u0434\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    return { id: l.id };
  });
}
async function createWarehouse(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (!WH_KINDS.includes(b?.kind))
    throw new HttpError(400, "bad_kind", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \u0441\u043A\u043B\u0430\u0434\u0430");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, b.company_id, "\u044E\u0440\u043B\u0438\u0446\u043E");
    if (b.location_id) {
      const [l] = await tx`select company_id from core.locations where tenant_id = ${ctx.tenantId} and id = ${b.location_id}`;
      if (!l)
        throw new HttpError(400, "bad_ref", "\u0422\u043E\u0447\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
      if (l.company_id !== b.company_id)
        throw new HttpError(400, "company_mismatch", "\u0422\u043E\u0447\u043A\u0430 \u043F\u0440\u0438\u043D\u0430\u0434\u043B\u0435\u0436\u0438\u0442 \u0434\u0440\u0443\u0433\u043E\u043C\u0443 \u044E\u0440\u043B\u0438\u0446\u0443");
    }
    if (b.sales_default && !b.location_id)
      throw new HttpError(400, "bad_field", "\u0421\u043A\u043B\u0430\u0434 \u043F\u0440\u043E\u0434\u0430\u0436 \u0434\u043E\u043B\u0436\u0435\u043D \u0431\u044B\u0442\u044C \u043F\u0440\u0438\u0432\u044F\u0437\u0430\u043D \u043A \u0442\u043E\u0447\u043A\u0435");
    const [w] = await tx`insert into wh.warehouses (tenant_id, company_id, location_id, name, kind, sales_default)
                         values (${ctx.tenantId}, ${b.company_id}, ${b.location_id ?? null}, ${str(b.name, "name")}, ${b.kind}, ${!!b.sales_default})
                         returning id`;
    return { id: w.id };
  });
}
async function createPartner(sql, ctx, b) {
  requireRole(ctx, "manager");
  const kind = b?.kind ?? "supplier";
  if (!["supplier", "customer", "both"].includes(kind))
    throw new HttpError(400, "bad_kind", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \u043A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u0430");
  const [p] = await sql`insert into core.partners (tenant_id, name, voen, kind) values (${ctx.tenantId}, ${str(b.name, "name")}, ${b.voen ?? null}, ${kind}) returning id`;
  return { id: p.id };
}
async function createItem(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (!KINDS.includes(b?.kind))
    throw new HttpError(400, "bad_kind", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \u0442\u043E\u0432\u0430\u0440\u0430");
  return inTx(sql, async (tx) => {
    const [i] = await tx`insert into core.items (tenant_id, code, name, kind, base_uom)
                         values (${ctx.tenantId}, ${str(b.code, "code", 64)}, ${str(b.name, "name")}, ${b.kind}, ${str(b.base_uom, "base_uom", 16)})
                         on conflict (tenant_id, code) do nothing returning id`;
    if (!i)
      throw new HttpError(409, "duplicate", "\u0422\u043E\u0432\u0430\u0440 \u0441 \u0442\u0430\u043A\u0438\u043C \u043A\u043E\u0434\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    await tx`insert into wh.item_settings (item_id, tenant_id, is_alcohol, abv, track_batches, track_expiry)
             values (${i.id}, ${ctx.tenantId}, ${!!b.is_alcohol}, ${b.abv ?? null}, ${!!b.track_batches}, ${!!b.track_expiry})`;
    for (const p of b.packs ?? []) {
      const f = toMilli(p.factor);
      if (f <= 0)
        throw new HttpError(400, "bad_factor", "\u041A\u043E\u044D\u0444\u0444\u0438\u0446\u0438\u0435\u043D\u0442 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438 \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      const [pk] = await tx`insert into core.item_packs (tenant_id, item_id, name, factor)
                            values (${ctx.tenantId}, ${i.id}, ${str(p.name, "pack.name")}, ${fromMilli(f)}) returning id`;
      if (p.barcode)
        await addBarcode(tx, ctx.tenantId, i.id, pk.id, p.barcode, "ean");
    }
    for (const code of b.barcodes ?? [])
      await addBarcode(tx, ctx.tenantId, i.id, null, code, "ean");
    if (b.weight_code)
      await addBarcode(tx, ctx.tenantId, i.id, null, b.weight_code, "weight");
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "item", objectId: i.id, after: b });
    const packs = await tx`select id, name, factor from core.item_packs where item_id = ${i.id} order by name`;
    return { id: i.id, packs };
  });
}
async function addBarcode(tx, tenantId, itemId, packId, code, kind) {
  const c = str(code, "barcode", 32);
  const [r] = await tx`insert into core.barcodes (tenant_id, code, item_id, pack_id, kind) values (${tenantId}, ${c}, ${itemId}, ${packId}, ${kind})
                       on conflict do nothing returning code`;
  if (!r)
    throw new HttpError(409, "duplicate_barcode", `\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434 ${c} \u0443\u0436\u0435 \u0437\u0430\u043D\u044F\u0442`);
}
async function createReason(sql, ctx, b) {
  requireRole(ctx, "manager");
  const [r] = await sql`insert into wh.reasons (tenant_id, code, name) values (${ctx.tenantId}, ${str(b?.code, "code", 50)}, ${str(b.name, "name")})
                        on conflict (tenant_id, code) do update set name = excluded.name returning id`;
  return { id: r.id };
}
async function putStockRule(sql, ctx, b) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    await own(tx, "wh.warehouses", ctx.tenantId, b?.warehouse_id, "\u0441\u043A\u043B\u0430\u0434");
    await own(tx, "core.items", ctx.tenantId, b.item_id, "\u0442\u043E\u0432\u0430\u0440");
    const min = b.min_qty == null ? null : fromMilli(toMilli(b.min_qty));
    const max = b.max_qty == null ? null : fromMilli(toMilli(b.max_qty));
    await tx`insert into wh.stock_rules (tenant_id, warehouse_id, item_id, min_qty, max_qty)
             values (${ctx.tenantId}, ${b.warehouse_id}, ${b.item_id}, ${min}, ${max})
             on conflict (warehouse_id, item_id) do update set min_qty = excluded.min_qty, max_qty = excluded.max_qty`;
    return { ok: true };
  });
}
async function putSetting(sql, ctx, key, value) {
  requireRole(ctx, "manager");
  if (key !== "weight_barcode_prefixes")
    throw new HttpError(400, "bad_key", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u043D\u0430\u0441\u0442\u0440\u043E\u0439\u043A\u0430");
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && /^2\d$/.test(v)))
    throw new HttpError(400, "bad_value", "\u041F\u0440\u0435\u0444\u0438\u043A\u0441\u044B \u0432\u0435\u0441\u043E\u0432\u044B\u0445 \u043A\u043E\u0434\u043E\u0432: \u0441\u0442\u0440\u043E\u043A\u0438 \u043E\u0442 20 \u0434\u043E 29");
  await sql`insert into core.settings (tenant_id, key, value) values (${ctx.tenantId}, ${key}, ${JSON.stringify(value)}::text::jsonb)
            on conflict (tenant_id, key) do update set value = excluded.value`;
  return { ok: true };
}
async function createWebhook(sql, ctx, b) {
  requireRole(ctx, "owner");
  let u;
  try {
    u = new URL(b?.url);
  } catch {
    throw new HttpError(400, "bad_url", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0430\u0434\u0440\u0435\u0441");
  }
  if (u.protocol !== "https:" && !(process.env.ALLOW_HTTP_WEBHOOKS === "1" && u.protocol === "http:"))
    throw new HttpError(400, "bad_url", "\u0422\u043E\u043B\u044C\u043A\u043E https");
  if (!Array.isArray(b.events) || !b.events.length || !b.events.every((e) => typeof e === "string"))
    throw new HttpError(400, "bad_events", "\u041D\u0443\u0436\u0435\u043D \u0441\u043F\u0438\u0441\u043E\u043A \u0441\u043E\u0431\u044B\u0442\u0438\u0439");
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const [w] = await sql`insert into core.webhooks (tenant_id, url, secret, events) values (${ctx.tenantId}, ${u.toString()}, ${secret}, ${b.events}) returning id`;
  return { id: w.id, secret };
}

// src/wh/ledger.ts
var UNIT_SCALE = 1e4;
var key = (w, i) => `${w}|${i}`;
async function lockBalances(tx, tenantId, pairs) {
  const uniq = [...new Map(pairs.map((p) => [key(p[0], p[1]), p])).values()].sort((a, b) => a[0] + a[1] < b[0] + b[1] ? -1 : 1);
  const out = new Map;
  for (const [w, i] of uniq) {
    await tx`insert into wh.balances (tenant_id, warehouse_id, item_id) values (${tenantId}, ${w}, ${i})
             on conflict (warehouse_id, item_id) do nothing`;
    const [b] = await tx`select qty, cost, last_unit_cost from wh.balances
                         where warehouse_id = ${w} and item_id = ${i} for update`;
    out.set(key(w, i), {
      qty: toMilli(b.qty),
      cost: Number(b.cost),
      last: b.last_unit_cost === null ? null : Math.round(Number(b.last_unit_cost) * UNIT_SCALE)
    });
  }
  return out;
}
function avgCostFor(b, q) {
  if (b.qty > 0 && b.cost >= 0) {
    if (q <= b.qty)
      return mulDiv(b.cost, q, b.qty);
    return b.cost + mulDiv(b.cost, q - b.qty, b.qty);
  }
  return b.last === null ? 0 : mulDiv(b.last, q, UNIT_SCALE * 1000);
}
function applyToBalance(b, dq, explicitCost, exactDelta) {
  const { qty: oldQty, cost: oldCost } = b;
  const newQty = oldQty + dq;
  let newCost;
  if (exactDelta !== undefined) {
    newCost = oldCost + exactDelta;
  } else if (dq > 0) {
    const inCost = explicitCost ?? avgCostFor(b, dq);
    if (oldQty < 0 && newQty > 0)
      newCost = mulDiv(inCost, newQty, dq);
    else
      newCost = oldCost + inCost;
    if (dq > 0 && inCost >= 0)
      b.last = mulDiv(inCost, UNIT_SCALE * 1000, dq);
  } else {
    const outCost = explicitCost ?? avgCostFor(b, -dq);
    newCost = oldCost - outCost;
  }
  if (newQty === 0)
    newCost = 0;
  if (newQty > 0 && newCost < 0)
    newCost = 0;
  if (newQty > 0)
    b.last = mulDiv(newCost, UNIT_SCALE * 1000, newQty);
  b.qty = newQty;
  b.cost = newCost;
  return newCost - oldCost;
}
async function allocateBatches(tx, warehouseId, itemId, q, partnerId) {
  const rows = partnerId ? await tx`select s.batch_id, s.qty, b.unit_cost from wh.batch_stock s join wh.batches b on b.id = s.batch_id
               where s.warehouse_id = ${warehouseId} and s.item_id = ${itemId} and s.qty > 0 and b.partner_id = ${partnerId}
               order by b.expires_at nulls last, b.received_at, b.id` : await tx`select s.batch_id, s.qty, b.unit_cost from wh.batch_stock s join wh.batches b on b.id = s.batch_id
               where s.warehouse_id = ${warehouseId} and s.item_id = ${itemId} and s.qty > 0
               order by b.expires_at nulls last, b.received_at, b.id`;
  const parts = [];
  let left = q;
  for (const r of rows) {
    if (left <= 0)
      break;
    const take = Math.min(left, toMilli(r.qty));
    parts.push({
      batchId: r.batch_id,
      qty: take,
      unitCost: r.unit_cost == null ? undefined : Math.round(Number(r.unit_cost) * UNIT_SCALE)
    });
    left -= take;
  }
  if (left > 0)
    parts.push({ batchId: null, qty: left });
  return parts;
}
async function applyMoves(tx, tenantId, docId, movedAt, reqs) {
  const bals = await lockBalances(tx, tenantId, reqs.map((r) => [r.warehouseId, r.itemId]));
  const before = new Map([...bals].map(([k, b]) => [k, b.qty]));
  const moves = [];
  for (const r of reqs) {
    if (r.qty === 0)
      continue;
    const b = bals.get(key(r.warehouseId, r.itemId));
    let parts;
    if (r.qty < 0 && (r.batch === "auto" || r.batch?.startsWith("partner:"))) {
      const partner = r.batch.startsWith("partner:") ? r.batch.slice(8) : null;
      parts = (await allocateBatches(tx, r.warehouseId, r.itemId, -r.qty, partner)).map((p) => ({ ...p, qty: -p.qty }));
    } else {
      parts = [{ batchId: r.batch && r.batch !== "auto" ? r.batch : null, qty: r.qty }];
    }
    const total = r.exactCostDelta ?? r.cost;
    let costLeft = total;
    for (let pi = 0;pi < parts.length; pi++) {
      const p = parts[pi];
      let partCost;
      if (r.costFromBatch && p.unitCost !== undefined && total === undefined) {
        partCost = mulDiv(p.unitCost, Math.abs(p.qty), UNIT_SCALE * 1000);
      } else if (total !== undefined) {
        partCost = pi === parts.length - 1 ? costLeft : mulDiv(total, Math.abs(p.qty), Math.abs(r.qty));
        costLeft -= partCost;
      }
      const delta = r.exactCostDelta !== undefined ? applyToBalance(b, p.qty, undefined, partCost) : applyToBalance(b, p.qty, partCost);
      if (p.batchId) {
        await tx`insert into wh.batch_stock (tenant_id, warehouse_id, batch_id, item_id, qty)
                 values (${tenantId}, ${r.warehouseId}, ${p.batchId}, ${r.itemId}, ${fromMilli(p.qty)})
                 on conflict (warehouse_id, batch_id) do update set qty = wh.batch_stock.qty + excluded.qty`;
      }
      const [m] = await tx`
        insert into wh.moves (tenant_id, doc_id, line_id, item_id, warehouse_id, batch_id, qty, cost, moved_at, reverses)
        values (${tenantId}, ${docId}, ${r.lineId ?? null}, ${r.itemId}, ${r.warehouseId}, ${p.batchId},
                ${fromMilli(p.qty)}, ${delta}, ${movedAt}, ${r.reverses ?? null})
        returning id`;
      moves.push({
        id: String(m.id),
        warehouseId: r.warehouseId,
        itemId: r.itemId,
        batchId: p.batchId,
        qty: p.qty,
        cost: delta,
        lineId: r.lineId ?? null
      });
    }
  }
  const changed = [];
  for (const [k, b] of bals) {
    const [w, i] = k.split("|");
    await tx`update wh.balances set qty = ${fromMilli(b.qty)}, cost = ${b.cost},
             last_unit_cost = ${b.last === null ? null : (b.last / UNIT_SCALE).toFixed(4)}
             where warehouse_id = ${w} and item_id = ${i}`;
    const was = before.get(k);
    if (was !== b.qty)
      changed.push({ warehouseId: w, itemId: i, before: was, after: b.qty });
  }
  await emitStockEvents(tx, tenantId, changed);
  return { moves, changed };
}
async function emitStockEvents(tx, tenantId, changed) {
  for (const c of changed) {
    const base = { warehouse_id: c.warehouseId, item_id: c.itemId, qty: fromMilli(c.after) };
    await emit(tx, tenantId, "wh.stock.changed", base);
    if (c.after < 0 && c.before >= 0)
      await emit(tx, tenantId, "wh.stock.negative", base);
    const [rule] = await tx`select min_qty from wh.stock_rules where warehouse_id = ${c.warehouseId} and item_id = ${c.itemId}`;
    if (rule?.min_qty != null) {
      const min = toMilli(rule.min_qty);
      if (c.after < min && c.before >= min)
        await emit(tx, tenantId, "wh.stock.below_min", { ...base, min_qty: rule.min_qty });
    }
  }
}
async function reverseDoc(tx, tenantId, docId, movedAt) {
  const orig = await tx`
    select m.* from wh.moves m
    where m.doc_id = ${docId} and m.reverses is null
      and not exists (select 1 from wh.moves r where r.reverses = m.id)
    order by m.id`;
  const reqs = orig.map((m) => ({
    warehouseId: m.warehouse_id,
    itemId: m.item_id,
    qty: -toMilli(m.qty),
    exactCostDelta: -Number(m.cost),
    batch: m.batch_id,
    lineId: m.line_id,
    reverses: String(m.id)
  }));
  return applyMoves(tx, tenantId, docId, movedAt, reqs);
}

// src/wh/docs.ts
var MANUAL_TYPES = ["receipt", "write_off", "transfer", "return_to_supplier", "surplus", "opening"];
var isUuid2 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
async function resolveItem(tx, tenantId, ref) {
  const rows = isUuid2(ref) ? await tx`select id, code, kind from core.items where tenant_id = ${tenantId} and id = ${ref}` : await tx`select id, code, kind from core.items where tenant_id = ${tenantId} and code = ${ref}`;
  return rows[0];
}
async function getWarehouse(tx, tenantId, id) {
  if (!isUuid2(id))
    return;
  const [w] = await tx`select id, company_id, kind from wh.warehouses where tenant_id = ${tenantId} and id = ${id}`;
  return w;
}
async function transitWarehouse(tx, tenantId, companyId) {
  await tx`insert into wh.warehouses (tenant_id, company_id, name, kind)
           values (${tenantId}, ${companyId}, '\u0412 \u043F\u0443\u0442\u0438', 'transit')
           on conflict do nothing`;
  const [w] = await tx`select id from wh.warehouses where tenant_id = ${tenantId} and company_id = ${companyId} and kind = 'transit'`;
  return w.id;
}
async function createDraft(sql, ctx, body) {
  requireRole(ctx, "storekeeper");
  if (!MANUAL_TYPES.includes(body?.type))
    throw new HttpError(400, "bad_type", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0442\u0438\u043F \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0430");
  if (!Array.isArray(body.lines) || body.lines.length === 0)
    throw new HttpError(400, "no_lines", "\u0412 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  const t = body.type;
  const needFrom = ["write_off", "transfer", "return_to_supplier"].includes(t);
  const needTo = ["receipt", "transfer", "surplus", "opening"].includes(t);
  return inTx(sql, async (tx) => {
    const from = needFrom ? await getWarehouse(tx, ctx.tenantId, body.warehouse_from) : undefined;
    const to = needTo ? await getWarehouse(tx, ctx.tenantId, body.warehouse_to) : undefined;
    if (needFrom && !from)
      throw new HttpError(400, "bad_warehouse", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u0441\u043A\u043B\u0430\u0434-\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044C");
    if (needTo && !to)
      throw new HttpError(400, "bad_warehouse", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u0441\u043A\u043B\u0430\u0434-\u043F\u043E\u043B\u0443\u0447\u0430\u0442\u0435\u043B\u044C");
    if (from?.kind === "transit" || to?.kind === "transit")
      throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \xAB\u0412 \u043F\u0443\u0442\u0438\xBB \u0441\u043B\u0443\u0436\u0435\u0431\u043D\u044B\u0439");
    if (t === "transfer" && from.id === to.id)
      throw new HttpError(400, "same_warehouse", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u0432 \u0442\u043E\u0442 \u0436\u0435 \u0441\u043A\u043B\u0430\u0434");
    if (t === "transfer" && from.company_id !== to.company_id)
      throw new HttpError(400, "cross_company", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u043C\u0435\u0436\u0434\u0443 \u044E\u0440\u043B\u0438\u0446\u0430\u043C\u0438 \u043E\u0444\u043E\u0440\u043C\u043B\u044F\u0435\u0442\u0441\u044F \u0432\u043D\u0443\u0442\u0440\u0435\u043D\u043D\u0435\u0439 \u043F\u0440\u043E\u0434\u0430\u0436\u0435\u0439 (\u044D\u0442\u0430\u043F 3)");
    let partnerId = null;
    if (t === "receipt" || t === "return_to_supplier") {
      if (!isUuid2(body.partner_id))
        throw new HttpError(400, "no_partner", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A");
      const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${body.partner_id}`;
      if (!p)
        throw new HttpError(400, "no_partner", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
      partnerId = p.id;
    }
    let reasonId = null;
    if (t === "write_off") {
      if (!body.reason)
        throw new HttpError(400, "no_reason", "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435 \u0431\u0435\u0437 \u043F\u0440\u0438\u0447\u0438\u043D\u044B \u043D\u0435 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442\u0441\u044F");
      const [r] = await tx`select id from wh.reasons where tenant_id = ${ctx.tenantId} and code = ${body.reason}`;
      if (!r)
        throw new HttpError(400, "no_reason", "\u041F\u0440\u0438\u0447\u0438\u043D\u0430 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
      reasonId = r.id;
    }
    const companyId = (from ?? to).company_id;
    const [doc] = await tx`
      insert into wh.docs (tenant_id, company_id, business_unit_id, type, doc_date, warehouse_from, warehouse_to,
                           partner_id, reason_id, order_ref, created_by)
      values (${ctx.tenantId}, ${companyId}, ${body.business_unit_id ?? null}, ${t},
              ${body.doc_date ? new Date(body.doc_date) : new Date}, ${from?.id ?? null}, ${to?.id ?? null},
              ${partnerId}, ${reasonId}, ${body.order_ref ?? null}, ${ctx.userId})
      returning id, number`;
    let n = 0;
    for (const l of body.lines) {
      const item = await resolveItem(tx, ctx.tenantId, l.item);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l.item}`);
      const qty = toMilli(l.qty);
      if (qty <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      let factor = 1000;
      if (l.pack_id) {
        const [p] = await tx`select factor from core.item_packs where tenant_id = ${ctx.tenantId} and id = ${l.pack_id} and item_id = ${item.id}`;
        if (!p)
          throw new HttpError(400, "bad_pack", "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
        factor = toMilli(p.factor);
      }
      const qtyBase = mulMilli(qty, factor);
      if (qtyBase <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0432 \u0431\u0430\u0437\u043E\u0432\u043E\u0439 \u0435\u0434\u0438\u043D\u0438\u0446\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 0,001");
      if (l.price !== undefined && (!Number.isInteger(l.price) || l.price < 0))
        throw new HttpError(400, "bad_price", "\u0426\u0435\u043D\u0430 \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432, \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      if (t === "receipt" && l.price === undefined)
        throw new HttpError(400, "no_price", "\u0412 \u043F\u0440\u0438\u0451\u043C\u043A\u0435 \u043D\u0443\u0436\u043D\u0430 \u0446\u0435\u043D\u0430 \u0437\u0430\u043A\u0443\u043F\u043A\u0438");
      await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, pack_id, qty, qty_base, price, lot_no, expires_at)
               values (${doc.id}, ${ctx.tenantId}, ${++n}, ${item.id}, ${l.pack_id ?? null}, ${fromMilli(qty)},
                       ${fromMilli(qtyBase)}, ${l.price ?? null}, ${l.lot_no ?? null}, ${l.expires_at ?? null})`;
    }
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "create",
      objectType: "doc",
      objectId: doc.id,
      after: body
    });
    return { id: doc.id, number: Number(doc.number), status: "draft" };
  });
}
async function lockDoc(tx, tenantId, id) {
  if (!isUuid2(id))
    throw new HttpError(404, "not_found", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [d] = await tx`select * from wh.docs where tenant_id = ${tenantId} and id = ${id} for update`;
  if (!d)
    throw new HttpError(404, "not_found", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return d;
}
async function checkPeriod(tx, ctx, companyId, date) {
  const [c] = await tx`select closed_until from core.companies where id = ${companyId}`;
  if (c?.closed_until && new Date(c.closed_until) >= date && ctx.role !== "owner")
    throw new HttpError(409, "period_closed", "\u041F\u0435\u0440\u0438\u043E\u0434 \u0437\u0430\u043A\u0440\u044B\u0442: \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u0437\u0430\u0434\u043D\u0438\u043C \u0447\u0438\u0441\u043B\u043E\u043C \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
}
async function postDoc(sql, ctx, id) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (!MANUAL_TYPES.includes(d.type))
      throw new HttpError(409, "wrong_type", "\u042D\u0442\u043E\u0442 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442\u0441\u044F \u0441\u0432\u043E\u0438\u043C \u043C\u0435\u0442\u043E\u0434\u043E\u043C");
    if (d.status === "posted")
      return { id, status: "posted", already: true };
    if (d.status !== "draft")
      throw new HttpError(409, "bad_status", `\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u0432 \u0441\u0442\u0430\u0442\u0443\u0441\u0435 ${d.status}`);
    if (d.type === "write_off")
      requireRole(ctx, "manager");
    await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
    const lines = await tx`select * from wh.doc_lines where doc_id = ${id} order by line_no`;
    const reqs = [];
    for (const l of lines) {
      const q = toMilli(l.qty_base);
      const lineCost = l.price === null ? undefined : mulDiv(Number(l.price), toMilli(l.qty), 1000);
      switch (d.type) {
        case "receipt": {
          const [b] = await tx`insert into wh.batches (tenant_id, item_id, partner_id, lot_no, received_at, expires_at, unit_cost)
            values (${ctx.tenantId}, ${l.item_id}, ${d.partner_id}, ${l.lot_no}, ${d.doc_date}, ${l.expires_at},
                    ${(lineCost / (q / 1000)).toFixed(4)}) returning id`;
          reqs.push({ warehouseId: d.warehouse_to, itemId: l.item_id, qty: q, cost: lineCost, batch: b.id, lineId: l.id });
          break;
        }
        case "opening":
        case "surplus":
          reqs.push({ warehouseId: d.warehouse_to, itemId: l.item_id, qty: q, cost: lineCost, batch: null, lineId: l.id });
          break;
        case "write_off":
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: "auto", lineId: l.id });
          break;
        case "return_to_supplier": {
          const [r] = await tx`
            select coalesce(sum(case when d2.type = 'receipt' then l2.qty_base else -l2.qty_base end), 0) as avail
            from wh.doc_lines l2 join wh.docs d2 on d2.id = l2.doc_id
            where d2.tenant_id = ${ctx.tenantId} and d2.partner_id = ${d.partner_id} and l2.item_id = ${l.item_id}
              and d2.status = 'posted' and d2.type in ('receipt','return_to_supplier')`;
          if (q > toMilli(r.avail))
            throw new HttpError(409, "return_exceeds_receipt", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0431\u043E\u043B\u044C\u0448\u0435, \u0447\u0435\u043C \u043F\u0440\u0438\u043D\u044F\u0442\u043E \u043E\u0442 \u044D\u0442\u043E\u0433\u043E \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430");
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: `partner:${d.partner_id}`, costFromBatch: true, lineId: l.id });
          break;
        }
        case "transfer":
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: "auto", lineId: l.id });
          break;
      }
    }
    let transit = null;
    if (d.type === "transfer") {
      transit = await transitWarehouse(tx, ctx.tenantId, d.company_id);
      await lockBalances(tx, ctx.tenantId, reqs.flatMap((r) => [[r.warehouseId, r.itemId], [transit, r.itemId]]));
    }
    const res = await applyMoves(tx, ctx.tenantId, id, d.doc_date, reqs);
    if (transit) {
      await applyMoves(tx, ctx.tenantId, id, d.doc_date, res.moves.map((m) => ({
        warehouseId: transit,
        itemId: m.itemId,
        qty: -m.qty,
        cost: -m.cost,
        batch: m.batchId,
        lineId: m.lineId
      })));
    }
    await tx`update wh.docs set status = 'posted', posted_at = now() where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "post", objectType: "doc", objectId: id });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: id, type: d.type });
    return { id, status: "posted" };
  });
}
async function cancelDoc(sql, ctx, id) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (d.status === "cancelled")
      return { id, status: "cancelled", already: true };
    if (d.type === "count_adjust")
      throw new HttpError(409, "wrong_type", "\u0418\u0442\u043E\u0433 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438 \u043D\u0435 \u043E\u0442\u043C\u0435\u043D\u044F\u0435\u0442\u0441\u044F; \u043F\u0440\u043E\u0432\u0435\u0434\u0438\u0442\u0435 \u043D\u043E\u0432\u0443\u044E \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044E");
    if (d.type === "transfer") {
      const [rcv] = await tx`select 1 from wh.docs where base_doc_id = ${id} and type = 'transfer_receive' and status = 'posted'`;
      if (rcv)
        throw new HttpError(409, "already_received", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u0443\u0436\u0435 \u043F\u0440\u0438\u043D\u044F\u0442\u043E, \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
    }
    if (d.type === "sale") {
      const [ret] = await tx`select 1 from wh.docs where base_doc_id = ${id} and type = 'sale_return' and status = 'posted'`;
      if (ret)
        throw new HttpError(409, "has_returns", "\u041F\u043E \u0447\u0435\u043A\u0443 \u0435\u0441\u0442\u044C \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u044B, \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0438\u0445");
    }
    if (d.status === "posted") {
      await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
      await reverseDoc(tx, ctx.tenantId, id, d.doc_date);
    }
    await tx`update wh.docs set status = 'cancelled', cancelled_at = now() where id = ${id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "cancel",
      objectType: "doc",
      objectId: id,
      before: { status: d.status }
    });
    await emit(tx, ctx.tenantId, "wh.doc.cancelled", { doc_id: id, type: d.type });
    return { id, status: "cancelled" };
  });
}
async function receiveTransfer(sql, ctx, id, received) {
  requireRole(ctx, "cashier");
  return sql.begin(async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (d.type !== "transfer")
      throw new HttpError(409, "wrong_type", "\u042D\u0442\u043E \u043D\u0435 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435");
    if (d.status !== "posted")
      throw new HttpError(409, "bad_status", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u043D\u0435 \u043F\u0440\u043E\u0432\u0435\u0434\u0435\u043D\u043E \u0438\u043B\u0438 \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u043E");
    const [prev] = await tx`select id from wh.docs where base_doc_id = ${id} and type = 'transfer_receive' and status = 'posted'`;
    if (prev)
      return { id: prev.id, already: true };
    const transit = await transitWarehouse(tx, ctx.tenantId, d.company_id);
    const got = new Map;
    for (const r of received ?? []) {
      const item = await resolveItem(tx, ctx.tenantId, r.item);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${r.item}`);
      const q = toMilli(r.qty);
      if (q < 0)
        throw new HttpError(400, "bad_quantity", "\u041E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E");
      got.set(item.id, (got.get(item.id) ?? 0) + q);
    }
    const inTransit = await tx`select item_id, batch_id, qty, cost, line_id from wh.moves
                               where doc_id = ${id} and warehouse_id = ${transit} and qty > 0 and reverses is null order by id`;
    const sent = new Map;
    for (const m of inTransit)
      sent.set(m.item_id, (sent.get(m.item_id) ?? 0) + toMilli(m.qty));
    for (const [item, q] of got) {
      if (!sent.has(item))
        throw new HttpError(400, "not_in_transfer", "\u042D\u0442\u043E\u0433\u043E \u0442\u043E\u0432\u0430\u0440\u0430 \u043D\u0435\u0442 \u0432 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0438");
      if (q > sent.get(item))
        throw new HttpError(409, "received_more", "\u041F\u0440\u0438\u043D\u044F\u0442\u043E \u0431\u043E\u043B\u044C\u0448\u0435, \u0447\u0435\u043C \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043E");
    }
    const [rd] = await tx`insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, warehouse_to,
                                                base_doc_id, created_by, posted_at)
                          values (${ctx.tenantId}, ${d.company_id}, 'transfer_receive', now(), 'posted', ${transit},
                                  ${d.warehouse_to}, ${id}, ${ctx.userId}, now()) returning id, doc_date`;
    const reqs = [];
    const left = new Map(got);
    let shortage = 0;
    for (const m of inTransit) {
      const q = toMilli(m.qty), c = Number(m.cost);
      const take = Math.min(q, left.get(m.item_id) ?? 0);
      left.set(m.item_id, (left.get(m.item_id) ?? 0) - take);
      const takeCost = mulDiv(c, take, q);
      if (take > 0) {
        reqs.push({ warehouseId: transit, itemId: m.item_id, qty: -take, cost: takeCost, batch: m.batch_id });
        reqs.push({ warehouseId: d.warehouse_to, itemId: m.item_id, qty: take, cost: takeCost, batch: m.batch_id });
      }
      if (q - take > 0) {
        reqs.push({ warehouseId: transit, itemId: m.item_id, qty: -(q - take), cost: c - takeCost, batch: m.batch_id });
        shortage += c - takeCost;
      }
    }
    await applyMoves(tx, ctx.tenantId, rd.id, rd.doc_date, reqs);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "receive",
      objectType: "doc",
      objectId: rd.id,
      after: { transfer_id: id, shortage_cost: shortage }
    });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: rd.id, type: "transfer_receive", shortage_cost: shortage });
    return { id: rd.id, shortage_cost: shortage };
  });
}

// src/wh/sales.ts
var STOCKED = new Set(["goods", "ingredient", "semi", "consumable", "tare"]);
var SOURCES = new Set(["pos", "wolt", "bolt", "api"]);
var MAX_DEPTH = 8;
async function stableHash(v) {
  const s = JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Buffer.from(buf).toString("hex");
}
async function explode(tx, tenantId, itemId, kind, qty, at, depth = 0, path = []) {
  if (depth > MAX_DEPTH || path.includes(itemId))
    return { problem: "recipe_cycle" };
  const [r] = await tx`select id, yield_qty from wh.recipes
                       where tenant_id = ${tenantId} and item_id = ${itemId} and valid_from <= ${at}
                       order by valid_from desc limit 1`;
  const parts = new Map;
  if (!r) {
    if (STOCKED.has(kind)) {
      parts.set(itemId, qty);
      return { parts };
    }
    if (kind === "service")
      return { parts };
    return { problem: "no_recipe" };
  }
  const yieldQ = toMilli(r.yield_qty);
  const lines = await tx`select l.component_item_id, l.qty_gross, i.kind from wh.recipe_lines l
                         join core.items i on i.id = l.component_item_id where l.recipe_id = ${r.id}
                         order by l.component_item_id`;
  for (const l of lines) {
    const need = mulDiv(qty, toMilli(l.qty_gross), yieldQ);
    if (need === 0)
      continue;
    if (l.kind === "dish" || l.kind === "kit") {
      const sub = await explode(tx, tenantId, l.component_item_id, l.kind, need, at, depth + 1, [...path, itemId]);
      if ("problem" in sub)
        return sub;
      for (const [k, v] of sub.parts)
        parts.set(k, (parts.get(k) ?? 0) + v);
    } else {
      parts.set(l.component_item_id, (parts.get(l.component_item_id) ?? 0) + need);
    }
  }
  return { parts };
}
function validateSale(b) {
  if (!b || !SOURCES.has(b.source))
    throw new HttpError(400, "bad_source", "source: pos, wolt, bolt \u0438\u043B\u0438 api");
  if (typeof b.external_id !== "string" || !b.external_id.trim() || b.external_id.length > 100)
    throw new HttpError(400, "bad_external_id", "\u041D\u0443\u0436\u0435\u043D \u043D\u043E\u043C\u0435\u0440 \u0447\u0435\u043A\u0430 \u0438\u043B\u0438 \u0437\u0430\u043A\u0430\u0437\u0430 (external_id)");
  if (typeof b.location_id !== "string")
    throw new HttpError(400, "bad_location", "\u041D\u0443\u0436\u043D\u0430 \u0442\u043E\u0447\u043A\u0430 (location_id)");
  if (!Array.isArray(b.lines) || !b.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0447\u0435\u043A\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  if (b.lines.length > 500)
    throw new HttpError(400, "too_many_lines", "\u0411\u043E\u043B\u044C\u0448\u0435 500 \u0441\u0442\u0440\u043E\u043A \u0432 \u0447\u0435\u043A\u0435");
  if (b.sold_at && Number.isNaN(Date.parse(b.sold_at)))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0432\u0440\u0435\u043C\u044F \u043F\u0440\u043E\u0434\u0430\u0436\u0438");
  for (const l of b.lines) {
    if (typeof l?.product_id !== "string")
      throw new HttpError(400, "bad_line", "\u0412 \u0441\u0442\u0440\u043E\u043A\u0435 \u043D\u0435\u0442 \u0442\u043E\u0432\u0430\u0440\u0430");
    if (toMilli(l.qty) <= 0)
      throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
    if (l.amount !== undefined && l.amount !== null && (!Number.isSafeInteger(l.amount) || l.amount < 0))
      throw new HttpError(400, "bad_amount", "\u0421\u0443\u043C\u043C\u0430 \u0441\u0442\u0440\u043E\u043A\u0438 \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432, \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  }
}
async function findSale(tx, tenantId, source, externalId) {
  const [d] = await tx`select * from wh.docs where tenant_id = ${tenantId} and type = 'sale'
                       and source = ${source} and external_id = ${externalId}`;
  return d;
}
async function recordSale(sql, ctx, body) {
  requireRole(ctx, "device");
  validateSale(body);
  const hash = await stableHash({ l: body.location_id, s: body.sold_at ?? null, lines: body.lines });
  return sql.begin(async (tx) => {
    const [loc] = await tx`select l.id, l.company_id, w.id as warehouse_id from core.locations l
                           left join wh.warehouses w on w.location_id = l.id and w.sales_default
                           where l.tenant_id = ${ctx.tenantId} and (l.code = ${body.location_id} or l.id::text = ${body.location_id})`;
    if (!loc)
      throw new HttpError(400, "bad_location", "\u0422\u043E\u0447\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    if (!loc.warehouse_id)
      throw new HttpError(422, "no_sales_warehouse", "\u0423 \u0442\u043E\u0447\u043A\u0438 \u043D\u0435 \u0432\u044B\u0431\u0440\u0430\u043D \u0441\u043A\u043B\u0430\u0434 \u0434\u043B\u044F \u043F\u0440\u043E\u0434\u0430\u0436");
    const soldAt = body.sold_at ? new Date(body.sold_at) : new Date;
    const [ins] = await tx`
      insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, source, external_id, payload_hash, created_by)
      values (${ctx.tenantId}, ${loc.company_id}, 'sale', ${soldAt}, 'draft', ${loc.warehouse_id}, ${body.source},
              ${body.external_id}, ${hash}, ${ctx.userId})
      on conflict (tenant_id, source, external_id) where external_id is not null do nothing
      returning id`;
    if (!ins) {
      const prev = await findSale(tx, ctx.tenantId, body.source, body.external_id);
      if (!prev || prev.payload_hash !== hash)
        throw new HttpError(409, "external_id_conflict", "\u0427\u0435\u043A \u0441 \u044D\u0442\u0438\u043C \u043D\u043E\u043C\u0435\u0440\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C, \u043D\u043E \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0430\u043C\u0438");
      return { id: prev.id, status: prev.status, idempotent: true };
    }
    const docId = ins.id;
    await tx`update wh.docs set payload = ${JSON.stringify(body)}::text::jsonb where id = ${docId}`;
    const [co] = await tx`select closed_until from core.companies where id = ${loc.company_id}`;
    if (co?.closed_until && new Date(co.closed_until) >= soldAt) {
      await tx`update wh.docs set status = 'held' where id = ${docId}`;
      await emit(tx, ctx.tenantId, "wh.sale.held", { doc_id: docId, external_id: body.external_id, reason: "period_closed" });
      return { id: docId, status: "held" };
    }
    const unmatched = await postSaleLines(tx, ctx, docId, loc.warehouse_id, soldAt, body);
    return { id: docId, status: "posted", unmatched };
  });
}
async function postSaleLines(tx, ctx, docId, warehouseId, soldAt, body) {
  const reqs = [];
  const unmatched = [];
  let n = 0;
  for (const l of body.lines) {
    const qty = toMilli(l.qty);
    const item = await resolveItem(tx, ctx.tenantId, l.product_id);
    if (!item) {
      unmatched.push({ code: l.product_id, qty, problem: "unknown_product" });
      continue;
    }
    const [line] = await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, qty, qty_base, amount)
                              values (${docId}, ${ctx.tenantId}, ${++n}, ${item.id}, ${fromMilli(qty)}, ${fromMilli(qty)}, ${l.amount ?? null})
                              returning id`;
    const parts = new Map;
    const pieces = [{ item, qty }];
    for (const m of l.modifiers ?? []) {
      const mi = await resolveItem(tx, ctx.tenantId, m);
      if (!mi) {
        unmatched.push({ code: m, qty, problem: "unknown_modifier" });
        continue;
      }
      pieces.push({ item: mi, qty });
    }
    for (const p of pieces) {
      const r = await explode(tx, ctx.tenantId, p.item.id, p.item.kind, p.qty, soldAt);
      if ("problem" in r) {
        unmatched.push({ code: p.item.code, qty: p.qty, problem: r.problem });
        continue;
      }
      for (const [k, v] of r.parts)
        parts.set(k, (parts.get(k) ?? 0) + v);
    }
    for (const [itemId, q] of parts)
      reqs.push({ warehouseId, itemId, qty: -q, batch: "auto", lineId: line.id });
  }
  for (const u of unmatched)
    await tx`insert into wh.unmatched_sale_lines (tenant_id, doc_id, product_code, qty, problem)
               values (${ctx.tenantId}, ${docId}, ${u.code}, ${fromMilli(u.qty)}, ${u.problem})`;
  if (unmatched.length)
    await emit(tx, ctx.tenantId, "wh.sale.unmatched", { doc_id: docId, external_id: body.external_id, lines: unmatched.length });
  await applyMoves(tx, ctx.tenantId, docId, soldAt, reqs);
  await tx`update wh.docs set status = 'posted', posted_at = now() where id = ${docId}`;
  await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: docId, type: "sale", external_id: body.external_id });
  return unmatched.length;
}
async function postHeldSale(sql, ctx, source, externalId) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const d0 = await findSale(tx, ctx.tenantId, source, externalId);
    if (!d0)
      throw new HttpError(404, "not_found", "\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [d] = await tx`select * from wh.docs where id = ${d0.id} for update`;
    if (d.status === "posted")
      return { id: d.id, status: "posted", already: true };
    if (d.status !== "held")
      throw new HttpError(409, "bad_status", "\u0427\u0435\u043A \u043D\u0435 \u043E\u0442\u043B\u043E\u0436\u0435\u043D");
    await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
    const unmatched = await postSaleLines(tx, ctx, d.id, d.warehouse_from, new Date(d.doc_date), d.payload);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "post_held", objectType: "doc", objectId: d.id });
    return { id: d.id, status: "posted", unmatched };
  });
}
async function cancelSale(sql, ctx, source, externalId) {
  requireRole(ctx, "cashier");
  return sql.begin(async (tx) => {
    const d0 = await findSale(tx, ctx.tenantId, source, externalId);
    if (!d0)
      throw new HttpError(404, "not_found", "\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [d] = await tx`select * from wh.docs where id = ${d0.id} for update`;
    if (d.status === "cancelled")
      return { id: d.id, status: "cancelled", already: true };
    const [ret] = await tx`select 1 from wh.docs where base_doc_id = ${d.id} and type = 'sale_return' and status = 'posted'`;
    if (ret)
      throw new HttpError(409, "has_returns", "\u041F\u043E \u0447\u0435\u043A\u0443 \u0435\u0441\u0442\u044C \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u044B, \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0438\u0445");
    if (d.status === "posted") {
      await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
      await reverseDoc(tx, ctx.tenantId, d.id, d.doc_date);
    }
    await tx`update wh.docs set status = 'cancelled', cancelled_at = now() where id = ${d.id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "cancel_sale",
      objectType: "doc",
      objectId: d.id,
      before: { status: d.status }
    });
    await emit(tx, ctx.tenantId, "wh.doc.cancelled", { doc_id: d.id, type: "sale", external_id: externalId });
    return { id: d.id, status: "cancelled" };
  });
}
async function returnSale(sql, ctx, source, saleExternalId, body) {
  requireRole(ctx, "cashier");
  if (typeof body?.external_id !== "string" || !body.external_id)
    throw new HttpError(400, "bad_external_id", "\u041D\u0443\u0436\u0435\u043D \u043D\u043E\u043C\u0435\u0440 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430");
  if (!Array.isArray(body.lines) || !body.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  const hash = await stableHash({ sale: saleExternalId, lines: body.lines });
  return sql.begin(async (tx) => {
    const s0 = await findSale(tx, ctx.tenantId, source, saleExternalId);
    if (!s0)
      throw new HttpError(404, "not_found", "\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [sale] = await tx`select * from wh.docs where id = ${s0.id} for update`;
    if (sale.status !== "posted")
      throw new HttpError(409, "bad_status", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0432\u043E\u0437\u043C\u043E\u0436\u0435\u043D \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043E \u043F\u0440\u043E\u0432\u0435\u0434\u0451\u043D\u043D\u043E\u043C\u0443 \u0447\u0435\u043A\u0443");
    const [ins] = await tx`
      insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_to, base_doc_id, source, external_id,
                           payload_hash, created_by, posted_at)
      values (${ctx.tenantId}, ${sale.company_id}, 'sale_return', now(), 'posted', ${sale.warehouse_from}, ${sale.id},
              ${source}, ${"ret:" + body.external_id}, ${hash}, ${ctx.userId}, now())
      on conflict (tenant_id, source, external_id) where external_id is not null do nothing
      returning id, doc_date`;
    if (!ins) {
      const [prev] = await tx`select id, payload_hash from wh.docs where tenant_id = ${ctx.tenantId} and source = ${source}
                              and external_id = ${"ret:" + body.external_id}`;
      if (prev.payload_hash !== hash)
        throw new HttpError(409, "external_id_conflict", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0441 \u044D\u0442\u0438\u043C \u043D\u043E\u043C\u0435\u0440\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0430\u043C\u0438");
      return { id: prev.id, idempotent: true };
    }
    const reqs = [];
    let n = 0;
    for (const rl of body.lines) {
      const item = await resolveItem(tx, ctx.tenantId, rl.product_id);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${rl.product_id}`);
      let want = toMilli(rl.qty);
      if (want <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      const saleLines = await tx`select id, qty, amount from wh.doc_lines where doc_id = ${sale.id} and item_id = ${item.id} order by line_no`;
      const [already] = await tx`
        select coalesce(sum(l.qty), 0) as q from wh.doc_lines l join wh.docs d on d.id = l.doc_id
        where d.base_doc_id = ${sale.id} and d.type = 'sale_return' and d.status = 'posted' and l.item_id = ${item.id}`;
      const sold = saleLines.reduce((a, l) => a + toMilli(l.qty), 0);
      if (want > sold - toMilli(already.q))
        throw new HttpError(409, "return_exceeds_sale", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0431\u043E\u043B\u044C\u0448\u0435 \u043F\u0440\u043E\u0434\u0430\u043D\u043D\u043E\u0433\u043E");
      const [rline] = await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, qty, qty_base, return_to_stock)
                               values (${ins.id}, ${ctx.tenantId}, ${++n}, ${item.id}, ${fromMilli(want)}, ${fromMilli(want)},
                                       ${rl.to_stock !== false}) returning id`;
      let skip = toMilli(already.q);
      let amount = 0;
      for (const sl of saleLines) {
        if (want <= 0)
          break;
        const lq = toMilli(sl.qty);
        const before = Math.min(lq, skip);
        skip = Math.max(0, skip - lq);
        const take = Math.min(lq - before, want);
        if (take <= 0)
          continue;
        want -= take;
        if (sl.amount === null)
          amount = null;
        else if (amount !== null)
          amount += mulDiv(Number(sl.amount), before + take, lq) - mulDiv(Number(sl.amount), before, lq);
        const ms = await tx`select item_id, warehouse_id, batch_id, qty, cost from wh.moves
                            where doc_id = ${sale.id} and line_id = ${sl.id} and reverses is null order by id`;
        for (const m of ms) {
          const oq = -toMilli(m.qty), oc = -Number(m.cost);
          const back = mulDiv(oq, before + take, lq) - mulDiv(oq, before, lq);
          const cost = mulDiv(oc, before + take, lq) - mulDiv(oc, before, lq);
          if (back === 0)
            continue;
          reqs.push({ warehouseId: m.warehouse_id, itemId: m.item_id, qty: back, cost, batch: m.batch_id, lineId: rline.id });
          if (rl.to_stock === false)
            reqs.push({ warehouseId: m.warehouse_id, itemId: m.item_id, qty: -back, cost, batch: m.batch_id, lineId: rline.id });
        }
      }
      if (amount !== null)
        await tx`update wh.doc_lines set amount = ${amount} where id = ${rline.id}`;
    }
    await applyMoves(tx, ctx.tenantId, ins.id, ins.doc_date, reqs);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "return",
      objectType: "doc",
      objectId: ins.id,
      after: body
    });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: ins.id, type: "sale_return", sale_id: sale.id });
    return { id: ins.id, status: "posted" };
  });
}

// src/wh/counts.ts
var isUuid3 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
async function startCount(sql, ctx, body) {
  requireRole(ctx, "storekeeper");
  return sql.begin(async (tx) => {
    const w = await getWarehouse(tx, ctx.tenantId, body?.warehouse_id);
    if (!w || w.kind === "transit")
      throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [c] = await tx`insert into wh.counts (tenant_id, warehouse_id, blind) values (${ctx.tenantId}, ${w.id}, ${!!body.blind})
                         on conflict do nothing returning id`;
    if (!c)
      throw new HttpError(409, "count_open", "\u041D\u0430 \u044D\u0442\u043E\u043C \u0441\u043A\u043B\u0430\u0434\u0435 \u0443\u0436\u0435 \u0438\u0434\u0451\u0442 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F");
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "start", objectType: "count", objectId: c.id });
    return { id: c.id, status: "open" };
  });
}
async function lockCount(tx, tenantId, id) {
  if (!isUuid3(id))
    throw new HttpError(404, "not_found", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [c] = await tx`select * from wh.counts where tenant_id = ${tenantId} and id = ${id} for update`;
  if (!c)
    throw new HttpError(404, "not_found", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return c;
}
async function putCountLines(sql, ctx, id, lines) {
  requireRole(ctx, "cashier");
  if (!Array.isArray(lines) || !lines.length)
    throw new HttpError(400, "no_lines", "\u041D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A \u043F\u043E\u0434\u0441\u0447\u0451\u0442\u0430");
  return sql.begin(async (tx) => {
    const c = await lockCount(tx, ctx.tenantId, id);
    if (c.status !== "open")
      throw new HttpError(409, "bad_status", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    for (const l of lines) {
      const item = await resolveItem(tx, ctx.tenantId, l.item);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l.item}`);
      const q = toMilli(l.counted_qty);
      if (q < 0)
        throw new HttpError(400, "bad_quantity", "\u041F\u043E\u0434\u0441\u0447\u0451\u0442 \u043D\u0435 \u043C\u043E\u0436\u0435\u0442 \u0431\u044B\u0442\u044C \u043E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u044B\u043C");
      const at = l.counted_at ? new Date(l.counted_at) : new Date;
      if (Number.isNaN(at.getTime()))
        throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0432\u0440\u0435\u043C\u044F \u043F\u043E\u0434\u0441\u0447\u0451\u0442\u0430");
      await tx`insert into wh.count_lines (count_id, item_id, counted_qty, counted_at)
               values (${id}, ${item.id}, ${fromMilli(q)}, ${at})
               on conflict (count_id, item_id) do update set counted_qty = excluded.counted_qty, counted_at = excluded.counted_at`;
    }
    return { id, lines: lines.length };
  });
}
async function bookQty(tx, warehouseId, itemId, at) {
  const [r] = await tx`select coalesce(sum(qty), 0) as q from wh.moves
                       where warehouse_id = ${warehouseId} and item_id = ${itemId} and moved_at <= ${at}`;
  return toMilli(r.q);
}
async function getCount(sql, ctx, id) {
  requireRole(ctx, "cashier");
  const c = await sql.begin((tx) => lockCount(tx, ctx.tenantId, id));
  const lines = await sql`select l.item_id, i.code, l.counted_qty, l.counted_at from wh.count_lines l
                          join core.items i on i.id = l.item_id where l.count_id = ${id} order by i.code`;
  const showBook = !c.blind || canSeeCost(ctx);
  const out = [];
  for (const l of lines) {
    const row = { item_id: l.item_id, code: l.code, counted_qty: l.counted_qty };
    if (showBook)
      row.book_qty = fromMilli(await bookQty(sql, c.warehouse_id, l.item_id, new Date(l.counted_at)));
    out.push(row);
  }
  return { id, status: c.status, blind: c.blind, lines: out };
}
async function completeCount(sql, ctx, id) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const c = await lockCount(tx, ctx.tenantId, id);
    if (c.status === "completed")
      return { id, status: "completed", already: true, doc_id: c.result_doc_id };
    if (c.status !== "open")
      throw new HttpError(409, "bad_status", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430");
    const [w] = await tx`select company_id from wh.warehouses where id = ${c.warehouse_id}`;
    const lines = await tx`select item_id, counted_qty, counted_at from wh.count_lines where count_id = ${id} order by item_id`;
    const [doc] = await tx`insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, warehouse_to, created_by, posted_at)
                           values (${ctx.tenantId}, ${w.company_id}, 'count_adjust', now(), 'posted', ${c.warehouse_id},
                                   ${null}, ${ctx.userId}, now()) returning id`;
    let surplus = 0, shortage = 0;
    for (const l of lines) {
      const at = new Date(l.counted_at);
      const diff = toMilli(l.counted_qty) - await bookQty(tx, c.warehouse_id, l.item_id, at);
      if (diff === 0)
        continue;
      const req = { warehouseId: c.warehouse_id, itemId: l.item_id, qty: diff, batch: diff < 0 ? "auto" : null };
      const r = await applyMoves(tx, ctx.tenantId, doc.id, at, [req]);
      for (const m of r.moves)
        m.cost >= 0 ? surplus += m.cost : shortage -= m.cost;
    }
    await tx`update wh.counts set status = 'completed', completed_at = now(), result_doc_id = ${doc.id} where id = ${id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "complete",
      objectType: "count",
      objectId: id,
      after: { surplus_cost: surplus, shortage_cost: shortage }
    });
    await emit(tx, ctx.tenantId, "wh.count.completed", { count_id: id, doc_id: doc.id, surplus_cost: surplus, shortage_cost: shortage });
    return { id, status: "completed", doc_id: doc.id, surplus_cost: surplus, shortage_cost: shortage };
  });
}

// src/wh/catalog.ts
async function reaches(tx, tenantId, start, target) {
  const seen = new Set;
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === target)
      return true;
    if (seen.has(cur))
      continue;
    seen.add(cur);
    const next = await tx`select distinct l.component_item_id from wh.recipes r join wh.recipe_lines l on l.recipe_id = r.id
                          where r.tenant_id = ${tenantId} and r.item_id = ${cur}`;
    for (const n of next)
      stack.push(n.component_item_id);
  }
  return false;
}
async function putRecipe(sql, ctx, itemRef, body) {
  requireRole(ctx, "manager");
  const yieldQ = toMilli(body?.yield_qty ?? 0);
  if (yieldQ <= 0)
    throw new HttpError(400, "bad_yield", "\u0412\u044B\u0445\u043E\u0434 \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u044B \u0434\u043E\u043B\u0436\u0435\u043D \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  const from = new Date(body.valid_from);
  if (Number.isNaN(from.getTime()))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430 \u043D\u0430\u0447\u0430\u043B\u0430");
  if (!Array.isArray(body.lines) || !body.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u0435 \u043D\u0435\u0442 \u0441\u043E\u0441\u0442\u0430\u0432\u0430");
  return inTx(sql, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${"recipes:" + ctx.tenantId}))`;
    const item = await resolveItem(tx, ctx.tenantId, itemRef);
    if (!item)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const comps = [];
    for (const l of body.lines) {
      const c = await resolveItem(tx, ctx.tenantId, l.item);
      if (!c)
        throw new HttpError(400, "unknown_item", `\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l.item}`);
      if (c.id === item.id)
        throw new HttpError(400, "recipe_cycle", "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u0430 \u043D\u0435 \u043C\u043E\u0436\u0435\u0442 \u0441\u043E\u0434\u0435\u0440\u0436\u0430\u0442\u044C \u0441\u0430\u043C\u0443 \u0441\u0435\u0431\u044F");
      if (await reaches(tx, ctx.tenantId, c.id, item.id))
        throw new HttpError(400, "recipe_cycle", `\u0426\u0438\u043A\u043B: ${c.code} \u0443\u0436\u0435 \u0441\u043E\u0434\u0435\u0440\u0436\u0438\u0442 ${item.code}`);
      const net = toMilli(l.qty_net), gross = toMilli(l.qty_gross ?? l.qty_net);
      if (net <= 0 || gross < net)
        throw new HttpError(400, "bad_quantity", "\u041D\u0435\u0442\u0442\u043E > 0 \u0438 \u0431\u0440\u0443\u0442\u0442\u043E \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0435\u0442\u0442\u043E");
      if (comps.some((x) => x.id === c.id))
        throw new HttpError(400, "duplicate_component", `\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442 \u0434\u0432\u0430\u0436\u0434\u044B: ${c.code}`);
      comps.push({ id: c.id, net, gross });
    }
    const [r] = await tx`insert into wh.recipes (tenant_id, item_id, valid_from, yield_qty)
                         values (${ctx.tenantId}, ${item.id}, ${from}, ${fromMilli(yieldQ)})
                         on conflict (item_id, valid_from) do update set yield_qty = excluded.yield_qty returning id`;
    await tx`delete from wh.recipe_lines where recipe_id = ${r.id}`;
    for (const c of comps)
      await tx`insert into wh.recipe_lines (recipe_id, component_item_id, qty_net, qty_gross)
               values (${r.id}, ${c.id}, ${fromMilli(c.net)}, ${fromMilli(c.gross)})`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "put_recipe",
      objectType: "item",
      objectId: item.id,
      after: body
    });
    return { recipe_id: r.id };
  });
}
async function getStock(sql, ctx, q) {
  requireRole(ctx, "device");
  const wid = q.get("warehouse_id");
  const at = q.get("at");
  const showCost = canSeeCost(ctx);
  if (wid && !await getWarehouse(sql, ctx.tenantId, wid))
    throw new HttpError(404, "not_found", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  let itemId = null;
  if (q.get("item")) {
    const it = await resolveItem(sql, ctx.tenantId, q.get("item"));
    if (!it)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    itemId = it.id;
  }
  if (at) {
    const t = new Date(at);
    if (Number.isNaN(t.getTime()))
      throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430");
    const rows = await sql`
      select m.warehouse_id, m.item_id, i.code, sum(m.qty) as qty, sum(m.cost) as cost
      from wh.moves m join core.items i on i.id = m.item_id
      where m.tenant_id = ${ctx.tenantId} and m.moved_at <= ${t}
        and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid) and (${itemId}::uuid is null or m.item_id = ${itemId}::uuid)
      group by 1, 2, 3 order by 3`;
    return rows.map((r) => ({
      warehouse_id: r.warehouse_id,
      item_id: r.item_id,
      code: r.code,
      qty: r.qty,
      ...showCost ? { cost: Number(r.cost) } : {}
    }));
  }
  const rows = await sql`
    select b.warehouse_id, b.item_id, i.code, b.qty, b.cost
    from wh.balances b join core.items i on i.id = b.item_id
    where b.tenant_id = ${ctx.tenantId}
      and (${wid}::uuid is null or b.warehouse_id = ${wid}::uuid) and (${itemId}::uuid is null or b.item_id = ${itemId}::uuid)
      and (b.qty <> 0 or ${q.get("changed_since")}::timestamptz is not null)
      and (${q.get("changed_since")}::timestamptz is null or exists (
            select 1 from wh.moves m where m.warehouse_id = b.warehouse_id and m.item_id = b.item_id
              and m.created_at > ${q.get("changed_since")}::timestamptz))
    order by i.code`;
  return rows.map((r) => ({
    warehouse_id: r.warehouse_id,
    item_id: r.item_id,
    code: r.code,
    qty: r.qty,
    ...showCost ? { cost: Number(r.cost) } : {}
  }));
}
function ean13ok(code) {
  if (!/^\d{13}$/.test(code))
    return false;
  const d = code.split("").map(Number);
  const sum = d.slice(0, 12).reduce((a, x, i) => a + x * (i % 2 ? 3 : 1), 0);
  return (10 - sum % 10) % 10 === d[12];
}
async function lookupBarcode(sql, ctx, code) {
  requireRole(ctx, "device");
  const [exact] = await sql`select b.item_id, i.code, b.pack_id, b.kind from core.barcodes b join core.items i on i.id = b.item_id
                            where b.tenant_id = ${ctx.tenantId} and b.code = ${code}`;
  if (exact)
    return { item_id: exact.item_id, code: exact.code, pack_id: exact.pack_id, qty: null };
  const [s] = await sql`select value from core.settings where tenant_id = ${ctx.tenantId} and key = 'weight_barcode_prefixes'`;
  const prefixes = s?.value ?? [];
  if (ean13ok(code) && prefixes.includes(code.slice(0, 2))) {
    const [w] = await sql`select b.item_id, i.code from core.barcodes b join core.items i on i.id = b.item_id
                          where b.tenant_id = ${ctx.tenantId} and b.kind = 'weight' and b.code = ${code.slice(0, 7)}`;
    if (w)
      return { item_id: w.item_id, code: w.code, pack_id: null, qty: fromMilli(Number(code.slice(7, 12))) };
  }
  throw new HttpError(404, "not_found", "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
}
async function turnover(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const w = await getWarehouse(sql, ctx.tenantId, q.get("warehouse_id"));
  if (!w)
    throw new HttpError(400, "bad_warehouse", "\u041D\u0443\u0436\u0435\u043D \u0441\u043A\u043B\u0430\u0434");
  const from = new Date(q.get("from") ?? ""), to = new Date(q.get("to") ?? "");
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to)
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043F\u0435\u0440\u0438\u043E\u0434");
  const rows = await sql`
    select i.code,
      coalesce(sum(m.qty) filter (where m.moved_at < ${from}), 0) as opening,
      coalesce(sum(m.qty) filter (where m.moved_at >= ${from} and m.moved_at <= ${to} and m.qty > 0), 0) as qty_in,
      coalesce(-sum(m.qty) filter (where m.moved_at >= ${from} and m.moved_at <= ${to} and m.qty < 0), 0) as qty_out,
      coalesce(sum(m.qty) filter (where m.moved_at <= ${to}), 0) as closing
    from wh.moves m join core.items i on i.id = m.item_id
    where m.warehouse_id = ${w.id} group by i.code order by i.code`;
  return rows.map((r) => ({ code: r.code, opening: r.opening, in: r.qty_in, out: r.qty_out, closing: r.closing }));
}

// src/wh/reports.ts
var TZ = process.env.ERP_TZ ?? "Asia/Baku";
function date(q, key, required) {
  const v = q.get(key);
  if (!v) {
    if (required)
      throw new HttpError(400, "bad_date", `\u041D\u0443\u0436\u043D\u0430 \u0434\u0430\u0442\u0430 ${key}`);
    return null;
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime()))
    throw new HttpError(400, "bad_date", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430 ${key}`);
  return d;
}
function period(q) {
  const from = date(q, "from", true), to = date(q, "to", true);
  if (from > to)
    throw new HttpError(400, "bad_date", "\u041D\u0430\u0447\u0430\u043B\u043E \u043F\u0435\u0440\u0438\u043E\u0434\u0430 \u043F\u043E\u0437\u0436\u0435 \u043A\u043E\u043D\u0446\u0430");
  return { from, to };
}
async function optWarehouse(sql, ctx, q, required = false) {
  const id = q.get("warehouse_id");
  if (!id) {
    if (required)
      throw new HttpError(400, "bad_warehouse", "\u041D\u0443\u0436\u0435\u043D \u0441\u043A\u043B\u0430\u0434");
    return null;
  }
  const w = await getWarehouse(sql, ctx.tenantId, id);
  if (!w)
    throw new HttpError(404, "not_found", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return w.id;
}
var pct = (a, b) => b === 0 ? null : Math.round(a / b * 1000) / 10;
async function itemCard(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const item = q.get("item") ? await resolveItem(sql, ctx.tenantId, q.get("item")) : null;
  if (!item)
    throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const wh = await optWarehouse(sql, ctx, q);
  const from = date(q, "from", false), to = date(q, "to", false);
  const rows = await sql`
    select * from (
      select m.id, m.moved_at, d.type, d.number, d.source, d.external_id, w.name as warehouse, m.qty, m.cost,
             sum(m.qty) over (partition by m.warehouse_id order by m.moved_at, m.id) as balance
      from wh.moves m join wh.docs d on d.id = m.doc_id join wh.warehouses w on w.id = m.warehouse_id
      where m.tenant_id = ${ctx.tenantId} and m.item_id = ${item.id}
        and (${wh}::uuid is null or m.warehouse_id = ${wh}::uuid)) x
    where (${from}::timestamptz is null or x.moved_at >= ${from}::timestamptz)
      and (${to}::timestamptz is null or x.moved_at <= ${to}::timestamptz)
    order by x.moved_at, x.id limit 5000`;
  return rows.map((r) => ({
    moved_at: r.moved_at,
    doc_type: r.type,
    doc_number: Number(r.number),
    external_id: r.external_id,
    warehouse: r.warehouse,
    qty: r.qty,
    cost: Number(r.cost),
    balance: r.balance
  }));
}
async function planFact(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const wh = await optWarehouse(sql, ctx, q, true);
  const { from, to } = period(q);
  const rows = await sql`
    select i.code, i.name, i.base_uom,
      coalesce(-sum(m.qty) filter (where d.type in ('sale','sale_return')), 0) as plan_qty,
      coalesce(-sum(m.qty) filter (where d.type = 'write_off'), 0) as write_off_qty,
      coalesce(sum(m.qty) filter (where d.type = 'count_adjust'), 0) as count_diff_qty,
      coalesce(sum(m.cost) filter (where d.type = 'count_adjust'), 0) as count_diff_cost
    from wh.moves m join wh.docs d on d.id = m.doc_id join core.items i on i.id = m.item_id
    where m.warehouse_id = ${wh} and m.moved_at >= ${from} and m.moved_at <= ${to}
      and d.type in ('sale','sale_return','write_off','count_adjust')
    group by i.code, i.name, i.base_uom order by i.code`;
  return rows.map((r) => {
    const plan = toMilli(r.plan_qty), wo = toMilli(r.write_off_qty), diff = toMilli(r.count_diff_qty);
    return {
      code: r.code,
      name: r.name,
      unit: r.base_uom,
      plan_qty: fromMilli(plan),
      write_off_qty: fromMilli(wo),
      count_diff_qty: fromMilli(diff),
      actual_qty: fromMilli(plan + wo - diff),
      diff_pct: pct(diff, plan),
      count_diff_cost: Number(r.count_diff_cost)
    };
  }).filter((r) => r.plan_qty !== "0.000" || r.count_diff_qty !== "0.000" || r.write_off_qty !== "0.000");
}
async function margin(sql, ctx, q) {
  requireRole(ctx, "manager");
  const { from, to } = period(q);
  const group = q.get("group") ?? "item";
  if (!["item", "location", "channel"].includes(group))
    throw new HttpError(400, "bad_group", "group: item, location \u0438\u043B\u0438 channel");
  const rows = await sql`
    with lines as (
      select case ${group}::text when 'item' then i.code when 'location' then coalesce(loc.code, w.name) else d.source end as key,
             case ${group}::text when 'item' then i.name when 'location' then coalesce(loc.name, w.name) else d.source end as title,
             case when d.type = 'sale' then 1 else -1 end as sign, l.qty, l.amount,
             (select coalesce(sum(m.cost), 0) from wh.moves m where m.line_id = l.id) as mcost
      from wh.doc_lines l join wh.docs d on d.id = l.doc_id join core.items i on i.id = l.item_id
      join wh.warehouses w on w.id = coalesce(d.warehouse_from, d.warehouse_to)
      left join core.locations loc on loc.id = w.location_id
      where d.tenant_id = ${ctx.tenantId} and d.type in ('sale','sale_return') and d.status = 'posted'
        and d.doc_date >= ${from} and d.doc_date <= ${to})
    select key, title, sum(sign * qty) as qty, sum(sign * amount) as revenue, -sum(mcost) as cost,
           count(*) filter (where amount is null) as no_price
    from lines group by key, title order by key`;
  return rows.map((r) => {
    const revenue = Number(r.revenue ?? 0), cost = Number(r.cost);
    return {
      key: r.key,
      name: r.title,
      qty: r.qty,
      revenue,
      cost,
      margin: revenue - cost,
      margin_pct: pct(revenue - cost, revenue),
      markup_pct: pct(revenue - cost, cost),
      lines_without_price: Number(r.no_price)
    };
  });
}
async function writeOffs(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const { from, to } = period(q);
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select coalesce(r.name, '\u2014') as reason, w.name as warehouse, coalesce(u.name, '\u2014') as user_name,
           count(distinct d.id) as docs, -sum(m.cost) as cost
    from wh.docs d join wh.moves m on m.doc_id = d.id join wh.warehouses w on w.id = d.warehouse_from
    left join wh.reasons r on r.id = d.reason_id left join core.users u on u.id = d.created_by
    where d.tenant_id = ${ctx.tenantId} and d.type = 'write_off' and d.status = 'posted'
      and d.doc_date >= ${from} and d.doc_date <= ${to} and (${wh}::uuid is null or d.warehouse_from = ${wh}::uuid)
    group by 1, 2, 3 order by 5 desc`;
  return rows.map((r) => ({ reason: r.reason, warehouse: r.warehouse, user: r.user_name, docs: Number(r.docs), cost: Number(r.cost) }));
}
async function countResults(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const { from, to } = period(q);
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select c.id, w.name as warehouse, c.blind, c.started_at, c.completed_at,
      (select count(*) from wh.count_lines l where l.count_id = c.id) as counted_items,
      coalesce((select sum(m.cost) from wh.moves m where m.doc_id = c.result_doc_id and m.cost > 0), 0) as surplus_cost,
      coalesce((select -sum(m.cost) from wh.moves m where m.doc_id = c.result_doc_id and m.cost < 0), 0) as shortage_cost,
      (select count(distinct m.item_id) from wh.moves m where m.doc_id = c.result_doc_id and m.qty < 0) as shortage_items,
      (select count(distinct m.item_id) from wh.moves m where m.doc_id = c.result_doc_id and m.qty > 0) as surplus_items
    from wh.counts c join wh.warehouses w on w.id = c.warehouse_id
    where c.tenant_id = ${ctx.tenantId} and c.status = 'completed'
      and c.completed_at >= ${from} and c.completed_at <= ${to} and (${wh}::uuid is null or c.warehouse_id = ${wh}::uuid)
    order by c.completed_at`;
  return rows.map((r) => ({
    count_id: r.id,
    warehouse: r.warehouse,
    blind: r.blind,
    started_at: r.started_at,
    completed_at: r.completed_at,
    counted_items: Number(r.counted_items),
    shortage_items: Number(r.shortage_items),
    shortage_cost: Number(r.shortage_cost),
    surplus_items: Number(r.surplus_items),
    surplus_cost: Number(r.surplus_cost),
    net_cost: Number(r.surplus_cost) - Number(r.shortage_cost)
  }));
}
async function belowMin(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select w.name as warehouse, i.code, i.name, i.base_uom, coalesce(b.qty, 0) as qty, sr.min_qty, sr.max_qty
    from wh.stock_rules sr join wh.warehouses w on w.id = sr.warehouse_id join core.items i on i.id = sr.item_id
    left join wh.balances b on b.warehouse_id = sr.warehouse_id and b.item_id = sr.item_id
    where sr.tenant_id = ${ctx.tenantId} and sr.min_qty is not null and coalesce(b.qty, 0) < sr.min_qty
      and (${wh}::uuid is null or sr.warehouse_id = ${wh}::uuid)
    order by w.name, i.code`;
  return rows.map((r) => {
    const qty = toMilli(r.qty), target = toMilli(r.max_qty ?? r.min_qty);
    return {
      warehouse: r.warehouse,
      code: r.code,
      name: r.name,
      unit: r.base_uom,
      qty: r.qty,
      min_qty: r.min_qty,
      max_qty: r.max_qty,
      to_order: fromMilli(Math.max(0, target - qty))
    };
  });
}
async function expiring(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const days = Number(q.get("days") ?? 3);
  if (!Number.isInteger(days) || days < 0 || days > 365)
    throw new HttpError(400, "bad_days", "days: \u043E\u0442 0 \u0434\u043E 365");
  const wh = await optWarehouse(sql, ctx, q);
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select w.name as warehouse, i.code, i.name, b.lot_no, b.expires_at, s.qty, b.unit_cost,
           (b.expires_at - (now() at time zone ${TZ})::date) as days_left
    from wh.batch_stock s join wh.batches b on b.id = s.batch_id join core.items i on i.id = s.item_id
    join wh.warehouses w on w.id = s.warehouse_id
    where s.tenant_id = ${ctx.tenantId} and s.qty > 0 and b.expires_at is not null
      and b.expires_at <= (now() at time zone ${TZ})::date + ${days}::int
      and (${wh}::uuid is null or s.warehouse_id = ${wh}::uuid)
    order by b.expires_at, w.name, i.code`;
  return rows.map((r) => ({
    warehouse: r.warehouse,
    code: r.code,
    name: r.name,
    lot_no: r.lot_no,
    expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString().slice(0, 10) : String(r.expires_at).slice(0, 10),
    days_left: Number(r.days_left),
    qty: r.qty,
    ...seeCost ? { cost: r.unit_cost == null ? null : Math.round(Number(r.unit_cost) * toMilli(r.qty) / 1000) } : {}
  }));
}
var REPORTS = {
  "item-card": itemCard,
  "plan-fact": planFact,
  margin,
  "write-offs": writeOffs,
  "count-results": countResults,
  "below-min": belowMin,
  expiring
};
var TITLES = {
  moved_at: "\u0414\u0430\u0442\u0430",
  doc_type: "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442",
  doc_number: "\u041D\u043E\u043C\u0435\u0440",
  external_id: "\u0427\u0435\u043A",
  warehouse: "\u0421\u043A\u043B\u0430\u0434",
  qty: "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E",
  cost: "\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C, \u20BC",
  balance: "\u041E\u0441\u0442\u0430\u0442\u043E\u043A",
  code: "\u041A\u043E\u0434",
  name: "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435",
  unit: "\u0415\u0434.",
  plan_qty: "\u041F\u043E \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u0430\u043C",
  write_off_qty: "\u0421\u043F\u0438\u0441\u0430\u043D\u043E",
  count_diff_qty: "\u0420\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u0435 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438",
  actual_qty: "\u0424\u0430\u043A\u0442",
  diff_pct: "\u0420\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u0435, %",
  count_diff_cost: "\u0420\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u0435, \u20BC",
  key: "\u041A\u043E\u0434",
  revenue: "\u0412\u044B\u0440\u0443\u0447\u043A\u0430, \u20BC",
  margin: "\u041C\u0430\u0440\u0436\u0430, \u20BC",
  margin_pct: "\u041C\u0430\u0440\u0436\u0430, %",
  markup_pct: "\u041D\u0430\u0446\u0435\u043D\u043A\u0430, %",
  lines_without_price: "\u0421\u0442\u0440\u043E\u043A \u0431\u0435\u0437 \u0446\u0435\u043D\u044B",
  reason: "\u041F\u0440\u0438\u0447\u0438\u043D\u0430",
  user: "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A",
  docs: "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u043E\u0432",
  count_id: "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F",
  blind: "\u0421\u043B\u0435\u043F\u0430\u044F",
  started_at: "\u041D\u0430\u0447\u0430\u043B\u043E",
  completed_at: "\u041A\u043E\u043D\u0435\u0446",
  counted_items: "\u041F\u043E\u0437\u0438\u0446\u0438\u0439",
  shortage_items: "\u041F\u043E\u0437\u0438\u0446\u0438\u0439 \u0441 \u043D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0435\u0439",
  shortage_cost: "\u041D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0430, \u20BC",
  surplus_items: "\u041F\u043E\u0437\u0438\u0446\u0438\u0439 \u0441 \u0438\u0437\u043B\u0438\u0448\u043A\u043E\u043C",
  surplus_cost: "\u0418\u0437\u043B\u0438\u0448\u0435\u043A, \u20BC",
  net_cost: "\u0418\u0442\u043E\u0433, \u20BC",
  min_qty: "\u041C\u0438\u043D\u0438\u043C\u0443\u043C",
  max_qty: "\u041C\u0430\u043A\u0441\u0438\u043C\u0443\u043C",
  to_order: "\u0417\u0430\u043A\u0430\u0437\u0430\u0442\u044C",
  lot_no: "\u041F\u0430\u0440\u0442\u0438\u044F",
  expires_at: "\u0413\u043E\u0434\u0435\u043D \u0434\u043E",
  days_left: "\u0414\u043D\u0435\u0439 \u043E\u0441\u0442\u0430\u043B\u043E\u0441\u044C",
  opening: "\u041D\u0430\u0447\u0430\u043B\u043E",
  in: "\u041F\u0440\u0438\u0445\u043E\u0434",
  out: "\u0420\u0430\u0441\u0445\u043E\u0434",
  closing: "\u041A\u043E\u043D\u0435\u0446"
};
var MONEY = new Set(["cost", "count_diff_cost", "revenue", "margin", "shortage_cost", "surplus_cost", "net_cost"]);

// src/core/xlsx.ts
var dec = new TextDecoder;
var enc = new TextEncoder;
function unzip(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22;i >= Math.max(0, buf.length - 65557); i--)
    if (dv.getUint32(i, true) === 101010256) {
      eocd = i;
      break;
    }
  if (eocd < 0)
    throw new HttpError(400, "bad_file", "\u0424\u0430\u0439\u043B \u043D\u0435 \u043F\u043E\u0445\u043E\u0436 \u043D\u0430 Excel (.xlsx)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map;
  for (let n = 0;n < count; n++) {
    if (dv.getUint32(p, true) !== 33639248)
      throw new HttpError(400, "bad_file", "\u041F\u043E\u0432\u0440\u0435\u0436\u0434\u0451\u043D\u043D\u044B\u0439 \u0444\u0430\u0439\u043B Excel");
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = buf.subarray(start, start + size);
    if (method === 0)
      out.set(name, data);
    else if (method === 8)
      out.set(name, Bun.inflateSync(data));
    else
      throw new HttpError(400, "bad_file", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u043E\u0435 \u0441\u0436\u0430\u0442\u0438\u0435 \u0432 \u0444\u0430\u0439\u043B\u0435 Excel");
  }
  return out;
}
var unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e.toLowerCase()]);
var texts = (xml) => [...xml.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((m) => unescapeXml(m[1])).join("");
var colIndex = (ref) => {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, ""))
    n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
};
function readXlsx(buf) {
  const files = unzip(buf);
  const text = (name) => {
    const f = files.get(name);
    return f ? dec.decode(f) : null;
  };
  const wb = text("xl/workbook.xml");
  if (!wb)
    throw new HttpError(400, "bad_file", "\u0412 \u0444\u0430\u0439\u043B\u0435 \u043D\u0435\u0442 \u043A\u043D\u0438\u0433\u0438 Excel");
  const rels = new Map;
  for (const m of (text("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1], target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target)
      rels.set(id, target.startsWith("/") ? target.slice(1) : "xl/" + target);
  }
  const shared = [...(text("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const sheets = new Map;
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescapeXml(m[0].match(/\bname="([^"]*)"/)?.[1] ?? "");
    const rid = m[0].match(/\br:id="([^"]+)"/)?.[1] ?? m[0].match(/\bid="([^"]+)"/)?.[1];
    const xml = rid && rels.get(rid) ? text(rels.get(rid)) : null;
    if (!xml)
      continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rn = Number(r[1].match(/\br="(\d+)"/)?.[1] ?? rows.length + 1) - 1;
      const row = [];
      let next = 0;
      for (const c of (r[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = c[1].match(/\br="([A-Z]+\d+)"/)?.[1];
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        const t = c[1].match(/\bt="(\w+)"/)?.[1];
        const body = c[2] ?? "";
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val = "";
        if (t === "s")
          val = shared[Number(v)] ?? "";
        else if (t === "inlineStr")
          val = texts(body);
        else if (t === "b")
          val = v === "1" ? "TRUE" : "FALSE";
        else if (v !== undefined)
          val = unescapeXml(v);
        while (row.length < col)
          row.push("");
        row[col] = val.trim();
      }
      rows[rn] = row;
    }
    for (let i = 0;i < rows.length; i++)
      rows[i] ??= [];
    sheets.set(name, rows);
  }
  return sheets;
}
function readCsv(text) {
  text = text.replace(/^\uFEFF/, "");
  const first = text.split(/\r?\n/, 1)[0];
  const sep = [";", "\t", ","].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0;i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"')
        q = false;
      else
        cell += ch;
    } else if (ch === '"')
      q = true;
    else if (ch === sep) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === `
` || ch === "\r") {
      if (ch === "\r" && text[i + 1] === `
`)
        i++;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else
      cell += ch;
  }
  if (cell || row.length) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows;
}
var esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
var colName = (i) => {
  let s = "";
  for (i++;i > 0; i = Math.floor((i - 1) / 26))
    s = String.fromCharCode(65 + (i - 1) % 26) + s;
  return s;
};
function zipStored(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nb = enc.encode(name), crc = Bun.hash.crc32(data) >>> 0;
    const h = new Uint8Array(30 + nb.length), dv = new DataView(h.buffer);
    dv.setUint32(0, 67324752, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 2048, true);
    dv.setUint16(12, 22561, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, data.length, true);
    dv.setUint32(22, data.length, true);
    dv.setUint16(26, nb.length, true);
    h.set(nb, 30);
    const c = new Uint8Array(46 + nb.length), cv = new DataView(c.buffer);
    cv.setUint32(0, 33639248, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 2048, true);
    cv.setUint16(14, 22561, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nb.length, true);
    cv.setUint32(42, offset, true);
    c.set(nb, 46);
    parts.push(h, data);
    central.push(c);
    offset += h.length + data.length;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const e = new Uint8Array(22), ev = new DataView(e.buffer);
  ev.setUint32(0, 101010256, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, e], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}
function writeXlsx(sheets) {
  const cell = (v, r, c) => {
    if (v === null || v === undefined || v === "")
      return "";
    const ref = colName(c) + (r + 1);
    if (typeof v === "number" && Number.isFinite(v))
      return `<c r="${ref}"><v>${v}</v></c>`;
    const s = v instanceof Date ? v.toISOString().replace("T", " ").slice(0, 19) : String(v);
    if (/^-?\d{1,15}(\.\d+)?$/.test(s) && !/^0\d/.test(s))
      return `<c r="${ref}"><v>${s}</v></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(s)}</t></is></c>`;
  };
  const files = [];
  const x = (s) => enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
${s}`);
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rns = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const pr = "http://schemas.openxmlformats.org/package/2006/relationships";
  const od = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  files.push(["[Content_Types].xml", x(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`)]);
  files.push(["_rels/.rels", x(`<Relationships xmlns="${pr}"><Relationship Id="rId1" Type="${od}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)]);
  files.push(["xl/workbook.xml", x(`<workbook ${ns} ${rns}><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`)]);
  files.push(["xl/_rels/workbook.xml.rels", x(`<Relationships xmlns="${pr}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${od}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`)]);
  sheets.forEach((s, i) => files.push([`xl/worksheets/sheet${i + 1}.xml`, x(`<worksheet ${ns}><sheetData>${s.rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join("")}</row>`).join("")}</sheetData></worksheet>`)]));
  return zipStored(files);
}
function writeCsv(rows) {
  const q = (v) => {
    const s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\uFEFF" + rows.map((r) => r.map(q).join(";")).join(`\r
`) + `\r
`;
}

// src/core/importer.ts
var norm = (s) => s.toLowerCase().replace(/\u0451/g, "\u0435").replace(/[.\s_-]+/g, " ").trim();
var SHEETS = {
  items: ["\u0442\u043E\u0432\u0430\u0440\u044B", "items", "\u043D\u043E\u043C\u0435\u043D\u043A\u043B\u0430\u0442\u0443\u0440\u0430"],
  recipes: ["\u0442\u0435\u0445 \u043A\u0430\u0440\u0442\u044B", "\u0442\u0435\u0445\u043A\u0430\u0440\u0442\u044B", "recipes", "\u0440\u0435\u0446\u0435\u043F\u0442\u044B"],
  stock: ["\u043E\u0441\u0442\u0430\u0442\u043A\u0438", "\u043D\u0430\u0447\u0430\u043B\u044C\u043D\u044B\u0435 \u043E\u0441\u0442\u0430\u0442\u043A\u0438", "stock", "opening"]
};
var COLS = {
  items: {
    code: ["\u043A\u043E\u0434", "code", "\u0430\u0440\u0442\u0438\u043A\u0443\u043B"],
    name: ["\u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", "\u043D\u0430\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u043D\u0438\u0435", "name"],
    kind: ["\u0432\u0438\u0434", "\u0442\u0438\u043F", "kind"],
    unit: ["\u0435\u0434", "\u0435\u0434 \u0438\u0437\u043C", "\u0435\u0434\u0438\u043D\u0438\u0446\u0430", "unit"],
    pack_name: ["\u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0430", "pack"],
    pack_factor: ["\u0432 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0435", "\u043A\u043E\u044D\u0444\u0444\u0438\u0446\u0438\u0435\u043D\u0442", "factor"],
    barcode: ["\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434", "\u0448\u0442\u0440\u0438\u0445 \u043A\u043E\u0434", "barcode"],
    pack_barcode: ["\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438", "pack barcode"],
    alcohol: ["\u0430\u043B\u043A\u043E\u0433\u043E\u043B\u044C", "alcohol"],
    weight_code: ["\u0432\u0435\u0441\u043E\u0432\u043E\u0439 \u043A\u043E\u0434", "weight code"],
    expiry: ["\u0441\u0440\u043E\u043A \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438", "\u0441\u0440\u043E\u043A\u0438", "expiry"]
  },
  recipes: {
    dish: ["\u0431\u043B\u044E\u0434\u043E", "\u0442\u043E\u0432\u0430\u0440", "dish"],
    component: ["\u043A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442", "\u0438\u043D\u0433\u0440\u0435\u0434\u0438\u0435\u043D\u0442", "component"],
    net: ["\u043D\u0435\u0442\u0442\u043E", "net"],
    gross: ["\u0431\u0440\u0443\u0442\u0442\u043E", "gross"],
    yield: ["\u0432\u044B\u0445\u043E\u0434", "yield"],
    valid_from: ["\u0434\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 \u0441", "valid from"]
  },
  stock: { code: ["\u043A\u043E\u0434", "code", "\u0430\u0440\u0442\u0438\u043A\u0443\u043B"], qty: ["\u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E", "\u043E\u0441\u0442\u0430\u0442\u043E\u043A", "qty"], price: ["\u0446\u0435\u043D\u0430", "\u0441\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C", "price"] }
};
var REQUIRED = { items: ["code", "name", "kind", "unit"], recipes: ["dish", "component", "net"], stock: ["code", "qty"] };
var KIND_RU = {
  \u{442}\u{43e}\u{432}\u{430}\u{440}: "goods",
  \u{438}\u{43d}\u{433}\u{440}\u{435}\u{434}\u{438}\u{435}\u{43d}\u{442}: "ingredient",
  \u{43f}\u{43e}\u{43b}\u{443}\u{444}\u{430}\u{431}\u{440}\u{438}\u{43a}\u{430}\u{442}: "semi",
  \u{431}\u{43b}\u{44e}\u{434}\u{43e}: "dish",
  \u{443}\u{441}\u{43b}\u{443}\u{433}\u{430}: "service",
  \u{440}\u{430}\u{441}\u{445}\u{43e}\u{434}\u{43d}\u{438}\u{43a}: "consumable",
  \u{442}\u{430}\u{440}\u{430}: "tare",
  \u{43d}\u{430}\u{431}\u{43e}\u{440}: "kit",
  \u{441}\u{435}\u{442}: "kit",
  \u{43a}\u{43e}\u{43c}\u{431}\u{43e}: "kit"
};
var yes = (s) => ["\u0434\u0430", "yes", "1", "true", "+", "y", "\u0434"].includes(norm(s));
function qty(s) {
  const v = s.replace(",", ".").replace(/\s/g, "");
  if (/^-?\d+(\.\d{1,3})?$/.test(v))
    return v;
  const n = Number(v);
  if (Number.isFinite(n) && Math.abs(n * 1000 - Math.round(n * 1000)) < 0.000001)
    return n.toFixed(3);
  throw new HttpError(400, "bad_quantity", `\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E: ${s}`);
}
function money(s) {
  const v = s.replace(",", ".").replace(/[\s\u20BC]|AZN|man/gi, "");
  const n = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v) || !Number.isFinite(n) || Math.abs(n * 100 - Math.round(n * 100)) > 0.000001)
    throw new HttpError(400, "bad_price", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0446\u0435\u043D\u0430: ${s}`);
  return Math.round(n * 100);
}
function day(s) {
  if (/^\d+(\.\d+)?$/.test(s))
    return new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000).toISOString();
  const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  const d = new Date(m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00Z` : s);
  if (Number.isNaN(d.getTime()))
    throw new HttpError(400, "bad_date", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430: ${s}`);
  return d.toISOString();
}
function table(kind, sheetName, rows, errors) {
  const h = rows.findIndex((r) => r?.some((c) => c));
  if (h < 0)
    return [];
  const map = new Map;
  rows[h].forEach((title, i) => {
    const t = norm(title ?? "");
    for (const [key, names] of Object.entries(COLS[kind]))
      if (names.includes(t))
        map.set(i, key);
  });
  const missing = REQUIRED[kind].filter((k) => ![...map.values()].includes(k));
  if (missing.length) {
    errors.push({ sheet: sheetName, row: h + 1, message: `\u041D\u0435\u0442 \u043A\u043E\u043B\u043E\u043D\u043E\u043A: ${missing.map((k) => COLS[kind][k][0]).join(", ")}` });
    return [];
  }
  const out = [];
  for (let r = h + 1;r < rows.length; r++) {
    if (!rows[r]?.some((c) => c))
      continue;
    const v = {};
    for (const [i, key] of map)
      v[key] = rows[r][i] ?? "";
    out.push({ row: r + 1, v });
  }
  if (out.length > 5000)
    throw new HttpError(400, "too_many_rows", `\u041D\u0430 \u043B\u0438\u0441\u0442\u0435 \xAB${sheetName}\xBB \u0431\u043E\u043B\u044C\u0448\u0435 5000 \u0441\u0442\u0440\u043E\u043A`);
  return out;
}

class Rollback {
  result;
  constructor(result) {
    this.result = result;
  }
}
async function importFile(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (typeof b?.file !== "string" || !b.file)
    throw new HttpError(400, "no_file", "\u041D\u0443\u0436\u0435\u043D \u0444\u0430\u0439\u043B (file, base64)");
  const buf = Buffer.from(b.file, "base64");
  const errors = [];
  const recs = {};
  if (buf[0] === 80 && buf[1] === 75) {
    for (const [name, rows] of readXlsx(new Uint8Array(buf))) {
      const kind = Object.keys(SHEETS).find((k) => SHEETS[k].includes(norm(name)));
      if (kind)
        recs[kind] = { name, rows: table(kind, name, rows, errors) };
    }
  } else {
    if (!b.sheet || !SHEETS[b.sheet])
      throw new HttpError(400, "bad_sheet", "\u0414\u043B\u044F CSV \u0443\u043A\u0430\u0436\u0438\u0442\u0435 sheet: items, recipes \u0438\u043B\u0438 stock");
    recs[b.sheet] = { name: b.sheet, rows: table(b.sheet, b.sheet, readCsv(buf.toString("utf8")), errors) };
  }
  if (!recs.items && !recs.recipes && !recs.stock)
    throw new HttpError(400, "no_sheets", "\u0412 \u0444\u0430\u0439\u043B\u0435 \u043D\u0435\u0442 \u043B\u0438\u0441\u0442\u043E\u0432 \xAB\u0422\u043E\u0432\u0430\u0440\u044B\xBB, \xAB\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B\xBB \u0438\u043B\u0438 \xAB\u041E\u0441\u0442\u0430\u0442\u043A\u0438\xBB");
  const docDate = b.doc_date ? day(b.doc_date) : new Date().toISOString();
  const run = async (tx) => {
    const summary = { items_created: 0, items_skipped: 0, recipes: 0, stock_lines: 0, opening_doc_id: null };
    const err = (sheet, row, e) => errors.push({ sheet, row, message: e instanceof HttpError ? e.message : String(e?.message ?? e) });
    const seen = new Set;
    for (const { row, v } of recs.items?.rows ?? []) {
      const sheet = recs.items.name;
      try {
        const code = v.code;
        if (!code)
          throw new HttpError(400, "bad_field", "\u041F\u0443\u0441\u0442\u043E\u0439 \u043A\u043E\u0434");
        if (seen.has(code))
          throw new HttpError(400, "duplicate", `\u041A\u043E\u0434 ${code} \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u0435\u0442\u0441\u044F \u0432 \u0444\u0430\u0439\u043B\u0435`);
        seen.add(code);
        const kind = KIND_RU[norm(v.kind)] ?? norm(v.kind);
        const [ex] = await tx`select kind, base_uom from core.items where tenant_id = ${ctx.tenantId} and code = ${code}`;
        if (ex) {
          if (ex.kind !== kind || ex.base_uom !== v.unit)
            throw new HttpError(409, "conflict", `\u0422\u043E\u0432\u0430\u0440 ${code} \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0441 \u0434\u0440\u0443\u0433\u0438\u043C \u0432\u0438\u0434\u043E\u043C \u0438\u043B\u0438 \u0435\u0434\u0438\u043D\u0438\u0446\u0435\u0439 (${ex.kind}, ${ex.base_uom})`);
          summary.items_skipped++;
          continue;
        }
        const packs = v.pack_name || v.pack_factor ? [{ name: v.pack_name || "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430", factor: qty(v.pack_factor ?? ""), barcode: v.pack_barcode || undefined }] : [];
        await createItem(tx, ctx, {
          code,
          name: v.name,
          kind,
          base_uom: v.unit,
          packs,
          barcodes: v.barcode ? [v.barcode] : [],
          is_alcohol: yes(v.alcohol ?? ""),
          weight_code: v.weight_code || undefined,
          track_batches: yes(v.expiry ?? ""),
          track_expiry: yes(v.expiry ?? "")
        });
        summary.items_created++;
      } catch (e) {
        err(sheet, row, e);
      }
    }
    const dishes = new Map;
    for (const r of recs.recipes?.rows ?? [])
      dishes.set(r.v.dish, [...dishes.get(r.v.dish) ?? [], r]);
    for (const [dish, rows] of dishes) {
      const sheet = recs.recipes.name;
      try {
        if (!dish)
          throw new HttpError(400, "bad_field", "\u041F\u0443\u0441\u0442\u043E\u0435 \u0431\u043B\u044E\u0434\u043E");
        const item = await resolveItem(tx, ctx.tenantId, dish);
        if (!item)
          throw new HttpError(400, "unknown_item", `\u0411\u043B\u044E\u0434\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E: ${dish}`);
        const [has] = await tx`select 1 from wh.recipes where item_id = ${item.id}`;
        const from = rows.find((r) => r.v.valid_from)?.v.valid_from;
        await putRecipe(tx, ctx, dish, {
          valid_from: from ? day(from) : has ? new Date().toISOString() : "2000-01-01T00:00:00Z",
          yield_qty: qty(rows.find((r) => r.v.yield)?.v.yield ?? "1"),
          lines: rows.map((r) => ({ item: r.v.component, qty_net: qty(r.v.net), qty_gross: r.v.gross ? qty(r.v.gross) : undefined }))
        });
        summary.recipes++;
      } catch (e) {
        err(sheet, rows[0].row, e);
      }
    }
    const stock = recs.stock?.rows ?? [];
    if (stock.length) {
      const sheet = recs.stock.name;
      const wh = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
      if (!wh || wh.kind === "transit")
        errors.push({ sheet, row: 1, message: "\u0414\u043B\u044F \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432 \u043D\u0443\u0436\u0435\u043D \u0441\u043A\u043B\u0430\u0434 (warehouse_id)" });
      else {
        const [prev] = await tx`select number from wh.docs where warehouse_to = ${wh.id} and type = 'opening' and status = 'posted' limit 1`;
        if (prev && !b.add_to_existing)
          errors.push({ sheet, row: 1, message: `\u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u043D\u0430 \u044D\u0442\u043E\u0442 \u0441\u043A\u043B\u0430\u0434 \u0443\u0436\u0435 \u0432\u0432\u043E\u0434\u0438\u043B\u0438\u0441\u044C (\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u2116${prev.number}). \u041F\u043E\u0432\u0442\u043E\u0440\u043D\u044B\u0439 \u0432\u0432\u043E\u0434 \u0434\u043E\u0431\u0430\u0432\u0438\u0442 \u0438\u0445 \u0435\u0449\u0451 \u0440\u0430\u0437` });
        const lines = [];
        for (const { row, v } of stock) {
          try {
            if (!await resolveItem(tx, ctx.tenantId, v.code))
              throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${v.code}`);
            const q = qty(v.qty);
            if (toMilli(q) <= 0)
              throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
            lines.push({ item: v.code, qty: fromMilli(toMilli(q)), price: v.price ? money(v.price) : undefined });
          } catch (e) {
            err(sheet, row, e);
          }
        }
        if (!errors.length && lines.length) {
          try {
            const d = await createDraft(tx, ctx, { type: "opening", warehouse_to: wh.id, doc_date: docDate, lines });
            await postDoc(tx, ctx, d.id);
            summary.stock_lines = lines.length;
            summary.opening_doc_id = d.id;
          } catch (e) {
            err(sheet, 1, e);
          }
        }
      }
    }
    if (errors.length)
      throw new Rollback({ ok: false, errors: errors.slice(0, 200), error_count: errors.length });
    if (b.dry_run)
      throw new Rollback({ ok: true, dry_run: true, summary });
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "core",
      action: "import",
      objectType: "file",
      after: { file_name: b.file_name ?? null, ...summary }
    });
    return { ok: true, summary };
  };
  if (errors.length)
    throw Object.assign(new HttpError(422, "import_errors", `\u041E\u0448\u0438\u0431\u043E\u043A: ${errors.length}, \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E`), { details: errors });
  try {
    return await sql.begin((tx) => run(tx));
  } catch (e) {
    if (e instanceof Rollback) {
      const r = e.result;
      if (!r.ok)
        throw Object.assign(new HttpError(422, "import_errors", `\u041E\u0448\u0438\u0431\u043E\u043A: ${r.error_count}, \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E`), { details: r.errors });
      return r;
    }
    throw e;
  }
}
function importTemplate() {
  return writeXlsx([
    { name: "\u0422\u043E\u0432\u0430\u0440\u044B", rows: [
      ["\u041A\u043E\u0434", "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", "\u0412\u0438\u0434", "\u0415\u0434.", "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430", "\u0412 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0435", "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434", "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438", "\u0410\u043B\u043A\u043E\u0433\u043E\u043B\u044C", "\u0412\u0435\u0441\u043E\u0432\u043E\u0439 \u043A\u043E\u0434", "\u0421\u0440\u043E\u043A \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438"],
      ["beer-keg", "\u041F\u0438\u0432\u043E \u0440\u0430\u0437\u043B\u0438\u0432\u043D\u043E\u0435", "\u0442\u043E\u0432\u0430\u0440", "l", "\u041A\u0435\u0433 30 \u043B", "30", "", "", "\u0434\u0430", "", "\u0434\u0430"],
      ["fish", "\u0420\u044B\u0431\u0430 \u0432\u044F\u043B\u0435\u043D\u0430\u044F", "\u0438\u043D\u0433\u0440\u0435\u0434\u0438\u0435\u043D\u0442", "kg", "", "", "", "", "", "2100042", "\u0434\u0430"],
      ["beer-05", "\u041F\u0438\u0432\u043E 0,5", "\u0431\u043B\u044E\u0434\u043E", "pcs", "", "", "", "", "", "", ""]
    ] },
    { name: "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B", rows: [
      ["\u0411\u043B\u044E\u0434\u043E", "\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442", "\u041D\u0435\u0442\u0442\u043E", "\u0411\u0440\u0443\u0442\u0442\u043E", "\u0412\u044B\u0445\u043E\u0434", "\u0414\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 \u0441"],
      ["beer-05", "beer-keg", "0.5", "0.52", "1", ""]
    ] },
    { name: "\u041E\u0441\u0442\u0430\u0442\u043A\u0438", rows: [
      ["\u041A\u043E\u0434", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E", "\u0426\u0435\u043D\u0430"],
      ["beer-keg", "60", "3.00"],
      ["fish", "4.5", "18.00"]
    ] }
  ]);
}

// src/http.ts
var routes = [];
var r = (m, path, h, status) => routes.push([m, new RegExp("^" + path.replace(/:[a-z_]+/g, "([^/]+)") + "$"), h, status]);
r("POST", "/api/core/v1/users", ({ sql, ctx, body }) => createUser(sql, ctx, body), 201);
r("POST", "/api/core/v1/companies", ({ sql, ctx, body }) => createCompany(sql, ctx, body), 201);
r("PUT", "/api/core/v1/companies/:id/closed-until", ({ sql, ctx, body, p }) => closePeriod(sql, ctx, p[0], body));
r("POST", "/api/core/v1/locations", ({ sql, ctx, body }) => createLocation(sql, ctx, body), 201);
r("POST", "/api/core/v1/partners", ({ sql, ctx, body }) => createPartner(sql, ctx, body), 201);
r("POST", "/api/core/v1/items", ({ sql, ctx, body }) => createItem(sql, ctx, body), 201);
r("PUT", "/api/core/v1/settings/:key", ({ sql, ctx, body, p }) => putSetting(sql, ctx, p[0], body?.value));
r("POST", "/api/core/v1/webhooks", ({ sql, ctx, body }) => createWebhook(sql, ctx, body), 201);
var W = "/api/wh/v1";
r("POST", `${W}/warehouses`, ({ sql, ctx, body }) => createWarehouse(sql, ctx, body), 201);
r("POST", `${W}/reasons`, ({ sql, ctx, body }) => createReason(sql, ctx, body), 201);
r("PUT", `${W}/stock-rules`, ({ sql, ctx, body }) => putStockRule(sql, ctx, body));
r("PUT", `${W}/recipes/:item`, ({ sql, ctx, body, p }) => putRecipe(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/sales`, ({ sql, ctx, body }) => recordSale(sql, ctx, body), 201);
r("POST", `${W}/sales/:source/:ext/returns`, ({ sql, ctx, body, p }) => returnSale(sql, ctx, p[0], decodeURIComponent(p[1]), body), 201);
r("POST", `${W}/sales/:source/:ext/post`, ({ sql, ctx, p }) => postHeldSale(sql, ctx, p[0], decodeURIComponent(p[1])));
r("DELETE", `${W}/sales/:source/:ext`, ({ sql, ctx, p }) => cancelSale(sql, ctx, p[0], decodeURIComponent(p[1])));
r("GET", `${W}/stock`, ({ sql, ctx, q }) => getStock(sql, ctx, q));
r("GET", `${W}/barcodes/:code`, ({ sql, ctx, p }) => lookupBarcode(sql, ctx, decodeURIComponent(p[0])));
r("POST", `${W}/docs`, ({ sql, ctx, body }) => createDraft(sql, ctx, body), 201);
r("POST", `${W}/docs/:id/post`, ({ sql, ctx, p }) => postDoc(sql, ctx, p[0]));
r("POST", `${W}/docs/:id/cancel`, ({ sql, ctx, p }) => cancelDoc(sql, ctx, p[0]));
r("POST", `${W}/transfers/:id/receive`, ({ sql, ctx, body, p }) => receiveTransfer(sql, ctx, p[0], body?.lines), 201);
r("POST", `${W}/counts`, ({ sql, ctx, body }) => startCount(sql, ctx, body), 201);
r("PUT", `${W}/counts/:id/lines`, ({ sql, ctx, body, p }) => putCountLines(sql, ctx, p[0], body?.lines));
r("GET", `${W}/counts/:id`, ({ sql, ctx, p }) => getCount(sql, ctx, p[0]));
r("POST", `${W}/counts/:id/complete`, ({ sql, ctx, p }) => completeCount(sql, ctx, p[0]));
r("GET", `${W}/reports/:name`, async ({ sql, ctx, p, q }) => {
  const name = p[0];
  const fn = name === "turnover" ? turnover : REPORTS[name];
  if (!fn)
    throw new HttpError(404, "not_found", "\u041D\u0435\u0442 \u0442\u0430\u043A\u043E\u0433\u043E \u043E\u0442\u0447\u0451\u0442\u0430");
  const rows = await fn(sql, ctx, q);
  const format = q.get("format") ?? "json";
  if (format === "json")
    return rows;
  if (format !== "xlsx" && format !== "csv")
    throw new HttpError(400, "bad_format", "format: json, xlsx \u0438\u043B\u0438 csv");
  return exportRows(name, rows, format);
});
r("POST", "/api/core/v1/import", ({ sql, ctx, body }) => importFile(sql, ctx, body));
r("GET", "/api/core/v1/import/template", async () => file(importTemplate(), "qr-erp-import.xlsx"));
var XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
var file = (data, name) => new Response(data, { headers: {
  "content-type": typeof data === "string" ? "text/csv; charset=utf-8" : XLSX,
  "content-disposition": `attachment; filename="${name}"`
} });
function exportRows(name, rows, format) {
  const keys = rows.length ? Object.keys(rows[0]).filter((k) => !k.endsWith("_id") || k === "count_id") : [];
  const table = [keys.map((k) => TITLES[k] ?? k)];
  for (const row of rows)
    table.push(keys.map((k) => {
      const v = row[k];
      return MONEY.has(k) && typeof v === "number" ? v / 100 : v;
    }));
  const stamp = new Date().toISOString().slice(0, 10);
  return format === "csv" ? file(writeCsv(table), `${name}-${stamp}.csv`) : file(writeXlsx([{ name, rows: table }]), `${name}-${stamp}.xlsx`);
}
var json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
var buildId = null;
var getBuildId = () => buildId ??= Bun.file(Bun.main).bytes().then((b) => new Bun.CryptoHasher("sha256").update(b).digest("hex").slice(0, 16)).catch(() => "unknown");
function makeHandler(sql) {
  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/health")
      return json(200, { ok: true, build: await getBuildId() });
    try {
      const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (!route)
        return json(404, { error: "not_found", message: "\u041D\u0435\u0442 \u0442\u0430\u043A\u043E\u0433\u043E \u043C\u0435\u0442\u043E\u0434\u0430" });
      const ctx = await authenticate(sql, req.headers.get("authorization"));
      let body = undefined;
      if (req.method !== "GET" && req.method !== "DELETE") {
        const text = await req.text();
        if (text.length > 1e6)
          throw new HttpError(413, "too_large", "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
        try {
          body = text ? JSON.parse(text) : {};
        } catch {
          throw new HttpError(400, "bad_json", "\u0422\u0435\u043B\u043E \u0437\u0430\u043F\u0440\u043E\u0441\u0430 \u043D\u0435 JSON");
        }
      }
      const p = url.pathname.match(route[1]).slice(1);
      const res = await route[2]({ sql, ctx, body, p, q: url.searchParams });
      return res instanceof Response ? res : json(route[3] ?? 200, res);
    } catch (e) {
      if (e instanceof HttpError)
        return json(e.status, { error: e.code, message: e.message, ...e.details ? { details: e.details } : {} });
      if (e?.errno === "23505" || e?.code === "23505")
        return json(409, { error: "conflict", message: "\u0417\u0430\u043F\u0438\u0441\u044C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C" });
      console.error(e);
      return json(500, { error: "internal", message: "\u0412\u043D\u0443\u0442\u0440\u0435\u043D\u043D\u044F\u044F \u043E\u0448\u0438\u0431\u043A\u0430" });
    }
  };
}

// src/core/webhooks.ts
async function sign(secret, body) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Buffer.from(sig).toString("hex");
}
async function deliverDue(sql, fetchImpl = fetch, limit = 100) {
  const due = await sql`
    select d.outbox_id, d.webhook_id, d.attempts, o.event, o.payload, o.created_at, w.url, w.secret
    from core.outbox_deliveries d
    join core.outbox o on o.id = d.outbox_id
    join core.webhooks w on w.id = d.webhook_id
    where d.delivered_at is null and d.next_attempt_at <= now()
    order by o.created_at limit ${limit}`;
  let delivered = 0;
  for (const d of due) {
    const body = JSON.stringify({ id: d.outbox_id, event: d.event, created_at: d.created_at, data: d.payload });
    let error = null;
    try {
      const res = await fetchImpl(d.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-qr-event-id": d.outbox_id,
          "x-qr-signature": await sign(d.secret, body)
        },
        body,
        signal: AbortSignal.timeout(1e4)
      });
      if (!res.ok)
        error = `HTTP ${res.status}`;
    } catch (e) {
      error = String(e?.message ?? e);
    }
    if (error === null) {
      await sql`update core.outbox_deliveries set delivered_at = now(), attempts = attempts + 1, last_error = null
                where outbox_id = ${d.outbox_id} and webhook_id = ${d.webhook_id}`;
      delivered++;
    } else {
      const wait = Math.min(3600, 2 ** Math.min(d.attempts + 1, 12));
      await sql`update core.outbox_deliveries
                set attempts = attempts + 1, last_error = ${error},
                    next_attempt_at = now() + make_interval(secs => ${wait})
                where outbox_id = ${d.outbox_id} and webhook_id = ${d.webhook_id}`;
    }
  }
  return { attempted: due.length, delivered };
}

// src/selfcheck.ts
async function runSmoke(BASE, TOKEN, log = console.log) {
  BASE = BASE.replace(/\/$/, "");
  const s = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  const W = "/api/wh/v1", C = "/api/core/v1";
  let fails = 0;
  async function call(method, path, body) {
    const r = await fetch(BASE + path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: r.status, data };
  }
  async function ok(method, path, body) {
    const r = await call(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path} \u2192 ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }
  function check(name, got, want) {
    const pass = JSON.stringify(got) === JSON.stringify(want);
    if (!pass)
      fails++;
    log(`${pass ? "OK  " : "FAIL"} ${name}: ${JSON.stringify(got)}${pass ? "" : " \u043E\u0436\u0438\u0434\u0430\u043B\u043E\u0441\u044C " + JSON.stringify(want)}`);
  }
  const stockOf = async (wh, item) => {
    const rows = await ok("GET", `${W}/stock?warehouse_id=${wh}&item=${item}`);
    return rows.length ? { qty: rows[0].qty, cost: Number(rows[0].cost) } : { qty: "0.000", cost: 0 };
  };
  const health = (await call("GET", "/health")).data;
  check("health", health.ok, true);
  log(`     \u0441\u0431\u043E\u0440\u043A\u0430 ${health.build}`);
  check("\u0431\u0435\u0437 \u0442\u043E\u043A\u0435\u043D\u0430 401", (await fetch(BASE + `${W}/stock`)).status, 401);
  const co = await ok("POST", `${C}/companies`, { name: `Smoke ${s}` });
  const loc = await ok("POST", `${C}/locations`, { company_id: co.id, code: `loc-${s}`, name: `\u0422\u043E\u0447\u043A\u0430 ${s}` });
  const wh = await ok("POST", `${W}/warehouses`, { company_id: co.id, location_id: loc.id, name: `\u0421\u043A\u043B\u0430\u0434 ${s}`, kind: "store", sales_default: true });
  const sup = await ok("POST", `${C}/partners`, { name: `\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A ${s}` });
  await ok("POST", `${C}/items`, { code: `keg-${s}`, name: "\u041F\u0438\u0432\u043E \u0440\u0430\u0437\u043B\u0438\u0432\u043D\u043E\u0435", kind: "goods", base_uom: "l", is_alcohol: true });
  await ok("POST", `${C}/items`, { code: `b05-${s}`, name: "\u041F\u0438\u0432\u043E 0,5", kind: "dish", base_uom: "pcs" });
  await ok("PUT", `${W}/recipes/b05-${s}`, { valid_from: "2026-01-01T00:00:00Z", yield_qty: 1, lines: [{ item: `keg-${s}`, qty_net: "0.5", qty_gross: "0.52" }] });
  check("\u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u044F \u043E\u0431 \u043E\u0448\u0438\u0431\u043A\u0430\u0445 \u043F\u043E-\u0440\u0443\u0441\u0441\u043A\u0438", (await call("POST", `${W}/docs`, { type: "write_off" })).data.message, "\u0412 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  const d = await ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh.id, partner_id: sup.id, lines: [{ item: `keg-${s}`, qty: 30, price: 300 }] });
  await ok("POST", `${W}/docs/${d.id}/post`);
  check("\u043F\u0440\u0438\u0451\u043C\u043A\u0430 30 \u043B \u043F\u043E 3 \u043C\u0430\u043D", await stockOf(wh.id, `keg-${s}`), { qty: "30.000", cost: 9000 });
  const sale = { source: "pos", external_id: `S-${s}`, location_id: `loc-${s}`, lines: [{ product_id: `b05-${s}`, qty: 2 }] };
  await ok("POST", `${W}/sales`, sale);
  check("\u043F\u0440\u043E\u0434\u0430\u0436\u0430 2 \xD7 0,5 (1,04 \u043B \u0441 \u043F\u0435\u043D\u043E\u0439)", await stockOf(wh.id, `keg-${s}`), { qty: "28.960", cost: 8688 });
  const again = await call("POST", `${W}/sales`, sale);
  check("\u043F\u043E\u0432\u0442\u043E\u0440 \u0442\u043E\u0433\u043E \u0436\u0435 \u0447\u0435\u043A\u0430 \u043D\u0435 \u0441\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u0442 \u0432\u0442\u043E\u0440\u043E\u0439 \u0440\u0430\u0437", [again.status < 300, await stockOf(wh.id, `keg-${s}`)], [true, { qty: "28.960", cost: 8688 }]);
  check("\u0442\u043E\u0442 \u0436\u0435 \u043D\u043E\u043C\u0435\u0440 \u0447\u0435\u043A\u0430 \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0430\u043C\u0438 \u2014 409", (await call("POST", `${W}/sales`, { ...sale, lines: [{ product_id: `b05-${s}`, qty: 3 }] })).status, 409);
  await ok("POST", `${W}/sales/pos/S-${s}/returns`, { external_id: `R-${s}`, lines: [{ product_id: `b05-${s}`, qty: 1 }] });
  check("\u0432\u043E\u0437\u0432\u0440\u0430\u0442 1 \u0448\u0442.", await stockOf(wh.id, `keg-${s}`), { qty: "29.480", cost: 8844 });
  check("\u043E\u0442\u043C\u0435\u043D\u0430 \u0447\u0435\u043A\u0430 \u0441 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u043E\u043C \u2014 409", (await call("DELETE", `${W}/sales/pos/S-${s}`)).status, 409);
  const sale2 = { ...sale, external_id: `S2-${s}` };
  await ok("POST", `${W}/sales`, sale2);
  await ok("DELETE", `${W}/sales/pos/S2-${s}`);
  check("\u043F\u0440\u043E\u0434\u0430\u0436\u0430 \u0438 \u0435\u0451 \u043E\u0442\u043C\u0435\u043D\u0430 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0430\u044E\u0442 \u043E\u0441\u0442\u0430\u0442\u043E\u043A", await stockOf(wh.id, `keg-${s}`), { qty: "29.480", cost: 8844 });
  const today = new Date().toISOString().slice(0, 10);
  const period = `from=${today}T00:00:00Z&to=${today}T23:59:59Z`;
  check("\u043C\u0430\u0440\u0436\u0430 \u0437\u0430 \u0441\u0435\u0433\u043E\u0434\u043D\u044F", (await ok("GET", `${W}/reports/margin?${period}`)).length > 0, true);
  check("\u043F\u043B\u0430\u043D-\u0444\u0430\u043A\u0442 \u0437\u0430 \u0441\u0435\u0433\u043E\u0434\u043D\u044F", (await ok("GET", `${W}/reports/plan-fact?warehouse_id=${wh.id}&${period}`))[0]?.plan_qty, "0.520");
  const tpl = await fetch(BASE + `${C}/import/template`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const file = Buffer.from(await tpl.arrayBuffer()).toString("base64");
  const dry = await call("POST", `${C}/import`, { file, dry_run: true, warehouse_id: wh.id });
  check("\u043F\u0440\u043E\u0431\u043D\u044B\u0439 \u0438\u043C\u043F\u043E\u0440\u0442 \u0448\u0430\u0431\u043B\u043E\u043D\u0430", [dry.status, dry.data?.dry_run], [200, true]);
  const xl = await fetch(BASE + `${W}/reports/write-offs?${period}&format=xlsx`, { headers: { authorization: `Bearer ${TOKEN}` } });
  check("\u0432\u044B\u0433\u0440\u0443\u0437\u043A\u0430 \u0432 Excel", xl.headers.get("content-type")?.includes("spreadsheetml"), true);
  return fails;
}

// src/server.ts
var sql = connect();
await migrate(sql);
var bootToken = process.env.ERP_BOOTSTRAP_TOKEN;
if (bootToken) {
  if (await bootstrapIfEmpty(sql, process.env.ERP_TENANT_NAME ?? "QR ERP test", process.env.ERP_OWNER_NAME ?? "\u0412\u043B\u0430\u0434\u0435\u043B\u0435\u0446", bootToken)) {
    console.log("bootstrap: tenant created");
  }
}
var server = Bun.serve({ port: Number(process.env.PORT ?? 3000), maxRequestBodySize: 1e6, fetch: makeHandler(sql) });
console.log(`QR ERP listening on ${server.port}`);
if (process.env.SELF_CHECK === "1" && bootToken) {
  runSmoke(`http://127.0.0.1:${server.port}`, bootToken, (l) => console.log(`self-check ${l}`)).then((f) => console.log(`self-check \u0418\u0422\u041E\u0413: ${f ? f + " \u043F\u0440\u043E\u0432\u0435\u0440\u043E\u043A \u043D\u0435 \u043F\u0440\u043E\u0448\u043B\u0438" : "\u0432\u0441\u0435 \u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0438 \u043F\u0440\u043E\u0448\u043B\u0438"}`)).catch((e) => console.log(`self-check \u0418\u0422\u041E\u0413: \u043E\u0448\u0438\u0431\u043A\u0430 ${String(e?.message ?? e)}`));
}
var busy = false;
setInterval(async () => {
  if (busy)
    return;
  busy = true;
  try {
    await deliverDue(sql);
  } catch (e) {
    console.error("webhooks", e);
  } finally {
    busy = false;
  }
}, 2000);
