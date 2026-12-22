// Первый запуск на сервере: аккаунт создаётся один раз, даже если стартуют сразу несколько экземпляров
import { test, expect, afterAll } from "bun:test";
import { freshDb } from "./helpers";
import { bootstrapIfEmpty } from "../src/core/admin";
import { makeHandler } from "../src/http";
import { MIGRATIONS } from "../src/migrate";

const sql = await freshDb();
afterAll(() => sql.close());

test("миграции встроены в сборку целиком", () => {
  expect(MIGRATIONS.map((m) => m[0])).toEqual(["001_core.sql", "002_wh.sql", "003_reports.sql", "004_purchasing.sql", "005_units.sql", "006_repairs.sql", "007_issues.sql"]);
  for (const [, text] of MIGRATIONS) expect(text.length).toBeGreaterThan(100);
});

test("bootstrapIfEmpty: параллельный старт создаёт ровно один аккаунт, токен работает", async () => {
  const token = "t".repeat(40);
  const results = await Promise.all(Array.from({ length: 5 }, () => bootstrapIfEmpty(sql, "Test", "Владелец", token)));
  expect(results.filter(Boolean).length).toBe(1);
  const [{ n }] = await sql`select count(*)::int as n from core.tenants`;
  expect(n).toBe(1);
  const h = makeHandler(sql);
  const ok = await h(new Request("http://t/api/core/v1/companies", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ name: "ALEN TRADE" }) }));
  expect(ok.status).toBe(201);
  const bad = await h(new Request("http://t/api/core/v1/companies", { method: "POST", headers: { authorization: `Bearer ${"x".repeat(40)}`, "content-type": "application/json" }, body: "{}" }));
  expect(bad.status).toBe(401);
  // повторный старт ничего не меняет
  expect(await bootstrapIfEmpty(sql, "Test", "Владелец", "z".repeat(40))).toBe(false);
});

test("короткий токен отклоняется", async () => {
  await expect(bootstrapIfEmpty(sql, "Test", "Владелец", "short")).rejects.toThrow();
});
