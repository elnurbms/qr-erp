// 16 сценариев из раздела «Проверки и крайние случаи» спецификации + 3 сквозных правила.
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import { freshDb, world, stock, invariants, Api } from "./helpers";
import { bootstrapTenant } from "../src/core/admin";
import { deliverDue, verify } from "../src/core/webhooks";

let sql: any, w: any;
const W = "/api/wh/v1";

async function receipt(api: Api, wh: string, partner: string, lines: any[], date?: string) {
  const d = await api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh, partner_id: partner, lines, doc_date: date });
  await api.ok("POST", `${W}/docs/${d.id}/post`);
  return d.id as string;
}
const sale = (api: Api, ext: string, lines: any[], extra: any = {}) =>
  api.call("POST", `${W}/sales`, { source: "pos", external_id: ext, location_id: "narimanov", lines, ...extra });

beforeAll(async () => {
  sql = await freshDb();
  w = await world(sql);
  // стартовый запас на Nərimanov
  await receipt(w.api, w.wh.id, w.sup.id, [
    { item: "beer-keg", pack_id: w.beer.packs[0].id, qty: 4, price: 9000 },   // 120 л по 3 ман/л
    { item: "pet-1l", qty: 100, price: 20 },
    { item: "bread", qty: 10, price: 150 },
    { item: "sauce", qty: 5, price: 600 },
    { item: "efes-05", qty: 40, price: 120 },
  ], "2026-12-01T09:00:00Z");
  await receipt(w.api, w.wh.id, w.sup2.id, [{ item: "fish", qty: 10, price: 1800, lot_no: "F-1", expires_at: "2027-01-10" }], "2026-12-01T09:00:00Z");
});
afterAll(async () => {
  const inv = await invariants(sql);
  expect(inv).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  await sql.close();
});

describe("1. Продажа", () => {
  test("списание по тех. карте с модификатором и потерями", async () => {
    const before = { fish: await stock(sql, w.wh.id, "fish"), sauce: await stock(sql, w.wh.id, "sauce"), keg: await stock(sql, w.wh.id, "beer-keg") };
    const r = await sale(w.device, "S1-1", [{ product_id: "beer-draft-05", qty: 2 }, { product_id: "fish-plate", qty: 1, modifiers: ["extra-sauce"] }]);
    expect(r.status).toBe(201);
    expect(r.data.status).toBe("posted");
    expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe((+before.keg.qty - 1.04).toFixed(3)); // 2 × 0,52 брутто
    expect((await stock(sql, w.wh.id, "fish")).qty).toBe((+before.fish.qty - 0.2).toFixed(3));
    expect((await stock(sql, w.wh.id, "sauce")).qty).toBe((+before.sauce.qty - 0.06).toFixed(3)); // 0,03 + 0,03 модификатор
  });
  test("сет раскладывается через вложенные тех. карты", async () => {
    const keg = await stock(sql, w.wh.id, "beer-keg");
    await sale(w.device, "S1-2", [{ product_id: "combo", qty: 1 }]);
    expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe((+keg.qty - 0.52).toFixed(3));
  });
  test("товар без тех. карты списывается сам, навынос списывает и ПЭТ", async () => {
    const b = await stock(sql, w.wh.id, "efes-05"), p = await stock(sql, w.wh.id, "pet-1l");
    await sale(w.device, "S1-3", [{ product_id: "efes-05", qty: 3 }, { product_id: "beer-1l-togo", qty: 2 }]);
    expect((await stock(sql, w.wh.id, "efes-05")).qty).toBe((+b.qty - 3).toFixed(3));
    expect((await stock(sql, w.wh.id, "pet-1l")).qty).toBe((+p.qty - 2).toFixed(3));
  });
  test("неизвестный товар не теряет чек: строка уходит на разбор", async () => {
    const r = await sale(w.device, "S1-4", [{ product_id: "efes-05", qty: 1 }, { product_id: "no-such", qty: 1 }]);
    expect(r.data.status).toBe("posted");
    expect(r.data.unmatched).toBe(1);
    const [u] = await sql`select problem from wh.unmatched_sale_lines where product_code = 'no-such'`;
    expect(u.problem).toBe("unknown_product");
    const [e] = await sql`select count(*)::int as n from core.outbox where event = 'wh.sale.unmatched'`;
    expect(e.n).toBe(1);
  });
});

