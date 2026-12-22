import { connect, type Sql } from "../src/db";
import { migrate } from "../src/migrate";
import { makeHandler } from "../src/http";
import { bootstrapTenant } from "../src/core/admin";

export const DB = process.env.TEST_DATABASE_URL ?? "postgres://erp@localhost:5433/erp_test";

export async function freshDb(): Promise<Sql> {
  const sql = connect(DB);
  await sql.unsafe(`drop schema if exists wh cascade; drop schema if exists core cascade; drop table if exists public.schema_migrations;`);
  await migrate(sql);
  return sql;
}

export class Api {
  handler: (r: Request) => Promise<Response>;
  constructor(public sql: Sql, public token: string) { this.handler = makeHandler(sql); }
  as(token: string) { return new Api(this.sql, token); }
  async call(method: string, path: string, body?: unknown) {
    const res = await this.handler(new Request("http://t" + path, {
      method, headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const data: any = await res.json();
    return { status: res.status, data };
  }
  async ok(method: string, path: string, body?: unknown) {
    const r = await this.call(method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }
}

/** Точка Nərimanov со складом продаж, пиво на розлив в кеге, тарелка рыбы, соус и т.д. */
export async function world(sql: Sql) {
  const t = await bootstrapTenant(sql, "Тестовая группа", "Владелец");
  const api = new Api(sql, t.token);
  const co = await api.ok("POST", "/api/core/v1/companies", { name: "ALEN TRADE", voen: "1234567890" });
  const loc = await api.ok("POST", "/api/core/v1/locations", { company_id: co.id, code: "narimanov", name: "Pivə Zakuska Nərimanov" });
  const loc2 = await api.ok("POST", "/api/core/v1/locations", { company_id: co.id, code: "yasamal", name: "Pivə Zakuska Yasamal" });
  const wh = await api.ok("POST", "/api/wh/v1/warehouses", { company_id: co.id, location_id: loc.id, name: "Nərimanov", kind: "store", sales_default: true });
  const wh2 = await api.ok("POST", "/api/wh/v1/warehouses", { company_id: co.id, location_id: loc2.id, name: "Yasamal", kind: "store", sales_default: true });
  const sup = await api.ok("POST", "/api/core/v1/partners", { name: "Pivo Distributor", voen: "111" });
  const sup2 = await api.ok("POST", "/api/core/v1/partners", { name: "Fish LLC" });
  const beer = await api.ok("POST", "/api/core/v1/items", { code: "beer-keg", name: "Пиво разливное", kind: "goods", base_uom: "l",
    is_alcohol: true, packs: [{ name: "Кег 30 л", factor: "30" }] });
  const pet = await api.ok("POST", "/api/core/v1/items", { code: "pet-1l", name: "ПЭТ 1 л", kind: "consumable", base_uom: "pcs" });
  const fish = await api.ok("POST", "/api/core/v1/items", { code: "fish", name: "Рыба вяленая", kind: "ingredient", base_uom: "kg", track_batches: true, track_expiry: true, weight_code: "2100042" });
  const bread = await api.ok("POST", "/api/core/v1/items", { code: "bread", name: "Хлеб", kind: "ingredient", base_uom: "kg" });
  const sauce = await api.ok("POST", "/api/core/v1/items", { code: "sauce", name: "Соус", kind: "ingredient", base_uom: "kg" });
  const bottle = await api.ok("POST", "/api/core/v1/items", { code: "efes-05", name: "Efes 0,5 бут.", kind: "goods", base_uom: "pcs", barcodes: ["4690000000012"],
    packs: [{ name: "Ящик 20", factor: "20", barcode: "14690000000019" }] });
  for (const d of [
    { code: "beer-draft-05", name: "Пиво 0,5", kind: "dish" }, { code: "beer-1l-togo", name: "Пиво 1 л навынос", kind: "dish" },
    { code: "fish-plate", name: "Тарелка рыбы", kind: "dish" }, { code: "extra-sauce", name: "Доп. соус", kind: "dish" },
    { code: "combo", name: "Сет пиво+рыба", kind: "kit" },
  ]) await api.ok("POST", "/api/core/v1/items", { ...d, base_uom: "pcs" });
  const T0 = "2026-01-01T00:00:00Z";
  await api.ok("PUT", "/api/wh/v1/recipes/beer-draft-05", { valid_from: T0, yield_qty: 1, lines: [{ item: "beer-keg", qty_net: "0.5", qty_gross: "0.52" }] });
  await api.ok("PUT", "/api/wh/v1/recipes/beer-1l-togo", { valid_from: T0, yield_qty: 1, lines: [{ item: "beer-keg", qty_net: "1", qty_gross: "1.04" }, { item: "pet-1l", qty_net: 1 }] });
  await api.ok("PUT", "/api/wh/v1/recipes/fish-plate", { valid_from: T0, yield_qty: 1, lines: [{ item: "fish", qty_net: "0.15", qty_gross: "0.2" }, { item: "bread", qty_net: "0.05" }, { item: "sauce", qty_net: "0.03" }] });
  await api.ok("PUT", "/api/wh/v1/recipes/extra-sauce", { valid_from: T0, yield_qty: 1, lines: [{ item: "sauce", qty_net: "0.03" }] });
  await api.ok("PUT", "/api/wh/v1/recipes/combo", { valid_from: T0, yield_qty: 1, lines: [{ item: "beer-draft-05", qty_net: 1 }, { item: "fish-plate", qty_net: 1 }] });
  for (const c of ["damage", "expired", "foam", "tasting", "return"]) await api.ok("POST", "/api/wh/v1/reasons", { code: c, name: c });
  const manager = await api.ok("POST", "/api/core/v1/users", { name: "Менеджер", role: "manager" });
  const cashier = await api.ok("POST", "/api/core/v1/users", { name: "Кассир", role: "cashier" });
  const device = await api.ok("POST", "/api/core/v1/users", { name: "Касса 1", role: "device" });
  return { t, api, co, loc, loc2, wh, wh2, sup, sup2, beer, pet, fish, bread, sauce, bottle,
           manager: api.as(manager.token), cashier: api.as(cashier.token), device: api.as(device.token) };
}

export async function stock(sql: Sql, warehouseId: string, code: string) {
  const [r] = await sql`select b.qty, b.cost from wh.balances b join core.items i on i.id = b.item_id
                        where b.warehouse_id = ${warehouseId} and i.code = ${code}`;
  return r ? { qty: r.qty as string, cost: Number(r.cost) } : { qty: "0.000", cost: 0 };
}

/** Три сквозных правила спецификации */
export async function invariants(sql: Sql) {
  const bad = await sql`
    select b.warehouse_id, b.item_id, b.qty, b.cost, coalesce(m.q, 0) as mq, coalesce(m.c, 0) as mc
    from wh.balances b left join (select warehouse_id, item_id, sum(qty) q, sum(cost) c from wh.moves group by 1, 2) m
      on m.warehouse_id = b.warehouse_id and m.item_id = b.item_id
    where b.qty <> coalesce(m.q, 0) or b.cost <> coalesce(m.c, 0)`;
  const badBatch = await sql`
    select s.* from wh.batch_stock s left join (select warehouse_id, batch_id, sum(qty) q from wh.moves where batch_id is not null group by 1, 2) m
      on m.warehouse_id = s.warehouse_id and m.batch_id = s.batch_id where s.qty <> coalesce(m.q, 0)`;
  const orphan = await sql`select m.id from wh.moves m join wh.docs d on d.id = m.doc_id where d.status in ('draft','held')`;
  const posCostNeg = await sql`select * from wh.balances where qty > 0 and cost < 0`;
  return { bad: bad.length, badBatch: badBatch.length, orphan: orphan.length, posCostNeg: posCostNeg.length };
}
