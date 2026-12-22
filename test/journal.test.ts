// Журнал движений и журнал действий.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshDb, world, invariants } from "./helpers";

let sql: any, w: any;
const W = "/api/wh/v1", C = "/api/core/v1";
beforeAll(async () => {
  sql = await freshDb(); w = await world(sql);
  const r = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [{ item: "beer-keg", qty: 30, price: 300 }] });
  await w.api.ok("POST", `${W}/docs/${r.id}/post`);
  const t = await w.api.ok("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "beer-keg", qty: 10 }] });
  await w.api.ok("POST", `${W}/docs/${t.id}/post`);
  await w.cashier.ok("POST", `${W}/transfers/${t.id}/receive`, { lines: [{ item: "beer-keg", qty: 10 }] });
  await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "J1", location_id: "narimanov", lines: [{ product_id: "beer-draft-05", qty: 1 }] });
  const wo = await w.api.ok("POST", `${W}/docs`, { type: "write_off", warehouse_from: w.wh.id, reason: "foam", lines: [{ item: "beer-keg", qty: 1 }] });
  await w.api.ok("POST", `${W}/docs/${wo.id}/post`);
  await w.api.ok("POST", `${W}/docs/${wo.id}/cancel`);
});
afterAll(async () => { expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 }); await sql.close(); });

test("все движения новыми сверху, перемещение без склада «В пути», отмена помечена", async () => {
  const m = await w.api.ok("GET", `${W}/moves`);
  expect(m.map((x: any) => [x.doc_type, x.warehouse, x.qty, x.reversal])).toEqual([
    ["write_off", "Nərimanov", "1.000", true], ["write_off", "Nərimanov", "-1.000", false], ["sale", "Nərimanov", "-0.520", false],
    ["transfer_receive", "Yasamal", "10.000", false], ["transfer", "Nərimanov", "-10.000", false], ["receipt", "Nərimanov", "30.000", false],
  ]);
  expect(m[4]).toMatchObject({ route: "Nərimanov → Yasamal", user: "Владелец", cost: -3000 });
  expect(m[2]).toMatchObject({ source: "pos", external_id: "J1" });
  expect(m[1]).toMatchObject({ reason: "foam" });
  expect((await w.api.ok("GET", `${W}/moves?include_transit=1`)).length).toBe(8);
});

test("фильтры, страницы, права, Excel", async () => {
  expect((await w.api.ok("GET", `${W}/moves?warehouse_id=${w.wh2.id}`)).map((x: any) => x.doc_type)).toEqual(["transfer_receive"]);
  expect((await w.api.ok("GET", `${W}/moves?type=sale`)).length).toBe(1);
  expect((await w.api.ok("GET", `${W}/moves?item=pet-1l`))).toEqual([]);
  expect((await w.api.ok("GET", `${W}/moves?from=2030-01-01T00:00:00Z`))).toEqual([]);
  const p1 = await w.api.ok("GET", `${W}/moves?limit=2`);
  const p2 = await w.api.ok("GET", `${W}/moves?limit=2&before=${p1[1].move_id}`);
  expect(p2[0].doc_type).toBe("sale");
  expect((await w.cashier.ok("GET", `${W}/moves`))[0].cost).toBeUndefined();
  expect((await w.api.call("GET", `${W}/moves?before=abc`)).status).toBe(400);
  const res = await w.api.handler(new Request(`http://t${W}/moves?format=csv`, { headers: { authorization: `Bearer ${w.t.token}` } }));
  const csv = await res.text();
  expect(csv).toContain("Документ;Номер");
  expect(csv).toContain("Списание");
  expect(csv).not.toContain("write_off");
});

test("действия сотрудников: только управляющему; кто, что, над чем", async () => {
  expect((await w.cashier.call("GET", `${C}/audit`)).status).toBe(403);
  const a = await w.manager.ok("GET", `${C}/audit?object_type=doc`);
  expect(a.slice(0, 3).map((x: any) => [x.user, x.action, x.doc_type])).toEqual([["Владелец", "cancel", "write_off"], ["Владелец", "post", "write_off"], ["Владелец", "create", "write_off"]]);
  expect(a.find((x: any) => x.action === "receive")).toMatchObject({ user: "Кассир", role: "cashier" });
  const users = await w.api.ok("GET", `${C}/audit?object_type=user`);
  expect(users.map((x: any) => x.name).sort()).toEqual(["Касса 1", "Кассир", "Менеджер"]);
  expect(JSON.stringify(users)).not.toContain("token");
});
