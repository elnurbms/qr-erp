// Дополнительные пограничные и нагрузочные проверки.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";
import { migrate } from "../src/migrate";
import { makeHandler } from "../src/http";

let sql: any, w: any;
const W = "/api/wh/v1";

beforeAll(async () => {
  sql = await freshDb();
  w = await world(sql);
  const d = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, doc_date: "2026-12-01T00:00:00Z",
    lines: [{ item: "efes-05", qty: 500, price: 120 }, { item: "bread", qty: 50, price: 150 }, { item: "beer-keg", qty: 300, price: 300 }] });
  await w.api.ok("POST", `${W}/docs/${d.id}/post`);
});
afterAll(async () => {
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  await sql.close();
});

test("миграции можно запускать повторно", async () => {
  await migrate(sql);
  await migrate(sql);
});

test("отложенный чек проводится после открытия периода; кассир не отменяет чек закрытого периода", async () => {
  await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "OLD-1", location_id: "narimanov", sold_at: "2026-12-02T10:00:00Z",
    lines: [{ product_id: "beer-draft-05", qty: 2 }, { product_id: "fish-plate", qty: 1, modifiers: ["extra-sauce"] }] });
  await w.api.ok("PUT", `/api/core/v1/companies/${w.co.id}/closed-until`, { closed_until: "2026-12-03T00:00:00Z" });
  const h = await w.device.ok("POST", `${W}/sales`, { source: "wolt", external_id: "W-77", location_id: "narimanov", sold_at: "2026-12-02T11:00:00Z",
    lines: [{ product_id: "beer-draft-05", qty: 1 }] });
  expect(h.status).toBe("held");
  expect((await w.cashier.call("DELETE", `${W}/sales/pos/OLD-1`)).data.error).toBe("period_closed");
  expect((await w.manager.call("POST", `${W}/sales/wolt/W-77/post`)).data.error).toBe("period_closed");
  const keg = await stock(sql, w.wh.id, "beer-keg");
  await w.api.ok("PUT", `/api/core/v1/companies/${w.co.id}/closed-until`, { closed_until: null });
  expect((await w.manager.ok("POST", `${W}/sales/wolt/W-77/post`)).status).toBe("posted");
  expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe((+keg.qty - 0.52).toFixed(3));
  expect((await w.manager.ok("POST", `${W}/sales/wolt/W-77/post`)).already).toBe(true);
});

test("итог инвентаризации не отменяется", async () => {
  const c = await w.api.ok("POST", `${W}/counts`, { warehouse_id: w.wh2.id });
  await w.api.ok("PUT", `${W}/counts/${c.id}/lines`, { lines: [{ item: "bread", counted_qty: 3 }] });
  const r = await w.api.ok("POST", `${W}/counts/${c.id}/complete`);
  expect((await w.api.call("POST", `${W}/docs/${r.doc_id}/cancel`)).status).toBe(409);
  expect((await stock(sql, w.wh2.id, "bread")).qty).toBe("3.000");
});

test("оборотная ведомость сходится: начало + приход − расход = конец", async () => {
  const rows = await w.api.ok("GET", `${W}/reports/turnover?warehouse_id=${w.wh.id}&from=2026-12-01T00:00:00Z&to=2030-01-01T00:00:00Z`);
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) expect((+r.opening + +r.in - +r.out).toFixed(3)).toBe((+r.closing).toFixed(3));
  const efes = rows.find((r: any) => r.code === "efes-05");
  expect(efes.in).toBe("500.000");
});

test("остатки для кассы: только изменившиеся с момента", async () => {
  const since = new Date().toISOString();
  await Bun.sleep(5);
  await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "CH-1", location_id: "narimanov", lines: [{ product_id: "efes-05", qty: 1 }] });
  const rows = await w.device.ok("GET", `${W}/stock?warehouse_id=${w.wh.id}&changed_since=${encodeURIComponent(since)}`);
  expect(rows.map((r: any) => r.code)).toEqual(["efes-05"]);
});

test("нагрузка: продажи, перемещения, приёмки и возвраты параллельно — без взаимных блокировок и потерь", async () => {
  const ops: Promise<any>[] = [];
  for (let i = 0; i < 30; i++) {
    ops.push(w.device.call("POST", `${W}/sales`, { source: "pos", external_id: `L-${i}`, location_id: i % 2 ? "narimanov" : "yasamal",
      lines: [{ product_id: "efes-05", qty: 1 }, { product_id: "beer-draft-05", qty: 1 }] }));
    ops.push((async () => {
      const d = await w.api.ok("POST", `${W}/docs`, { type: "transfer", warehouse_from: i % 2 ? w.wh.id : w.wh2.id,
        warehouse_to: i % 2 ? w.wh2.id : w.wh.id, lines: [{ item: "efes-05", qty: 1 }, { item: "beer-keg", qty: 1 }] });
      const p = await w.api.call("POST", `${W}/docs/${d.id}/post`);
      if (p.status !== 200) return p;
      return w.cashier.call("POST", `${W}/transfers/${d.id}/receive`, { lines: [{ item: "efes-05", qty: 1 }, { item: "beer-keg", qty: 1 }] });
    })());
  }
  const res = await Promise.all(ops);
  expect(res.filter((r) => r.status >= 300)).toEqual([]);
  const [t] = await sql`select coalesce(sum(b.qty), 0) as q from wh.balances b join wh.warehouses w on w.id = b.warehouse_id where w.kind = 'transit'`;
  expect(+t.q).toBe(0);
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
});

test("настоящий HTTP-сервер: здоровье, 401, 404, неверный JSON", async () => {
  const server = Bun.serve({ port: 0, fetch: makeHandler(sql) });
  try {
    const base = `http://localhost:${server.port}`;
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}${W}/stock`)).status).toBe(401);
    expect((await fetch(`${base}${W}/nothing`, { headers: { authorization: `Bearer ${w.t.token}` } })).status).toBe(404);
    const bad = await fetch(`${base}${W}/sales`, { method: "POST", headers: { authorization: `Bearer ${w.t.token}` }, body: "{oops" });
    expect(bad.status).toBe(400);
    const neg = await fetch(`${base}${W}/sales`, { method: "POST", headers: { authorization: `Bearer ${w.t.token}` },
      body: JSON.stringify({ source: "pos", external_id: "N", location_id: "narimanov", lines: [{ product_id: "efes-05", qty: -1 }] }) });
    expect(neg.status).toBe(400);
  } finally {
    server.stop(true);
  }
});

test("JSON в базе хранится объектами, а не строками", async () => {
  await w.api.ok("PUT", "/api/core/v1/settings/weight_barcode_prefixes", { value: ["21", "22"] });
  const [s] = await sql`select jsonb_typeof(value) t from core.settings where key = 'weight_barcode_prefixes'`;
  expect(s.t).toBe("array");
  const bad = await sql`select count(*)::int n from core.audit_log where jsonb_typeof(after) = 'string' or jsonb_typeof(before) = 'string'`;
  expect(bad[0].n).toBe(0);
  const badOut = await sql`select count(*)::int n from core.outbox where jsonb_typeof(payload) <> 'object'`;
  expect(badOut[0].n).toBe(0);
  const badDocs = await sql`select count(*)::int n from wh.docs where payload is not null and jsonb_typeof(payload) <> 'object'`;
  expect(badDocs[0].n).toBe(0);
});
