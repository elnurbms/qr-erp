// Ремонт и ТО: заявка ведёт единицу по состояниям, запчасти списываются со склада, работа подрядчика — в долг перед ним.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";

let sql: any, w: any, contractor: any, plan: any;
const W = "/api/wh/v1", C = "/api/core/v1";
const unit = (ref: string) => w.api.ok("GET", `${W}/units/${ref}`);

beforeAll(async () => {
  sql = await freshDb(); w = await world(sql);
  await w.api.ok("POST", `${C}/items`, { code: "scrub", name: "Поломоечная машина", kind: "goods", base_uom: "pcs", track_units: true });
  await w.api.ok("POST", `${C}/items`, { code: "brush", name: "Щётка для поломоечной", kind: "consumable", base_uom: "pcs" });
  contractor = await w.api.ok("POST", `${C}/partners`, { name: "Сервис Karcher Baku", kind: "supplier" });
  const d = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, lines: [
    { item: "scrub", qty: 3, price: 120000, units: [{ serial_no: "SC-1" }, { serial_no: "SC-2" }, { serial_no: "SC-3" }] },
    { item: "brush", qty: 10, price: 1500 }] });
  await w.api.ok("POST", `${W}/docs/${d.id}/post`);
  await w.api.ok("PATCH", `${W}/units/INV-000002`, { warranty_until: "2099-01-01" });
});
afterAll(async () => { expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 }); await sql.close(); });

test("заявка на ремонт: требует ремонта → в ремонте → б/у; запчасти со склада; работа подрядчика в долг", async () => {
  expect((await w.cashier.call("POST", `${W}/repairs`, { unit: "INV-000001", problem: "x" })).status).toBe(403);
  expect((await w.api.call("POST", `${W}/repairs`, { unit: "INV-000001" })).data.error).toBe("no_problem");
  const r = await w.api.ok("POST", `${W}/repairs`, { unit: "INV-000001", problem: "Не крутится щётка", due_on: "2099-01-10" });
  expect(r).toMatchObject({ number: 1, under_warranty: false });
  expect((await unit("INV-000001")).condition).toBe("needs_repair");
  expect((await w.api.call("POST", `${W}/repairs`, { unit: "INV-000001", problem: "ещё" })).data.error).toBe("repair_open");
  expect((await w.api.call("PATCH", `${W}/repairs/${r.id}`, { due_on: "завтра" })).data.error).toBe("bad_date");
  await w.api.ok("PATCH", `${W}/repairs/${r.id}`, { problem: "Не крутится щётка, шумит", due_on: "2099-01-12" });
  expect(await w.api.ok("GET", `${W}/repairs/${r.id}`)).toMatchObject({ problem: "Не крутится щётка, шумит", due_on: "2099-01-12" });
  expect((await w.api.call("POST", `${W}/repairs/${r.id}/start`, {})).data.error).toBe("no_performer");
  await w.api.ok("POST", `${W}/repairs/${r.id}/start`, { performer: "contractor", partner_id: contractor.id });
  expect((await unit("INV-000001"))).toMatchObject({ condition: "in_repair", open_repair: { number: 1 } });
  expect((await w.api.call("POST", `${W}/repairs/${r.id}/parts`, { warehouse_id: w.wh.id, lines: [{ item: "scrub", qty: 1 }] })).data.error).toBe("part_is_unit");
  const parts = await w.api.ok("POST", `${W}/repairs/${r.id}/parts`, { warehouse_id: w.wh.id, lines: [{ item: "brush", qty: 2 }] });
  expect(await stock(sql, w.wh.id, "brush")).toEqual({ qty: "8.000", cost: 12000 });
  expect((await w.api.call("POST", `${W}/repairs/${r.id}/cancel`, { reason: "передумали" })).data.error).toBe("has_parts");
  expect((await w.api.call("POST", `${W}/repairs/${r.id}/finish`, { labor_cost: -1 })).data.error).toBe("bad_amount");
  await w.api.ok("POST", `${W}/repairs/${r.id}/finish`, { result: "Заменили щётку и ремень", condition: "used", labor_cost: 4500 });
  const full = await w.api.ok("GET", `${W}/repairs/${r.id}`);
  expect(full).toMatchObject({ status: "done", result_condition: "used", partner: "Сервис Karcher Baku", labor_cost: 4500, parts_cost: 3000, total_cost: 7500 });
  expect(full.parts).toEqual([expect.objectContaining({ doc_number: parts.doc_number, code: "brush", qty: "2.000", cost: 3000, status: "posted" })]);
  const u = await unit("INV-000001");
  expect(u).toMatchObject({ condition: "used", open_repair: null });
  expect(u.events.filter((e: any) => e.kind === "repair").map((e: any) => [e.from_condition, e.to_condition])).toEqual([["in_repair", "used"], ["needs_repair", "in_repair"], ["new", "needs_repair"]]);
  // долг перед подрядчиком
  const led = await w.api.ok("GET", `${C}/partners/${contractor.id}/ledger`);
  expect(led.partner).toMatchObject({ services: 4500, debt: 4500 });
  expect(led.entries.map((e: any) => [e.kind, e.amount])).toEqual([["repair", 4500]]);
  // кассир видит заявку, но не деньги
  const seen = await w.cashier.ok("GET", `${W}/repairs/${r.id}`);
  expect([seen.status, seen.labor_cost, seen.parts[0].cost]).toEqual(["done", undefined, undefined]);
  expect((await w.api.call("POST", `${W}/repairs/${r.id}/finish`, {})).data.error).toBe("bad_status");
});

