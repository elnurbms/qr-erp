// Справочники ядра и настройки склада. Пишут только менеджер и владелец.
import { inTx, type Sql } from "../db";
import { audit, emit } from "./events";
import { hashToken, requireRole, type Ctx, type Role } from "./auth";
import { HttpError, fromMilli, toMilli } from "../qty";

const KINDS = ["goods", "ingredient", "semi", "dish", "service", "consumable", "tare", "kit"];
const WH_KINDS = ["store", "bar", "kitchen", "central", "van", "employee"];
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const str = (v: unknown, name: string, max = 200) => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new HttpError(400, "bad_field", `Поле ${name} обязательно`);
  return v.trim();
};

async function own(tx: Sql, table: string, tenantId: string, id: unknown, what: string) {
  if (!isUuid(id)) throw new HttpError(400, "bad_ref", `Не найдено: ${what}`);
  const rows = await tx.unsafe(`select id from ${table} where tenant_id = $1 and id = $2`, [tenantId, id]);
  if (!rows.length) throw new HttpError(400, "bad_ref", `Не найдено: ${what}`);
}

/** Создание аккаунта с владельцем — только из консоли сервера, не через API */
async function insertTenant(tx: Sql, name: string, ownerName: string, givenToken?: string) {
  if (givenToken !== undefined && givenToken.length < 32) throw new Error("bootstrap token too short");
  const [t] = await tx`insert into core.tenants (name) values (${name}) returning id`;
  const [u] = await tx`insert into core.users (tenant_id, name, role) values (${t.id}, ${ownerName}, 'owner') returning id`;
  const token = givenToken ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  await tx`insert into core.api_tokens (token_hash, tenant_id, user_id) values (${await hashToken(token)}, ${t.id}, ${u.id})`;
  return { tenantId: t.id as string, userId: u.id as string, token };
}

export async function bootstrapTenant(sql: Sql, name: string, ownerName: string) {
  return sql.begin((tx) => insertTenant(tx as unknown as Sql, name, ownerName));
}

// Для первого запуска на сервере: создаёт аккаунт с заданным токеном, только если аккаунтов ещё нет.
export async function bootstrapIfEmpty(sql: Sql, name: string, ownerName: string, token: string) {
  if (token.length < 32) throw new Error("bootstrap token too short");
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(4242001)`;
    const [{ n }] = await tx`select count(*)::int as n from core.tenants`;
    if (n > 0) return false;
    await insertTenant(tx as unknown as Sql, name, ownerName, token);
    return true;
  });
}

export async function createUser(sql: Sql, ctx: Ctx, b: { name: string; role: Role }) {
  requireRole(ctx, "owner");
  if (!["owner", "manager", "storekeeper", "cashier", "device"].includes(b?.role)) throw new HttpError(400, "bad_role", "Неизвестная роль");
  return sql.begin(async (tx) => {
    const [u] = await tx`insert into core.users (tenant_id, name, role) values (${ctx.tenantId}, ${str(b.name, "name")}, ${b.role}) returning id`;
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await tx`insert into core.api_tokens (token_hash, tenant_id, user_id) values (${await hashToken(token)}, ${ctx.tenantId}, ${u.id})`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "user", objectId: u.id, after: { role: b.role } });
    return { id: u.id, token };
  });
}

export async function createCompany(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "owner");
  const [c] = await sql`insert into core.companies (tenant_id, name, voen) values (${ctx.tenantId}, ${str(b?.name, "name")}, ${b.voen ?? null}) returning id`;
  return { id: c.id };
}

export async function closePeriod(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "owner");
  const until = b?.closed_until === null ? null : new Date(b?.closed_until);
  if (until && Number.isNaN(until.getTime())) throw new HttpError(400, "bad_date", "Неверная дата");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, id, "юрлицо");
    await tx`update core.companies set closed_until = ${until} where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "close_period", objectType: "company", objectId: id, after: b });
    return { id, closed_until: until };
  });
}

export async function createLocation(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, b?.company_id, "юрлицо");
    const [l] = await tx`insert into core.locations (tenant_id, company_id, code, name)
                         values (${ctx.tenantId}, ${b.company_id}, ${str(b.code, "code", 50)}, ${str(b.name, "name")})
                         on conflict (tenant_id, code) do nothing returning id`;
    if (!l) throw new HttpError(409, "duplicate", "Точка с таким кодом уже есть");
    return { id: l.id };
  });
}

export async function createWarehouse(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  if (!WH_KINDS.includes(b?.kind)) throw new HttpError(400, "bad_kind", "Неизвестный вид склада");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, b.company_id, "юрлицо");
    if (b.location_id) {
      const [l] = await tx`select company_id from core.locations where tenant_id = ${ctx.tenantId} and id = ${b.location_id}`;
      if (!l) throw new HttpError(400, "bad_ref", "Точка не найдена");
      if (l.company_id !== b.company_id) throw new HttpError(400, "company_mismatch", "Точка принадлежит другому юрлицу");
    }
    if (b.sales_default && !b.location_id) throw new HttpError(400, "bad_field", "Склад продаж должен быть привязан к точке");
    const [w] = await tx`insert into wh.warehouses (tenant_id, company_id, location_id, name, kind, sales_default)
                         values (${ctx.tenantId}, ${b.company_id}, ${b.location_id ?? null}, ${str(b.name, "name")}, ${b.kind}, ${!!b.sales_default})
                         returning id`;
    return { id: w.id };
  });
}

