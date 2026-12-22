// Карточка товара, главная, заказы поставщикам, оплаты и долги.
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";

let sql: any, w: any;
const W = "/api/wh/v1", C = "/api/core/v1";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

beforeAll(async () => { sql = await freshDb(); w = await world(sql); });
afterAll(async () => {
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  await sql.close();
});

describe("заказ поставщику", () => {
  let order: any;
  test("создание: проверки и сумма", async () => {
    expect((await w.cashier.call("POST", `${W}/purchase-orders`, {})).status).toBe(403);
    expect((await w.api.call("POST", `${W}/purchase-orders`, { partner_id: w.sup.id, warehouse_id: w.wh.id, lines: [] })).status).toBe(400);
    expect((await w.api.call("POST", `${W}/purchase-orders`, { partner_id: w.sup.id, warehouse_id: w.wh.id,
      lines: [{ item: "beer-keg", qty: 1, price: 300 }, { item: "beer-keg", qty: 1, price: 300 }] })).data.error).toBe("duplicate_item");
    order = await w.api.ok("POST", `${W}/purchase-orders`, { partner_id: w.sup.id, warehouse_id: w.wh.id, expected_at: "2026-12-24",
      lines: [{ item: "beer-keg", qty: 60, price: 300 }, { item: "efes-05", qty: 40, price: 120 }] });
    const o = await w.api.ok("GET", `${W}/purchase-orders/${order.id}`);
    expect(o).toMatchObject({ state: "ordered", total: 18000 + 4800, partner: "Pivo Distributor", expected_at: "2026-12-24" });
    expect(o.lines.map((l: any) => l.remaining)).toEqual(["60.000", "40.000"]);
  });

  test("частичная приёмка по заказу, потом остаток; лишнего не принять", async () => {
    const r1 = await w.api.ok("POST", `${W}/purchase-orders/${order.id}/receive`, { lines: [{ item: "beer-keg", qty: 30 }] });
    expect(r1.state).toBe("partial");
    expect(await stock(sql, w.wh.id, "beer-keg")).toEqual({ qty: "30.000", cost: 9000 });
    const r2 = await w.api.ok("POST", `${W}/purchase-orders/${order.id}/receive`, {});
    expect(r2.state).toBe("received");
    expect(await stock(sql, w.wh.id, "beer-keg")).toEqual({ qty: "60.000", cost: 18000 });
    expect(await stock(sql, w.wh.id, "efes-05")).toEqual({ qty: "40.000", cost: 4800 });
    expect((await w.api.call("POST", `${W}/purchase-orders/${order.id}/receive`, {})).data.error).toBe("nothing_to_receive");
    expect((await w.api.call("POST", `${W}/purchase-orders/${order.id}/receive`, { lines: [{ item: "fish", qty: 1 }] })).data.error).toBe("not_in_order");
    const o = await w.api.ok("GET", `${W}/purchase-orders/${order.id}`);
    expect(o.receipts.length).toBe(2);
    expect((await w.api.call("POST", `${W}/purchase-orders/${order.id}/cancel`)).data.error).toBe("has_receipts");
    expect((await w.api.ok("POST", `${W}/purchase-orders/${order.id}/close`)).status).toBe("closed");
    expect((await w.api.ok("GET", `${W}/purchase-orders?status=closed`)).map((x: any) => x.id)).toEqual([order.id]);
  });

  test("отмена пустого заказа; отменённая приёмка не считается полученной", async () => {
    const o2 = await w.api.ok("POST", `${W}/purchase-orders`, { partner_id: w.sup2.id, warehouse_id: w.wh.id, lines: [{ item: "fish", qty: "2.5", price: 1800 }] });
    const r = await w.api.ok("POST", `${W}/purchase-orders/${o2.id}/receive`, { lines: [{ item: "fish", qty: "2.5", price: 1900, lot_no: "F1", expires_at: "2027-02-01" }] });
    expect(r.state).toBe("received");
    await w.api.ok("POST", `${W}/docs/${r.doc_id}/cancel`);
    expect((await w.api.ok("GET", `${W}/purchase-orders/${o2.id}`)).state).toBe("ordered");
    const o3 = await w.api.ok("POST", `${W}/purchase-orders`, { partner_id: w.sup2.id, warehouse_id: w.wh2.id, lines: [{ item: "bread", qty: 1, price: 100 }] });
    expect((await w.storekeeper?.call?.("POST", `${W}/purchase-orders/${o3.id}/cancel`))?.status ?? 403).toBe(403);
    expect((await w.api.ok("POST", `${W}/purchase-orders/${o3.id}/cancel`)).status).toBe("cancelled");
    expect((await w.api.call("POST", `${W}/purchase-orders/${o3.id}/receive`, {})).status).toBe(409);
  });
});