test("отмена заявки возвращает прежнее состояние; гарантия видна; открытая заявка не даёт списать", async () => {
  const r = await w.api.ok("POST", `${W}/repairs`, { unit: "INV-000002", problem: "Течёт бак" });
  expect(r.under_warranty).toBe(true);
  const wo = await w.api.call("POST", `${W}/units/INV-000002/write-off`, { reason: "damage" });
  expect(wo.data.error).toBe("repair_open");
  // перемещать в ремонте можно (например, в сервисный центр)
  expect((await w.api.call("POST", `${W}/docs`, { type: "transfer", warehouse_from: w.wh.id, warehouse_to: w.wh2.id, lines: [{ item: "scrub", qty: 1, units: ["INV-000002"] }] })).status).toBe(201);
  expect((await w.api.call("POST", `${W}/repairs/${r.id}/cancel`, {})).data.error).toBe("no_reason");
  await w.api.ok("POST", `${W}/repairs/${r.id}/cancel`, { reason: "Ошибся единицей" });
  expect((await unit("INV-000002")).condition).toBe("new");
  expect((await w.api.ok("GET", `${W}/repairs?status=active`)).length).toBe(0);
  expect((await w.api.ok("GET", `${W}/repairs?unit=INV-000002`)).map((x: any) => x.status)).toEqual(["cancelled"]);
  // неремонтопригодна → нерабочая → списание
  const r2 = await w.api.ok("POST", `${W}/repairs`, { unit: "INV-000003", problem: "Сгорел мотор" });
  await w.api.ok("POST", `${W}/repairs/${r2.id}/start`, { performer: "own" });
  await w.api.ok("POST", `${W}/repairs/${r2.id}/finish`, { result: "Мотор не ремонтируется", condition: "broken" });
  expect((await unit("INV-000003")).condition).toBe("broken");
  expect((await w.api.call("POST", `${W}/units/INV-000003/write-off`, { reason: "damage" })).status).toBe(201);
  const st = await w.api.ok("GET", `${W}/repairs/stats`);
  expect(st).toEqual([expect.objectContaining({ code: "scrub", repairs: 2, units_repaired: 2, unrepairable: 1, labor_cost: 4500, parts_cost: 3000, total_cost: 7500 })]);
});

