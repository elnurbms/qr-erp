// Выдача техники сотрудникам и на объекты: держатель, срок возврата, подтверждение, возврат с осмотром, передача, утеря.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";

let sql: any, w: any, worker: any, workerApi: any, worker2: any, site: any, iss1: any;
const W = "/api/wh/v1", C = "/api/core/v1";
const unit = (ref: string) => w.api.ok("GET", `${W}/units/${ref}`);

beforeAll(async () => {
  sql = await freshDb(); w = await world(sql);
  await w.api.ok("POST", `${C}/items`, { code: "drill", name: "Перфоратор Bosch", kind: "goods", base_uom: "pcs", track_units: true });
  const d = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id,
    lines: [{ item: "drill", qty: 4, price: 25000, units: [{ serial_no: "D1" }, { serial_no: "D2" }, { serial_no: "D3" }, { serial_no: "D4" }] }] });
  await w.api.ok("POST", `${W}/docs/${d.id}/post`);
  worker = await w.api.ok("POST", `${C}/users`, { name: "Бригадир Рашад", role: "cashier" });
  workerApi = w.api.as(worker.token);
  worker2 = await w.api.ok("POST", `${C}/users`, { name: "Садовник Ильгар", role: "cashier" });
});
afterAll(async () => { expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 }); await sql.close(); });

test("объекты: создать, дубль, список", async () => {
  expect((await w.cashier.call("POST", `${W}/sites`, { name: "x" })).status).toBe(403);
  expect((await w.api.call("POST", `${W}/sites`, { name: " " })).data.error).toBe("no_name");
  site = await w.api.ok("POST", `${W}/sites`, { name: "ЖК Seabreeze, корпус 3", address: "Нардаран" });
  expect((await w.api.call("POST", `${W}/sites`, { name: "жк seabreeze, корпус 3" })).data.error).toBe("duplicate_site");
  expect((await w.api.ok("GET", `${W}/sites`)).map((s: any) => [s.name, s.on_site])).toEqual([["ЖК Seabreeze, корпус 3", 0]]);
});

