// Списки для экранов и сама страница: права, скрытие себестоимости, поиск, фильтры, заголовки безопасности.
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import { freshDb, world, invariants } from "./helpers";

let sql: any, w: any;
const W = "/api/wh/v1", C = "/api/core/v1";

beforeAll(async () => {
  sql = await freshDb();
  w = await world(sql);
  const r = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, order_ref: "INV-7",
    lines: [{ item: "beer-keg", qty: 2, pack_id: (await sql`select id from core.item_packs where name = 'Кег 30 л'`)[0].id, price: 9000 },
            { item: "fish", qty: "1.5", price: 1800, lot_no: "L1", expires_at: "2027-01-10" }] });
  await w.api.ok("POST", `${W}/docs/${r.id}/post`);
  await w.api.ok("POST", `${W}/docs`, { type: "write_off", warehouse_from: w.wh.id, reason: "foam", lines: [{ item: "beer-keg", qty: 1 }] });
  const t = await w.api.ok("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "beer-keg", qty: 10 }] });
  await w.api.ok("POST", `${W}/docs/${t.id}/post`);
});
afterAll(async () => {
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  await sql.close();
});

describe("справочники", () => {
  test("me: имя, роль, аккаунт; без токена 401", async () => {
    expect(await w.api.ok("GET", `${C}/me`)).toMatchObject({ name: "Владелец", role: "owner", tenant: "Тестовая группа", can_see_cost: true });
    expect(await w.cashier.ok("GET", `${C}/me`)).toMatchObject({ role: "cashier", can_see_cost: false });
    expect((await w.api.as("nope").call("GET", `${C}/me`)).status).toBe(401);
  });

  test("склады без служебного «В пути», с точкой и юрлицом", async () => {
    const list = await w.cashier.ok("GET", `${W}/warehouses`);
    expect(list.map((x: any) => x.name)).toEqual(["Nərimanov", "Yasamal"]);
    expect(list[0]).toMatchObject({ kind: "store", sales_default: true, company: "ALEN TRADE", location: "Pivə Zakuska Nərimanov" });
  });

  test("товары: поиск по названию, коду и штрихкоду, упаковки и признак тех. карты", async () => {
    const all = await w.cashier.ok("GET", `${C}/items`);
    expect(all.length).toBe(11);
    const beer = (await w.cashier.ok("GET", `${C}/items?q=${encodeURIComponent("разлив")}`));
    expect(beer.map((x: any) => x.code)).toEqual(["beer-keg"]);
    expect(beer[0].packs).toEqual([expect.objectContaining({ name: "Кег 30 л", factor: "30.000" })]);
    expect((await w.cashier.ok("GET", `${C}/items?q=4690000000012`)).map((x: any) => x.code)).toEqual(["efes-05"]);
    expect((await w.cashier.ok("GET", `${C}/items?q=COMBO`))[0]).toMatchObject({ code: "combo", has_recipe: true });
    expect(await w.cashier.ok("GET", `${C}/items?q=${encodeURIComponent("%")}`)).toEqual([]); // % не работает как шаблон
    expect((await w.cashier.call("GET", `${C}/items?limit=0`)).status).toBe(400);
  });

  test("тех. карта товара", async () => {
    const [it] = await w.cashier.ok("GET", `${C}/items?q=fish-plate`);
    const r = await w.cashier.ok("GET", `${C}/items/${it.id}/recipe`);
    expect(r.lines.map((l: any) => [l.code, l.qty_gross])).toEqual([["sauce", "0.030"], ["fish", "0.200"], ["bread", "0.050"]].sort((a, b) => {
      const n: any = { sauce: "Соус", fish: "Рыба вяленая", bread: "Хлеб" }; return n[a[0]].localeCompare(n[b[0]], "ru");
    }));
    expect(await w.cashier.ok("GET", `${C}/items/${(await w.cashier.ok("GET", `${C}/items?q=pet-1l`))[0].id}/recipe`)).toBeNull();
  });

  test("поставщики только кладовщику и выше, сотрудники только владельцу", async () => {
    expect((await w.cashier.call("GET", `${C}/partners`)).status).toBe(403);
    expect((await w.api.ok("GET", `${C}/partners`)).length).toBe(2);
    expect((await w.manager.call("GET", `${C}/users`)).status).toBe(403);
    expect((await w.api.ok("GET", `${C}/users`)).map((u: any) => u.role).sort()).toEqual(["cashier", "device", "manager", "owner"]);
  });

  test("чужой аккаунт ничего не видит", async () => {
    const { bootstrapTenant } = await import("../src/core/admin");
    const other = await bootstrapTenant(sql, "Чужие", "Кто-то");
    const o = w.api.as(other.token);
    expect(await o.ok("GET", `${W}/warehouses`)).toEqual([]);
    expect(await o.ok("GET", `${C}/items`)).toEqual([]);
    expect(await o.ok("GET", `${W}/docs`)).toEqual([]);
    const [d] = await w.api.ok("GET", `${W}/docs?limit=1`);
    expect((await o.call("GET", `${W}/docs/${d.id}`)).status).toBe(404);
  });
});