describe("2. Повторная отправка", () => {
  test("тот же номер дважды — один документ", async () => {
    const lines = [{ product_id: "efes-05", qty: 1 }];
    const b = await stock(sql, w.wh.id, "efes-05");
    const a1 = await sale(w.device, "S2-1", lines);
    const a2 = await sale(w.device, "S2-1", lines);
    expect(a1.data.id).toBe(a2.data.id);
    expect(a2.data.idempotent).toBe(true);
    expect((await stock(sql, w.wh.id, "efes-05")).qty).toBe((+b.qty - 1).toFixed(3));
  });
  test("тот же номер одновременно — одно списание", async () => {
    const b = await stock(sql, w.wh.id, "efes-05");
    const rs = await Promise.all(Array.from({ length: 8 }, () => sale(w.device, "S2-2", [{ product_id: "efes-05", qty: 1 }])));
    expect(new Set(rs.map((r) => r.data.id)).size).toBe(1);
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect((await stock(sql, w.wh.id, "efes-05")).qty).toBe((+b.qty - 1).toFixed(3));
  });
  test("тот же номер с другими строками — ошибка", async () => {
    const r = await sale(w.device, "S2-1", [{ product_id: "efes-05", qty: 2 }]);
    expect(r.status).toBe(409);
  });
});

describe("3. Одновременные продажи", () => {
  test("50 параллельных продаж с двух касс", async () => {
    const dev2 = w.device; // токены разные не обязательны: важна параллельность транзакций
    const b = await stock(sql, w.wh.id, "beer-keg");
    const rs = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      sale(i % 2 ? w.device : dev2, `S3-${i}`, [{ product_id: "beer-draft-05", qty: 1 }, { product_id: "efes-05", qty: 0.5 }])));
    expect(rs.filter((r) => r.status !== 201)).toEqual([]);
    expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe((+b.qty - 50 * 0.52).toFixed(3));
  });
});

describe("4. Работа без интернета", () => {
  test("продажи приходят позже приёмки, остаток на дату считается по времени чека", async () => {
    const t1 = "2026-12-10T10:00:00Z", t2 = "2026-12-10T12:00:00Z", t3 = "2026-12-10T14:00:00Z";
    const before = await w.api.ok("GET", `${W}/stock?warehouse_id=${w.wh.id}&item=bread&at=2026-12-10T09:00:00Z`);
    await receipt(w.api, w.wh.id, w.sup.id, [{ item: "bread", qty: 2, price: 150 }], t2);
    // чеки 10:00 и 14:00 приходят после приёмки 12:00
    await sale(w.device, "S4-1", [{ product_id: "fish-plate", qty: 2 }], { sold_at: t1 });
    await sale(w.device, "S4-2", [{ product_id: "fish-plate", qty: 2 }], { sold_at: t3 });
    const at = async (t: string) => (await w.api.ok("GET", `${W}/stock?warehouse_id=${w.wh.id}&item=bread&at=${t}`))[0].qty;
    const b0 = +before[0].qty;
    expect(await at("2026-12-10T11:00:00Z")).toBe((b0 - 0.1).toFixed(3));
    expect(await at("2026-12-10T13:00:00Z")).toBe((b0 - 0.1 + 2).toFixed(3));
    expect(await at("2026-12-10T15:00:00Z")).toBe((b0 - 0.2 + 2).toFixed(3));
  });
});

