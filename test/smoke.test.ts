import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";
let sql: any, w: any;
beforeAll(async () => { sql = await freshDb(); w = await world(sql); });
afterAll(async () => { await sql.close(); });

test("receipt then sale", async () => {
  const d = await w.api.ok("POST", "/api/wh/v1/docs", { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id,
    lines: [{ item: "beer-keg", pack_id: w.beer.packs[0].id, qty: 2, price: 9000 }] });
  await w.api.ok("POST", `/api/wh/v1/docs/${d.id}/post`);
  expect(await stock(sql, w.wh.id, "beer-keg")).toEqual({ qty: "60.000", cost: 18000 });
  const s = await w.device.ok("POST", "/api/wh/v1/sales", { source: "pos", external_id: "K1-1", location_id: "narimanov",
    lines: [{ product_id: "beer-draft-05", qty: 2 }] });
  expect(s.status).toBe("posted");
  expect((await stock(sql, w.wh.id, "beer-keg")).qty).toBe("58.960");
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
});