describe("документы", () => {
  test("список: новые сверху, фильтры по типу, статусу и складу, страницы", async () => {
    const all = await w.api.ok("GET", `${W}/docs`);
    expect(all.map((d: any) => d.type)).toEqual(["transfer", "write_off", "receipt"]);
    expect(all[0]).toMatchObject({ status: "posted", warehouse_from: "Nərimanov", warehouse_to: "Yasamal", received: false, lines: 1 });
    expect(all[1]).toMatchObject({ status: "draft", reason: "foam" });
    expect(all[2]).toMatchObject({ partner: "Pivo Distributor", order_ref: "INV-7", total: 2 * 9000 + 2700 });
    expect((await w.api.ok("GET", `${W}/docs?status=draft`)).map((d: any) => d.type)).toEqual(["write_off"]);
    expect((await w.api.ok("GET", `${W}/docs?type=receipt`)).length).toBe(1);
    expect((await w.api.ok("GET", `${W}/docs?warehouse_id=${w.wh2.id}`)).map((d: any) => d.type)).toEqual(["transfer"]);
    const page2 = await w.api.ok("GET", `${W}/docs?limit=1&before=${all[0].number}`);
    expect(page2.map((d: any) => d.id)).toEqual([all[1].id]);
    expect((await w.api.call("GET", `${W}/docs?type=bogus`)).status).toBe(400);
  });

  test("кассир не видит сумм и себестоимости", async () => {
    const [r] = await w.cashier.ok("GET", `${W}/docs?type=receipt`);
    expect(r.total).toBeUndefined();
    const d = await w.cashier.ok("GET", `${W}/docs/${r.id}`);
    expect(d.lines[0].price).toBeUndefined();
    expect(d.lines[0].cost).toBeUndefined();
  });

  test("документ со строками: упаковка, партия, срок, сумма и себестоимость", async () => {
    const [r] = await w.api.ok("GET", `${W}/docs?type=receipt`);
    const d = await w.api.ok("GET", `${W}/docs/${r.id}`);
    expect(d.lines).toEqual([
      expect.objectContaining({ code: "beer-keg", qty: "2.000", qty_base: "60.000", pack: "Кег 30 л", price: 9000, sum: 18000, cost: 18000 }),
      expect.objectContaining({ code: "fish", qty: "1.500", lot_no: "L1", expires_at: "2027-01-10", price: 1800, sum: 2700, cost: 2700 }),
    ]);
    expect((await w.api.call("GET", `${W}/docs/not-a-uuid`)).status).toBe(404);
  });

  test("после приёма перемещение помечено принятым", async () => {
    const [t] = await w.api.ok("GET", `${W}/docs?type=transfer`);
    await w.cashier.ok("POST", `${W}/transfers/${t.id}/receive`, { lines: [{ item: "beer-keg", qty: 10 }] });
    expect((await w.api.ok("GET", `${W}/docs/${t.id}`)).received).toBe(true);
  });

  test("инвентаризации и минимумы", async () => {
    const c = await w.api.ok("POST", `${W}/counts`, { warehouse_id: w.wh.id, blind: true });
    await w.cashier.ok("PUT", `${W}/counts/${c.id}/lines`, { lines: [{ item: "fish", counted_qty: "1.4" }] });
    expect(await w.cashier.ok("GET", `${W}/counts?status=open`)).toEqual([expect.objectContaining({ id: c.id, warehouse: "Nərimanov", blind: true, counted_items: 1 })]);
    await w.api.ok("PUT", `${W}/stock-rules`, { warehouse_id: w.wh.id, item_id: w.fish.id, min_qty: "2", max_qty: "5" });
    expect(await w.cashier.ok("GET", `${W}/stock-rules?warehouse_id=${w.wh.id}`)).toEqual([expect.objectContaining({ code: "fish", min_qty: "2.000", max_qty: "5.000" })]);
  });

  test("подписи отчётов для экрана", async () => {
    const m = await w.cashier.ok("GET", `${W}/reports-meta`);
    expect(m.titles.plan_qty).toBe("По тех. картам");
    expect(m.money).toContain("cost");
  });
});

describe("страница", () => {
  test("открывается без токена, с защитными заголовками; API без токена закрыт", async () => {
    const res = await w.api.handler(new Request("http://t/"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    expect(html).toContain("<title>Склад QR ERP</title>");
    expect(html).not.toContain("innerHTML"); // данные выводятся только как текст
    expect((await w.api.handler(new Request("http://t/api/wh/v1/warehouses"))).status).toBe(401);
  });
});