describe("5. Отрицательный остаток", () => {
  test("продажа при нуле проходит, событие уходит, приход закрывает минус без минусовой себестоимости", async () => {
    const it = await w.api.ok("POST", "/api/core/v1/items", { code: "chips", name: "Чипсы", kind: "goods", base_uom: "pcs" });
    const r = await sale(w.device, "S5-1", [{ product_id: "chips", qty: 3 }]);
    expect(r.data.status).toBe("posted");
    expect((await stock(sql, w.wh.id, "chips")).qty).toBe("-3.000");
    const [e] = await sql`select count(*)::int n from core.outbox where event = 'wh.stock.negative' and payload->>'item_id' = ${it.id}`;
    expect(e.n).toBe(1);
    await receipt(w.api, w.wh.id, w.sup.id, [{ item: "chips", qty: 5, price: 100 }]);
    const s = await stock(sql, w.wh.id, "chips");
    expect(s.qty).toBe("2.000");
    expect(s.cost).toBe(200);
    await sale(w.device, "S5-2", [{ product_id: "chips", qty: 2 }]);
    expect(await stock(sql, w.wh.id, "chips")).toEqual({ qty: "0.000", cost: 0 });
    await sale(w.device, "S5-3", [{ product_id: "chips", qty: 1 }]); // в минус по последней цене
    const s2 = await stock(sql, w.wh.id, "chips");
    expect(s2.qty).toBe("-1.000");
    expect(Number.isFinite(s2.cost)).toBe(true);
    expect(s2.cost).toBe(-100);
  });
});

describe("6. Отмена и возврат чека", () => {
  test("отмена возвращает ровно списанное, даже после смены тех. карты; повторная отмена ничего не меняет", async () => {
    const b = await stock(sql, w.wh.id, "beer-keg");
    await sale(w.device, "S6-1", [{ product_id: "beer-draft-05", qty: 3 }], { sold_at: "2026-12-15T10:00:00Z" });
    await w.api.ok("PUT", `${W}/recipes/beer-draft-05`, { valid_from: "2026-12-15T11:00:00Z", yield_qty: 1, lines: [{ item: "beer-keg", qty_net: "0.5", qty_gross: "0.55" }] });
    const c1 = await w.cashier.call("DELETE", `${W}/sales/pos/S6-1`);
    expect(c1.status).toBe(200);
    expect(await stock(sql, w.wh.id, "beer-keg")).toEqual(b);
    const c2 = await w.cashier.call("DELETE", `${W}/sales/pos/S6-1`);
    expect(c2.data.already).toBe(true);
    expect(await stock(sql, w.wh.id, "beer-keg")).toEqual(b);
    // продажа после смены карты идёт по новой версии
    await sale(w.device, "S6-1b", [{ product_id: "beer-draft-05", qty: 1 }], { sold_at: "2026-12-15T12:00:00Z" });
    expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe((+b.qty - 0.55).toFixed(3));
  });
  test("возврат больше проданного отклоняется; частичные возвраты в сумме дают ровно списанное", async () => {
    const b = await stock(sql, w.wh.id, "sauce");
    await sale(w.device, "S6-2", [{ product_id: "extra-sauce", qty: 3 }]);
    expect((await w.cashier.call("POST", `${W}/sales/pos/S6-2/returns`, { external_id: "R1", lines: [{ product_id: "extra-sauce", qty: 4 }] })).status).toBe(409);
    for (const n of ["R2", "R3", "R4"])
      expect((await w.cashier.call("POST", `${W}/sales/pos/S6-2/returns`, { external_id: n, lines: [{ product_id: "extra-sauce", qty: 1 }] })).status).toBe(201);
    expect(await stock(sql, w.wh.id, "sauce")).toEqual(b);
    expect((await w.cashier.call("POST", `${W}/sales/pos/S6-2/returns`, { external_id: "R5", lines: [{ product_id: "extra-sauce", qty: 1 }] })).status).toBe(409);
    expect((await w.cashier.call("DELETE", `${W}/sales/pos/S6-2`)).status).toBe(409); // есть возвраты
  });
  test("вскрытый товар: возврат без возврата на склад", async () => {
    const b = await stock(sql, w.wh.id, "efes-05");
    await sale(w.device, "S6-3", [{ product_id: "efes-05", qty: 2 }]);
    await w.cashier.ok("POST", `${W}/sales/pos/S6-3/returns`, { external_id: "R6", lines: [{ product_id: "efes-05", qty: 1, to_stock: false }] });
    expect((await stock(sql, w.wh.id, "efes-05")).qty).toBe((+b.qty - 2).toFixed(3));
  });
});