test("график ТО по дням и по моточасам; кому пора; выполненное ТО сдвигает срок", async () => {
  expect((await w.manager.call("POST", `${W}/maintenance/plans`, { item: "brush", name: "x", every_days: 30 })).data.error).toBe("not_unit_item");
  expect((await w.manager.call("POST", `${W}/maintenance/plans`, { item: "scrub", name: "x" })).data.error).toBe("no_interval");
  expect((await w.cashier.call("POST", `${W}/maintenance/plans`, { item: "scrub", name: "x", every_days: 1 })).status).toBe(403);
  plan = await w.manager.ok("POST", `${W}/maintenance/plans`, { item: "scrub", name: "Замена фильтра", every_meter: 100, meter_unit: "h" });
  const daily = await w.manager.ok("POST", `${W}/maintenance/plans`, { item: "scrub", name: "Осмотр", every_days: 30, warn_days: 40 });
  // единица INV-000001 работает; INV-000002 в пути (перемещение не принято) — тоже в списке
  expect((await w.api.call("POST", `${W}/units/INV-000001/meter`, { value: "abc" })).data.error).toBe("bad_meter");
  await w.api.ok("POST", `${W}/units/INV-000001/meter`, { value: "95" });
  expect((await w.api.call("POST", `${W}/units/INV-000001/meter`, { value: 90 })).data.error).toBe("meter_back");
  let due = await w.api.ok("GET", `${W}/maintenance/due`);
  const row = (inv: string, p: string) => due.find((d: any) => d.inv_no === inv && d.plan === p);
  expect(row("INV-000001", "Замена фильтра")).toMatchObject({ state: "soon", due_meter: 100, meter: 95 });
  expect(row("INV-000001", "Осмотр").state).toBe("soon");
  expect(row("INV-000003", "Осмотр")).toBeUndefined(); // списана
  await w.api.ok("POST", `${W}/units/INV-000001/meter`, { value: 101 });
  due = await w.api.ok("GET", `${W}/maintenance/due`);
  expect(row("INV-000001", "Замена фильтра").state).toBe("overdue");
  expect((await w.api.ok("GET", `${W}/dashboard`)).tiles).toMatchObject({ maint_overdue: 1, open_repairs: 0 });
  // заявка на ТО: без описания берётся название вида ТО; исправная техника остаётся в своём состоянии
  expect((await w.api.call("POST", `${W}/repairs`, { unit: "INV-000001", kind: "maintenance" })).data.error).toBe("no_plan");
  const m = await w.api.ok("POST", `${W}/repairs`, { unit: "INV-000001", kind: "maintenance", plan_id: plan.id });
  due = await w.api.ok("GET", `${W}/maintenance/due`);
  expect(row("INV-000001", "Замена фильтра")).toMatchObject({ state: "in_work", open_repair_number: m.number });
  expect((await w.api.ok("GET", `${W}/dashboard`)).tiles.open_repairs).toBe(1);
  await w.api.ok("POST", `${W}/repairs/${m.id}/start`, { performer: "own", master_id: w.t.user_id ?? undefined });
  expect((await unit("INV-000001")).condition).toBe("used");
  expect((await w.api.call("POST", `${W}/repairs/${m.id}/finish`, { meter: 50 })).data.error).toBe("meter_back");
  await w.api.ok("POST", `${W}/repairs/${m.id}/finish`, { meter: 102, result: "Фильтр заменён" });
  expect((await unit("INV-000001"))).toMatchObject({ condition: "used", meter: 102 });
  due = await w.api.ok("GET", `${W}/maintenance/due?all=1`);
  expect(row("INV-000001", "Замена фильтра")).toMatchObject({ state: "ok", due_meter: 202 });
  // выключенный график не показывается
  await w.manager.ok("PATCH", `${W}/maintenance/plans/${daily.id}`, { active: false });
  due = await w.api.ok("GET", `${W}/maintenance/due?all=1`);
  expect(due.some((d: any) => d.plan === "Осмотр")).toBe(false);
  expect((await w.api.ok("GET", `${W}/maintenance/plans`)).map((p: any) => [p.name, p.active])).toEqual([["Замена фильтра", true], ["Осмотр", false]]);
});