test("выдача: проверки, держатель на единице, остаток не меняется, нельзя переместить и списать", async () => {
  expect((await w.cashier.call("POST", `${W}/issues`, { units: ["INV-000001"], user_id: worker.id })).status).toBe(403);
  expect((await w.api.call("POST", `${W}/issues`, { units: ["INV-000001"] })).data.error).toBe("no_holder");
  expect((await w.api.call("POST", `${W}/issues`, { units: [], user_id: worker.id })).data.error).toBe("no_units");
  expect((await w.api.call("POST", `${W}/issues`, { units: ["INV-000001", "INV-000001"], user_id: worker.id })).data.error).toBe("duplicate_unit");
  expect((await w.api.call("POST", `${W}/issues`, { units: ["INV-000001"], user_id: worker.id, due_back: "скоро" })).data.error).toBe("bad_date");
  await w.api.ok("POST", `${W}/units/INV-000004/condition`, { condition: "needs_repair", reason: "Не бьёт" });
  expect((await w.api.call("POST", `${W}/issues`, { units: ["INV-000004"], user_id: worker.id })).data.error).toBe("unit_not_ready");
  iss1 = await w.api.ok("POST", `${W}/issues`, { units: ["INV-000001", "INV-000002"], user_id: worker.id, site_id: site.id, due_back: "2020-01-01", note: "Демонтаж" });
  expect(iss1).toMatchObject({ number: 1, units: 2 });
  expect((await w.api.call("POST", `${W}/issues`, { units: ["INV-000001"], user_id: worker2.id })).data.error).toBe("unit_issued");
  expect((await unit("INV-000001")).holder).toMatchObject({ number: 1, user: "Бригадир Рашад", site: "ЖК Seabreeze, корпус 3", due_back: "2020-01-01", overdue: true });
  expect((await w.api.ok("GET", `${W}/units?item=drill`)).find((u: any) => u.inv_no === "INV-000001").holder).toBe("Бригадир Рашад, ЖК Seabreeze, корпус 3");
  expect(await stock(sql, w.wh.id, "drill")).toEqual({ qty: "4.000", cost: 100000 });
  expect((await w.api.call("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "drill", qty: 1, units: ["INV-000001"] }] })).data.error).toBe("unit_issued");
  expect((await w.api.call("POST", `${W}/units/INV-000002/write-off`, { reason: "damage" })).data.error).toBe("unit_issued");
  const tiles = (await w.api.ok("GET", `${W}/dashboard`)).tiles;
  expect([tiles.issued_on_hand, tiles.issued_overdue]).toEqual([2, 2]);
});

test("сотрудник видит только своё и подтверждает получение; чужое подтвердить нельзя", async () => {
  expect((await w.cashier.ok("GET", `${W}/issues/on-hand`)).length).toBe(0);
  expect((await w.cashier.call("GET", `${W}/issues/${iss1.id}`)).status).toBe(404);
  const mine = await workerApi.ok("GET", `${W}/issues/on-hand`);
  expect(mine.map((x: any) => [x.inv_no, x.overdue, x.cost])).toEqual([["INV-000001", true, undefined], ["INV-000002", true, undefined]]);
  expect((await workerApi.ok("GET", `${W}/dashboard`)).tiles).toMatchObject({ issued_on_hand: 2, issued_to_ack: 1 });
  expect((await w.api.call("POST", `${W}/issues/${iss1.id}/ack`)).data.error).toBe("not_yours");
  expect((await workerApi.ok("GET", `${W}/issues/${iss1.id}`)).can_ack).toBe(true);
  await workerApi.ok("POST", `${W}/issues/${iss1.id}/ack`);
  expect((await workerApi.ok("GET", `${W}/issues/${iss1.id}`))).toMatchObject({ can_ack: false, ack_at: expect.any(String) });
  const h = await w.api.ok("GET", `${W}/issues/holders`);
  expect(h).toEqual([expect.objectContaining({ user: "Бригадир Рашад", site: "ЖК Seabreeze, корпус 3", units: 2, overdue: 2, not_ack: 0, cost: 50000 })]);
});

test("передача другому сотруднику без склада; возврат с осмотром открывает ремонт; утеря", async () => {
  expect((await w.api.call("POST", `${W}/issues/${iss1.id}/transfer`, { units: ["INV-000003"], user_id: worker2.id })).data.error).toBe("not_in_issue");
  const t = await w.api.ok("POST", `${W}/issues/${iss1.id}/transfer`, { units: ["INV-000002"], user_id: worker2.id, due_back: "2099-01-01" });
  expect(t).toMatchObject({ number: 2, units: 1 });
  expect((await unit("INV-000002")).holder).toMatchObject({ number: 2, user: "Садовник Ильгар", site: null, overdue: false });
  const old = await w.api.ok("GET", `${W}/issues/${iss1.id}`);
  expect(old.lines.find((l: any) => l.inv_no === "INV-000002")).toMatchObject({ close_kind: "transferred", next_issue_id: t.id });
  expect((await w.api.ok("GET", `${W}/issues/${t.id}`))).toMatchObject({ from_number: 1, due_back: "2099-01-01" });
  // возврат: сломанную без описания не принять; с описанием — заявка на ремонт
  expect((await w.api.call("POST", `${W}/issues/${iss1.id}/return`, { lines: [{ unit: "INV-000001", condition: "broken" }] })).data.error).toBe("no_note");
  const back = await w.api.ok("POST", `${W}/issues/${iss1.id}/return`, { lines: [{ unit: "INV-000001", condition: "needs_repair", note: "Треснул корпус" }] });
  expect(back.repairs).toEqual([expect.objectContaining({ inv_no: "INV-000001", number: 1 })]);
  const u1 = await unit("INV-000001");
  expect(u1).toMatchObject({ condition: "needs_repair", holder: null, open_repair: { number: 1 } });
  expect(u1.events.slice(0, 3).map((e: any) => e.kind)).toEqual(["repair", "back", "issued"]);
  expect((await w.api.ok("GET", `${W}/issues/${iss1.id}`)).status).toBe("closed");
  expect((await w.api.call("POST", `${W}/issues/${iss1.id}/return`, { lines: [{ unit: "INV-000001" }] })).data.error).toBe("issue_closed");
  // утеря — только управляющий, с описанием; после неё единицу можно списать
  expect((await workerApi.call("POST", `${W}/issues/${t.id}/lost`, { note: "x" })).status).toBe(403);
  expect((await w.manager.call("POST", `${W}/issues/${t.id}/lost`, {})).data.error).toBe("no_note");
  await w.manager.ok("POST", `${W}/issues/${t.id}/lost`, { note: "Оставили на объекте, не нашли" });
  expect((await unit("INV-000002"))).toMatchObject({ holder: null, condition: "new" });
  expect((await w.api.call("POST", `${W}/units/INV-000002/write-off`, { reason: "damage" })).status).toBe(201);
  expect((await w.api.ok("GET", `${W}/issues/on-hand`)).length).toBe(0);
  expect((await w.api.ok("GET", `${W}/issues?status=closed`)).map((i: any) => i.number)).toEqual([2, 1]);
  // закрыть объект можно, когда на нём ничего нет
  await w.api.ok("PATCH", `${W}/sites/${site.id}`, { active: false });
  expect((await w.api.call("POST", `${W}/issues`, { units: ["INV-000003"], site_id: site.id })).data.error).toBe("site_off");
});