export async function createPartner(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  const kind = b?.kind ?? "supplier";
  if (!["supplier", "customer", "both"].includes(kind)) throw new HttpError(400, "bad_kind", "Неизвестный вид контрагента");
  const [p] = await sql`insert into core.partners (tenant_id, name, voen, kind) values (${ctx.tenantId}, ${str(b.name, "name")}, ${b.voen ?? null}, ${kind}) returning id`;
  return { id: p.id };
}

export async function createItem(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  if (!KINDS.includes(b?.kind)) throw new HttpError(400, "bad_kind", "Неизвестный вид товара");
  return inTx(sql, async (tx) => {
    if (b.track_units && (b.track_batches || b.track_expiry))
      throw new HttpError(400, "bad_field", "Товар с учётом по единицам не ведётся партиями со сроком годности");
    const [i] = await tx`insert into core.items (tenant_id, code, name, kind, base_uom, track_units)
                         values (${ctx.tenantId}, ${str(b.code, "code", 64)}, ${str(b.name, "name")}, ${b.kind}, ${str(b.base_uom, "base_uom", 16)}, ${!!b.track_units})
                         on conflict (tenant_id, code) do nothing returning id`;
    if (!i) throw new HttpError(409, "duplicate", "Товар с таким кодом уже есть");
    await tx`insert into wh.item_settings (item_id, tenant_id, is_alcohol, abv, track_batches, track_expiry)
             values (${i.id}, ${ctx.tenantId}, ${!!b.is_alcohol}, ${b.abv ?? null}, ${!!b.track_batches}, ${!!b.track_expiry})`;
    for (const p of b.packs ?? []) {
      const f = toMilli(p.factor);
      if (f <= 0) throw new HttpError(400, "bad_factor", "Коэффициент упаковки больше нуля");
      const [pk] = await tx`insert into core.item_packs (tenant_id, item_id, name, factor)
                            values (${ctx.tenantId}, ${i.id}, ${str(p.name, "pack.name")}, ${fromMilli(f)}) returning id`;
      if (p.barcode) await addBarcode(tx, ctx.tenantId, i.id, pk.id, p.barcode, "ean");
    }
    for (const code of b.barcodes ?? []) await addBarcode(tx, ctx.tenantId, i.id, null, code, "ean");
    if (b.weight_code) await addBarcode(tx, ctx.tenantId, i.id, null, b.weight_code, "weight");
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "item", objectId: i.id, after: b });
    const packs = await tx`select id, name, factor from core.item_packs where item_id = ${i.id} order by name`;
    return { id: i.id, packs };
  });
}

async function addBarcode(tx: Sql, tenantId: string, itemId: string, packId: string | null, code: string, kind: string) {
  const c = str(code, "barcode", 32);
  const [r] = await tx`insert into core.barcodes (tenant_id, code, item_id, pack_id, kind) values (${tenantId}, ${c}, ${itemId}, ${packId}, ${kind})
                       on conflict do nothing returning code`;
  if (!r) throw new HttpError(409, "duplicate_barcode", `Штрихкод ${c} уже занят`);
}

export async function createReason(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  const [r] = await sql`insert into wh.reasons (tenant_id, code, name) values (${ctx.tenantId}, ${str(b?.code, "code", 50)}, ${str(b.name, "name")})
                        on conflict (tenant_id, code) do update set name = excluded.name returning id`;
  return { id: r.id };
}

export async function putStockRule(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    await own(tx, "wh.warehouses", ctx.tenantId, b?.warehouse_id, "склад");
    await own(tx, "core.items", ctx.tenantId, b.item_id, "товар");
    const min = b.min_qty == null ? null : fromMilli(toMilli(b.min_qty));
    const max = b.max_qty == null ? null : fromMilli(toMilli(b.max_qty));
    await tx`insert into wh.stock_rules (tenant_id, warehouse_id, item_id, min_qty, max_qty)
             values (${ctx.tenantId}, ${b.warehouse_id}, ${b.item_id}, ${min}, ${max})
             on conflict (warehouse_id, item_id) do update set min_qty = excluded.min_qty, max_qty = excluded.max_qty`;
    return { ok: true };
  });
}

export async function putSetting(sql: Sql, ctx: Ctx, key: string, value: unknown) {
  requireRole(ctx, "manager");
  if (key !== "weight_barcode_prefixes") throw new HttpError(400, "bad_key", "Неизвестная настройка");
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && /^2\d$/.test(v)))
    throw new HttpError(400, "bad_value", "Префиксы весовых кодов: строки от 20 до 29");
  await sql`insert into core.settings (tenant_id, key, value) values (${ctx.tenantId}, ${key}, ${JSON.stringify(value)}::text::jsonb)
            on conflict (tenant_id, key) do update set value = excluded.value`;
  return { ok: true };
}

export async function createWebhook(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "owner");
  let u: URL;
  try { u = new URL(b?.url); } catch { throw new HttpError(400, "bad_url", "Неверный адрес"); }
  if (u.protocol !== "https:" && !(process.env.ALLOW_HTTP_WEBHOOKS === "1" && u.protocol === "http:"))
    throw new HttpError(400, "bad_url", "Только https");
  if (!Array.isArray(b.events) || !b.events.length || !b.events.every((e: unknown) => typeof e === "string"))
    throw new HttpError(400, "bad_events", "Нужен список событий");
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const [w] = await sql`insert into core.webhooks (tenant_id, url, secret, events) values (${ctx.tenantId}, ${u.toString()}, ${secret}, ${b.events}) returning id`;
  return { id: w.id, secret };
}

export { emit };
