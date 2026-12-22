// Учёт по единицам: номера, состояние, история; единицы двигаются теми же документами, что и количество.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";

let sql: any, w: any, vac: any, receiptId: string;
const W = "/api/wh/v1", C = "/api/core/v1";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const units = async (q = "") => w.api.ok("GET", `${W}/units?item=vac${q}`);

beforeAll(async () => {
  sql = await freshDb(); w = await world(sql);
  vac = await w.api.ok("POST", `${C}/items`, { code: "vac", name: "Пылесос Karcher", kind: "goods", base_uom: "pcs", track_units: true });
});
afterAll(async () => { expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 }); await sql.close(); });

test("приёмка создаёт единицы с номерами и себестоимостью; проверки строк", async () => {
  expect((await w.api.call("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [{ item: "vac", qty: "1.5", price: 1 }] })).data.error).toBe("units_whole");
  expect((await w.api.call("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [{ item: "beer-keg", qty: 1, price: 1, units: [] }] })).data.error).toBe("not_unit_item");
  expect((await w.api.call("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id,
    lines: [{ item: "vac", qty: 1, price: 1, units: [{ serial_no: "A" }, { serial_no: "B" }] }] })).data.error).toBe("bad_units");
  const d = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id,
    lines: [{ item: "vac", qty: 3, price: 50001, units: [{ serial_no: "S1" }, { serial_no: "S2", inv_no: "KAR-02" }] }] });
  receiptId = d.id;
  await w.api.ok("POST", `${W}/docs/${d.id}/post`);
  const u = await units();
  expect(u.map((x: any) => [x.inv_no, x.serial_no, x.condition, x.warehouse, x.cost])).toEqual([
    ["INV-000001", "S1", "new", "Nərimanov", 50001], ["INV-000002", null, "new", "Nərimanov", 50001], ["KAR-02", "S2", "new", "Nərimanov", 50001]]);
  expect(await stock(sql, w.wh.id, "vac")).toEqual({ qty: "3.000", cost: 150003 });
  const dup = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [{ item: "vac", qty: 1, price: 1, units: [{ serial_no: "S1" }] }] });
  expect((await w.api.call("POST", `${W}/docs/${dup.id}/post`)).data.error).toBe("duplicate_unit");
  expect((await units()).length).toBe(3);
});

test("смена состояния с причиной и фото; история; кассиру без себестоимости", async () => {
  expect((await w.cashier.call("POST", `${W}/units/INV-000001/condition`, { condition: "needs_repair", reason: "x" })).status).toBe(403);
  expect((await w.api.call("POST", `${W}/units/INV-000001/condition`, { condition: "needs_repair" })).data.error).toBe("no_reason");
  expect((await w.api.call("POST", `${W}/units/INV-000001/condition`, { condition: "written_off", reason: "x" })).data.error).toBe("bad_condition");
  await w.api.ok("POST", `${W}/units/INV-000001/condition`, { condition: "needs_repair", reason: "Не всасывает", photo: PNG });
  await w.api.ok("PATCH", `${W}/units/INV-000001`, { warranty_until: "2027-12-31", attrs: { "Мощность, Вт": 1400 }, note: "Бригада 2" });
  const u = await w.api.ok("GET", `${W}/units/INV-000001`);
  expect(u).toMatchObject({ condition: "needs_repair", warranty_until: "2027-12-31", attrs: { "Мощность, Вт": 1400 }, cost: 50001 });
  expect(u.events.map((e: any) => e.kind)).toEqual(["edited", "condition", "created"]);
  expect(u.events[1]).toMatchObject({ from_condition: "new", to_condition: "needs_repair", reason: "Не всасывает", has_photo: true, user: "Владелец" });
  expect((await w.api.ok("GET", `${W}/units/INV-000001/events/${u.events[1].id}/photo`)).photo).toBe(PNG);
  expect((await w.cashier.ok("GET", `${W}/units/INV-000001`)).cost).toBeUndefined();
  expect((await units("&condition=needs_repair")).map((x: any) => x.inv_no)).toEqual(["INV-000001"]);
  const it = await w.api.ok("GET", `${C}/items/${vac.id}`);
  expect(it.units).toEqual([{ warehouse: "Nərimanov", condition: "needs_repair", n: 1 }, { warehouse: "Nərimanov", condition: "new", n: 2 }]);
});

test("перемещение по номерам: в пути, частично не принять, целиком на другой склад", async () => {
  expect((await w.api.call("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "vac", qty: 1 }] })).data.error).toBe("units_required");
  expect((await w.api.call("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh2.id, warehouse_to: w.wh.id, lines: [{ item: "vac", qty: 1, units: ["KAR-02"] }] })).data.error).toBe("unit_elsewhere");
  const t = await w.api.ok("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "vac", qty: 1, units: ["KAR-02"] }] });
  await w.api.ok("POST", `${W}/docs/${t.id}/post`);
  expect(await w.api.ok("GET", `${W}/units/KAR-02`)).toMatchObject({ in_transit: true, warehouse: "В пути" });
  expect((await w.cashier.call("POST", `${W}/transfers/${t.id}/receive`, { lines: [{ item: "vac", qty: 0 }] })).data.error).toBe("units_partial");
  await w.cashier.ok("POST", `${W}/transfers/${t.id}/receive`, { lines: [{ item: "vac", qty: 1 }] });
  expect(await w.api.ok("GET", `${W}/units/KAR-02`)).toMatchObject({ in_transit: false, warehouse: "Yasamal" });
  expect(await stock(sql, w.wh2.id, "vac")).toEqual({ qty: "1.000", cost: 50001 });
});

test("списание единицы и отмена; отменить приёмку нельзя, пока единицы двигались", async () => {
  expect((await w.storekeeper?.call?.("POST", `${W}/units/INV-000002/write-off`, { reason: "damage" }))?.status ?? 403).toBe(403);
  expect((await w.cashier.call("POST", `${W}/units/INV-000002/write-off`, { reason: "damage" })).status).toBe(403);
  const r = await w.api.ok("POST", `${W}/units/INV-000002/write-off`, { reason: "damage", note: "Упал с машины" });
  expect(await w.api.ok("GET", `${W}/units/INV-000002`)).toMatchObject({ condition: "written_off", warehouse: null });
  expect(await stock(sql, w.wh.id, "vac")).toEqual({ qty: "1.000", cost: 50001 });
  expect((await w.api.call("POST", `${W}/units/INV-000002/condition`, { condition: "used", reason: "x" })).data.error).toBe("unit_gone");
  expect((await units()).map((x: any) => x.inv_no)).toEqual(["INV-000001", "KAR-02"]);
  await w.api.ok("POST", `${W}/docs/${r.doc_id}/cancel`);
  expect(await w.api.ok("GET", `${W}/units/INV-000002`)).toMatchObject({ condition: "new", warehouse: "Nərimanov" });
  expect(await stock(sql, w.wh.id, "vac")).toEqual({ qty: "2.000", cost: 100002 });
  expect((await w.api.call("POST", `${W}/docs/${receiptId}/cancel`)).data.error).toBe("unit_used_later");
});

test("приёмку без последующих движений можно отменить — единицы исчезают из списков", async () => {
  const d = await w.api.ok("POST", `${W}/docs`, { type: "opening", warehouse_to: w.wh2.id, lines: [{ item: "vac", qty: 2, price: 10000, units: [{ condition: "used" }] }] });
  await w.api.ok("POST", `${W}/docs/${d.id}/post`);
  expect((await units(`&warehouse_id=${w.wh2.id}`)).map((x: any) => [x.inv_no, x.condition])).toEqual([["INV-000003", "used"], ["INV-000004", "new"], ["KAR-02", "new"]]);
  await w.api.ok("POST", `${W}/docs/${d.id}/cancel`);
  expect((await units(`&warehouse_id=${w.wh2.id}`)).map((x: any) => x.inv_no)).toEqual(["KAR-02"]);
  expect((await w.api.call("GET", `${W}/units/INV-000003`)).status).toBe(404);
  // номер не используется повторно
  const d2 = await w.api.ok("POST", `${W}/docs`, { type: "surplus", warehouse_to: w.wh2.id, lines: [{ item: "vac", qty: 1, price: 1 }] });
  await w.api.ok("POST", `${W}/docs/${d2.id}/post`);
  expect((await units(`&q=INV-00000`)).map((x: any) => x.inv_no)).toEqual(["INV-000001", "INV-000002", "INV-000005"]);
});

test("учёт по единицам включается только у товара без остатков", async () => {
  expect((await w.api.call("PATCH", `${C}/items/${w.beer.id}`, { track_units: true })).status).toBe(200);
  await w.api.ok("PATCH", `${C}/items/${w.beer.id}`, { track_units: false });
  expect((await w.api.call("PATCH", `${C}/items/${vac.id}`, { track_units: false })).data.error).toBe("has_stock");
});