describe("7. Приёмка", () => {
  test("упаковки пересчитываются в базовую единицу, средняя себестоимость верна", async () => {
    const it = await w.api.ok("POST", "/api/core/v1/items", { code: "nuts", name: "Орехи", kind: "goods", base_uom: "kg",
      packs: [{ name: "Пачка 0,15", factor: "0.15" }] });
    await receipt(w.api, w.wh.id, w.sup.id, [{ item: "nuts", pack_id: it.packs[0].id, qty: 7, price: 250 }]); // 1,05 кг за 17,50
    expect(await stock(sql, w.wh.id, "nuts")).toEqual({ qty: "1.050", cost: 1750 });
    await receipt(w.api, w.wh.id, w.sup.id, [{ item: "nuts", qty: "0.95", price: 2000 }]); // 0,95 кг за 19,00
    expect(await stock(sql, w.wh.id, "nuts")).toEqual({ qty: "2.000", cost: 3650 });
    await sale(w.device, "S7-1", [{ product_id: "nuts", qty: 1 }]);
    expect(await stock(sql, w.wh.id, "nuts")).toEqual({ qty: "1.000", cost: 1825 });
  });
  test("приёмка без цены и с дробью мельче 0,001 отклоняется", async () => {
    expect((await w.api.call("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [{ item: "nuts", qty: 1 }] })).status).toBe(400);
    expect((await w.api.call("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [{ item: "nuts", qty: "0.0005", price: 1 }] })).status).toBe(400);
  });
});

describe("8. Отмена приёмки", () => {
  test("разрешена после продажи: остаток в минус с предупреждением, в аудите видно, кто отменил", async () => {
    await w.api.ok("POST", "/api/core/v1/items", { code: "cola", name: "Кола", kind: "goods", base_uom: "pcs" });
    const id = await receipt(w.api, w.wh.id, w.sup.id, [{ item: "cola", qty: 5, price: 80 }]);
    await sale(w.device, "S8-1", [{ product_id: "cola", qty: 3 }]);
    await w.manager.ok("POST", `${W}/docs/${id}/cancel`);
    expect((await stock(sql, w.wh.id, "cola")).qty).toBe("-3.000");
    const [a] = await sql`select u.role from core.audit_log l join core.users u on u.id = l.user_id where l.object_id = ${id} and l.action = 'cancel'`;
    expect(a.role).toBe("manager");
    expect((await w.manager.call("POST", `${W}/docs/${id}/cancel`)).data.already).toBe(true);
  });
});

describe("9. Списание и возврат поставщику", () => {
  test("списание без причины не создаётся", async () => {
    const r = await w.api.call("POST", `${W}/docs`, { type: "write_off", warehouse_from: w.wh.id, lines: [{ item: "bread", qty: 1 }] });
    expect(r.status).toBe(400);
    expect(r.data.error).toBe("no_reason");
  });
  test("возврат поставщику только из его партий и не больше принятого", async () => {
    await w.api.ok("POST", "/api/core/v1/items", { code: "olive", name: "Оливки", kind: "goods", base_uom: "pcs" });
    await receipt(w.api, w.wh.id, w.sup.id, [{ item: "olive", qty: 4, price: 100, lot_no: "A" }]);
    await receipt(w.api, w.wh.id, w.sup2.id, [{ item: "olive", qty: 6, price: 300, lot_no: "B" }]);
    const big = await w.api.ok("POST", `${W}/docs`, { type: "return_to_supplier", warehouse_from: w.wh.id, partner_id: w.sup.id, lines: [{ item: "olive", qty: 5 }] });
    expect((await w.api.call("POST", `${W}/docs/${big.id}/post`)).status).toBe(409);
    const ok = await w.api.ok("POST", `${W}/docs`, { type: "return_to_supplier", warehouse_from: w.wh.id, partner_id: w.sup.id, lines: [{ item: "olive", qty: 3 }] });
    await w.api.ok("POST", `${W}/docs/${ok.id}/post`);
    const ms = await sql`select b.lot_no, m.cost from wh.moves m join wh.batches b on b.id = m.batch_id where m.doc_id = ${ok.id}`;
    expect(ms.map((m: any) => m.lot_no)).toEqual(["A"]);
    expect(Number(ms[0].cost)).toBe(-300); // по цене партии поставщика, а не по средней склада
  });
});

describe("10. Перемещение", () => {
  test("в пути нет ни на одной точке; недостача при приёмке; себестоимость едет с товаром", async () => {
    const from0 = await stock(sql, w.wh.id, "efes-05"), to0 = await stock(sql, w.wh2.id, "efes-05");
    const d = await w.api.ok("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "efes-05", qty: 10 }] });
    await w.api.ok("POST", `${W}/docs/${d.id}/post`);
    const from1 = await stock(sql, w.wh.id, "efes-05");
    expect(from1.qty).toBe((+from0.qty - 10).toFixed(3));
    expect(await stock(sql, w.wh2.id, "efes-05")).toEqual(to0);
    const sentCost = from0.cost - from1.cost;
    const rcv = await w.cashier.ok("POST", `${W}/transfers/${d.id}/receive`, { lines: [{ item: "efes-05", qty: 9 }] });
    const to1 = await stock(sql, w.wh2.id, "efes-05");
    expect(to1.qty).toBe((+to0.qty + 9).toFixed(3));
    expect(to1.cost - to0.cost + rcv.shortage_cost).toBe(sentCost);
    const [t] = await sql`select b.qty from wh.balances b join wh.warehouses w on w.id = b.warehouse_id
                          join core.items i on i.id = b.item_id where w.kind = 'transit' and i.code = 'efes-05'`;
    expect(t.qty).toBe("0.000");
    expect((await w.manager.call("POST", `${W}/docs/${d.id}/cancel`)).status).toBe(409); // уже принято
  });
  test("в тот же склад и больше отправленного — нельзя", async () => {
    expect((await w.api.call("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh.id, lines: [{ item: "bread", qty: 1 }] })).status).toBe(400);
    const d = await w.api.ok("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "bread", qty: 1 }] });
    await w.api.ok("POST", `${W}/docs/${d.id}/post`);
    expect((await w.cashier.call("POST", `${W}/transfers/${d.id}/receive`, { lines: [{ item: "bread", qty: 2 }] })).status).toBe(409);
  });
});

describe("11. Инвентаризация", () => {
  test("продажи во время подсчёта учитываются, неподсчитанное не обнуляется, вторую начать нельзя", async () => {
    await receipt(w.api, w.wh.id, w.sup.id, [{ item: "efes-05", qty: 50, price: 120 }]);
    const c = await w.api.ok("POST", `${W}/counts`, { warehouse_id: w.wh.id, blind: true });
    expect((await w.api.call("POST", `${W}/counts`, { warehouse_id: w.wh.id })).status).toBe(409);
    await Bun.sleep(5);
    const tCount = new Date().toISOString();
    await Bun.sleep(5);
    const book = +(await w.api.ok("GET", `${W}/stock?warehouse_id=${w.wh.id}&item=efes-05&at=${tCount}`))[0].qty;
    // насчитали на 1 меньше учёта (недостача 1), потом во время подсчёта продали ещё 2
    await w.cashier.ok("PUT", `${W}/counts/${c.id}/lines`, { lines: [{ item: "efes-05", counted_qty: book - 1, counted_at: tCount }] });
    await sale(w.device, "S11-1", [{ product_id: "efes-05", qty: 2 }]);
    const view = await w.cashier.ok("GET", `${W}/counts/${c.id}`);
    expect(view.lines[0].book_qty).toBeUndefined(); // слепая для кассира
    const bread = await stock(sql, w.wh.id, "bread");
    const res = await w.manager.ok("POST", `${W}/counts/${c.id}/complete`);
    expect((await stock(sql, w.wh.id, "efes-05")).qty).toBe((book - 1 - 2).toFixed(3));
    expect(await stock(sql, w.wh.id, "bread")).toEqual(bread);
    expect(res.shortage_cost).toBeGreaterThan(0);
    expect((await w.manager.call("POST", `${W}/counts/${c.id}/complete`)).data.already).toBe(true);
  });
});

describe("12. Тех. карты", () => {
  test("сама в себе, цикл через сет и нулевой выход отклоняются", async () => {
    expect((await w.api.call("PUT", `${W}/recipes/combo`, { valid_from: "2026-01-01", yield_qty: 1, lines: [{ item: "combo", qty_net: 1 }] })).data.error).toBe("recipe_cycle");
    expect((await w.api.call("PUT", `${W}/recipes/beer-draft-05`, { valid_from: "2026-01-02", yield_qty: 1, lines: [{ item: "combo", qty_net: 1 }] })).data.error).toBe("recipe_cycle");
    expect((await w.api.call("PUT", `${W}/recipes/fish-plate`, { valid_from: "2026-01-02", yield_qty: 0, lines: [{ item: "fish", qty_net: 1 }] })).data.error).toBe("bad_yield");
  });
});

describe("13. Единицы и округление", () => {
  test("три порции по 0,333 л дают ровно 0,999 л", async () => {
    await w.api.ok("POST", "/api/core/v1/items", { code: "shot", name: "Порция 0,333", kind: "dish", base_uom: "pcs" });
    await w.api.ok("PUT", `${W}/recipes/shot`, { valid_from: "2026-01-01", yield_qty: 1, lines: [{ item: "beer-keg", qty_net: "0.333" }] });
    const b = await stock(sql, w.wh.id, "beer-keg");
    for (const i of [1, 2, 3]) await sale(w.device, `S13-${i}`, [{ product_id: "shot", qty: 1 }]);
    expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe((Math.round((+b.qty - 0.999) * 1000) / 1000).toFixed(3));
  });
  test("весовой штрихкод читает вес, чужой контрольный разряд — нет", async () => {
    await w.api.ok("PUT", "/api/core/v1/settings/weight_barcode_prefixes", { value: ["21"] });
    // 21 00042 00350 + контрольная цифра
    const body = "210004200350";
    const sum = body.split("").reduce((a, x, i) => a + +x * (i % 2 ? 3 : 1), 0);
    const code = body + ((10 - (sum % 10)) % 10);
    const r = await w.device.ok("GET", `${W}/barcodes/${code}`);
    expect(r.code).toBe("fish");
    expect(r.qty).toBe("0.350");
    const bad = body + ((Number(code.at(-1)) + 1) % 10);
    expect((await w.device.call("GET", `${W}/barcodes/${bad}`)).status).toBe(404);
    expect((await w.device.ok("GET", `${W}/barcodes/14690000000019`)).code).toBe("efes-05");
  });
});

describe("14. Закрытый период", () => {
  test("документ задним числом — только владелец; продажа за закрытый день не теряется", async () => {
    await w.api.ok("PUT", `/api/core/v1/companies/${w.co.id}/closed-until`, { closed_until: "2026-12-05T23:59:59Z" });
    const d = await w.manager.ok("POST", `${W}/docs`, { type: "surplus", warehouse_to: w.wh.id, doc_date: "2026-12-04T10:00:00Z", lines: [{ item: "bread", qty: 1, price: 150 }] });
    expect((await w.manager.call("POST", `${W}/docs/${d.id}/post`)).data.error).toBe("period_closed");
    expect((await w.api.call("POST", `${W}/docs/${d.id}/post`)).status).toBe(200);
    const s = await sale(w.device, "S14-1", [{ product_id: "efes-05", qty: 1 }], { sold_at: "2026-12-05T20:00:00Z" });
    expect(s.data.status).toBe("held");
    const [m] = await sql`select count(*)::int n from wh.moves where doc_id = ${s.data.id}`;
    expect(m.n).toBe(0);
    await w.api.ok("PUT", `/api/core/v1/companies/${w.co.id}/closed-until`, { closed_until: null });
  });
});

describe("15. Права", () => {
  test("кассир не проводит списание и не видит себестоимость", async () => {
    const d = await w.api.ok("POST", `${W}/docs`, { type: "write_off", warehouse_from: w.wh.id, reason: "damage", lines: [{ item: "efes-05", qty: 1 }] });
    expect((await w.cashier.call("POST", `${W}/docs/${d.id}/post`)).status).toBe(403);
    expect((await w.cashier.call("POST", `${W}/docs`, { type: "write_off", warehouse_from: w.wh.id, reason: "damage", lines: [{ item: "efes-05", qty: 1 }] })).status).toBe(403);
    const st = await w.cashier.ok("GET", `${W}/stock?warehouse_id=${w.wh.id}`);
    expect(st.length).toBeGreaterThan(0);
    expect(st.every((r: any) => r.cost === undefined)).toBe(true);
    expect((await w.manager.call("POST", `${W}/docs/${d.id}/post`)).status).toBe(200);
  });
  test("чужой аккаунт не видит и не трогает наши данные", async () => {
    const other = await bootstrapTenant(sql, "Другая компания", "Чужой");
    const api2 = new Api(sql, other.token);
    expect(await api2.ok("GET", `${W}/stock`)).toEqual([]);
    expect((await api2.call("GET", `${W}/stock?warehouse_id=${w.wh.id}`)).status).toBe(404);
    expect((await api2.call("DELETE", `${W}/sales/pos/S1-1`)).status).toBe(404);
    expect((await api2.call("POST", `${W}/sales`, { source: "pos", external_id: "X", location_id: "narimanov", lines: [{ product_id: "efes-05", qty: 1 }] })).status).toBe(400);
    expect((await api2.call("GET", `${W}/barcodes/4690000000012`)).status).toBe(404);
    expect((await new Api(sql, "wrong").call("GET", `${W}/stock`)).status).toBe(401);
  });
});

describe("16. Вебхуки", () => {
  test("получатель недоступен — повтор; доставка один раз по id; чужая подпись отклоняется", async () => {
    process.env.ALLOW_HTTP_WEBHOOKS = "1";
    const hook = await w.api.ok("POST", "/api/core/v1/webhooks", { url: "http://receiver.test/hook", events: ["wh.stock.changed"] });
    let fail = true;
    const got: Array<{ id: string; body: string; sig: string }> = [];
    const fake = (async (_u: string, init: any) => {
      if (fail) return new Response("down", { status: 503 });
      got.push({ id: init.headers["x-qr-event-id"], body: init.body, sig: init.headers["x-qr-signature"] });
      return new Response("ok");
    }) as any;
    await sale(w.device, "S16-1", [{ product_id: "efes-05", qty: 1 }]);
    const r1 = await deliverDue(sql, fake);
    expect(r1.delivered).toBe(0);
    await sql`update core.outbox_deliveries set next_attempt_at = now() where delivered_at is null`;
    fail = false;
    await deliverDue(sql, fake);
    expect(got.length).toBe(1);
    await sql`update core.outbox_deliveries set next_attempt_at = now() where delivered_at is null`;
    await deliverDue(sql, fake);
    expect(got.length).toBe(1);
    expect(await verify(hook.secret, got[0].body, got[0].sig)).toBe(true);
    expect(await verify("другой-ключ", got[0].body, got[0].sig)).toBe(false);
    expect(await verify(hook.secret, got[0].body + " ", got[0].sig)).toBe(false);
  });
});

describe("Сквозные правила", () => {
  test("журнал движений нельзя изменить или удалить", async () => {
    await expect(sql`update wh.moves set qty = 1 where id = (select min(id) from wh.moves)`).rejects.toThrow();
    await expect(sql`delete from wh.moves where id = (select min(id) from wh.moves)`).rejects.toThrow();
    await expect(sql`delete from core.audit_log`).rejects.toThrow();
  });
  test("остатки = сумма движений, партии сходятся, у черновиков нет движений", async () => {
    expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  });
});