describe("оплаты и долги", () => {
  test("долг = приход − возвраты − оплаты; история с нарастающим итогом", async () => {
    let [b] = (await w.api.ok("GET", `${C}/partner-balances`)).filter((x: any) => x.id === w.sup.id);
    expect(b).toMatchObject({ purchased: 22800, returned: 0, paid: 0, debt: 22800, open_orders: 0 });
    const ret = await w.api.ok("POST", `${W}/docs`, { type: "return_to_supplier", warehouse_from: w.wh.id, partner_id: w.sup.id, lines: [{ item: "efes-05", qty: 5 }] });
    await w.api.ok("POST", `${W}/docs/${ret.id}/post`);
    const pay = await w.api.ok("POST", `${C}/payments`, { partner_id: w.sup.id, amount: 10000, method: "cash", note: "Наличными" });
    expect((await w.cashier.call("POST", `${C}/payments`, { partner_id: w.sup.id, amount: 1 })).status).toBe(403);
    expect((await w.api.call("POST", `${C}/payments`, { partner_id: w.sup.id, amount: 0 })).status).toBe(400);
    [b] = (await w.api.ok("GET", `${C}/partner-balances`)).filter((x: any) => x.id === w.sup.id);
    expect(b).toMatchObject({ purchased: 22800, returned: 600, paid: 10000, debt: 12200 });
    const l = await w.api.ok("GET", `${C}/partners/${w.sup.id}/ledger`);
    expect(l.entries.map((e: any) => [e.kind, e.amount])).toEqual([["receipt", 9000], ["receipt", 13800], ["return", -600], ["payment", -10000]]);
    expect(l.entries.at(-1).balance).toBe(12200);
    await w.api.ok("POST", `${C}/payments/${pay.id}/cancel`);
    expect((await w.api.ok("GET", `${C}/partners/${w.sup.id}/ledger`)).partner.debt).toBe(22200);
    expect((await w.cashier.call("GET", `${C}/partner-balances`)).status).toBe(403);
  });
});

describe("товар и главная", () => {
  test("цена продажи, фото, наценка; кассир не видит себестоимость", async () => {
    expect((await w.cashier.call("PATCH", `${C}/items/${w.beer.id}`, { sale_price: 500 })).status).toBe(403);
    expect((await w.api.call("PATCH", `${C}/items/${w.beer.id}`, { photo: "javascript:alert(1)" })).data.error).toBe("bad_photo");
    expect((await w.api.call("PATCH", `${C}/items/${w.beer.id}`, { sale_price: 1.5 })).status).toBe(400);
    await w.api.ok("PATCH", `${C}/items/${w.beer.id}`, { sale_price: 500, photo: PNG });
    const d = await w.api.ok("GET", `${C}/items/${w.beer.id}`);
    expect(d).toMatchObject({ sale_price: 500, photo: PNG, avg_cost: 300, markup_pct: 66.7, last_purchase: { unit_price: 300 } });
    expect(d.stock).toEqual([expect.objectContaining({ warehouse: "Nərimanov", qty: "60.000", cost: 18000 })]);
    const c = await w.cashier.ok("GET", `${C}/items/${w.beer.id}`);
    expect(c.avg_cost).toBeUndefined(); expect(c.stock[0].cost).toBeUndefined(); expect(c.sale_price).toBe(500);
    const [s] = await w.cashier.ok("GET", `${W}/stock?warehouse_id=${w.wh.id}&item=beer-keg`);
    expect(s.retail).toBe(30000);
    expect((await w.api.ok("GET", `${C}/items?q=beer-keg`))[0]).toMatchObject({ sale_price: 500, has_photo: true });
  });

  test("главная: плитки и 14 дней; деньги только управляющему", async () => {
    await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "D1", location_id: "narimanov", lines: [{ product_id: "beer-draft-05", qty: 2, amount: 500 }] });
    const d = await w.api.ok("GET", `${W}/dashboard`);
    expect(d.days.length).toBe(14);
    const today = d.days.at(-1);
    expect(today).toMatchObject({ checks: 1, revenue: 500, sold_cost: 312, received: 18000 + 4800 });
    expect(d.tiles).toMatchObject({ stock_retail: expect.any(Number), supplier_debt: 22200 + 0, held_sales: 0, open_orders: 1 });
    expect(d.top[0]).toMatchObject({ code: "beer-draft-05", qty: "2.000", revenue: 500 });
    const c = await w.cashier.ok("GET", `${W}/dashboard`);
    expect(c.tiles.stock_cost).toBeUndefined(); expect(c.tiles.supplier_debt).toBeUndefined();
    expect(c.days.at(-1).revenue).toBeUndefined(); expect(c.days.at(-1).checks).toBe(1);
    expect((await w.api.ok("GET", `${W}/dashboard?warehouse_id=${w.wh2.id}`)).days.at(-1).checks).toBe(0);
  });
});
