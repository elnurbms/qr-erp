// Отчёты MVP и импорт из Excel/CSV: файлы, сделанные openpyxl и LibreOffice, наш шаблон, ошибки, откат.
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import { freshDb, world, stock, invariants } from "./helpers";
import { readXlsx, writeXlsx, readCsv } from "../src/core/xlsx";

let sql: any, w: any;
const W = "/api/wh/v1", C = "/api/core/v1";
const b64 = async (path: string) => Buffer.from(await Bun.file(new URL(path, import.meta.url)).arrayBuffer()).toString("base64");
const raw = (api: any, path: string) => api.handler(new Request("http://t" + path, { headers: { authorization: `Bearer ${api.token}` } }));

beforeAll(async () => {
  sql = await freshDb();
  w = await world(sql);
});
afterAll(async () => {
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  await sql.close();
});

describe("xlsx", () => {
  test("наш файл читается openpyxl-совместимо и обратно нами же: кириллица, числа, спецсимволы", () => {
    const buf = writeXlsx([{ name: "Лист/1", rows: [["Код", "Сумма", "Текст"], ["a<b>&\"c\"", 12.5, "007"], [null, -3, "Пиво «Светлое»"]] }]);
    const back = readXlsx(buf);
    const sheet = [...back.values()][0];
    expect([...back.keys()][0]).toBe("Лист 1");
    expect(sheet).toEqual([["Код", "Сумма", "Текст"], ["a<b>&\"c\"", "12.5", "007"], ["", "-3", "Пиво «Светлое»"]]);
  });

  test("файлы openpyxl и LibreOffice читаются одинаково", async () => {
    const a = readXlsx(new Uint8Array(Buffer.from(await b64("./fixtures/import-openpyxl.xlsx"), "base64")));
    const b = readXlsx(new Uint8Array(Buffer.from(await b64("./fixtures/import-libreoffice.xlsx"), "base64")));
    expect([...a.keys()]).toEqual(["Товары", "Тех. карты", "Остатки", "Заметки"]);
    const trim = (s: string[][]) => s.map((r) => { const x = [...r]; while (x.length && !x[x.length - 1]) x.pop(); return x; });
    for (const k of a.keys()) expect(trim(b.get(k)!)).toEqual(trim(a.get(k)!));
    expect(a.get("Товары")![1][1]).toBe("Пиво разливное «Светлое» & Co");
    expect(a.get("Товары")![3][6]).toBe("4600000000017");
  });

  test("CSV: точка с запятой, кавычки, BOM", () => {
    expect(readCsv('\uFEFFКод;Название\r\nx;"а; ""б"""\r\n')).toEqual([["Код", "Название"], ["x", 'а; "б"']]);
  });
});

describe("импорт", () => {
  test("шаблон скачивается и сам по себе проходит пробный импорт", async () => {
    const res = await raw(w.api, `${C}/import/template`);
    expect(res.headers.get("content-type")).toContain("spreadsheetml");
    const file = Buffer.from(await res.arrayBuffer()).toString("base64");
    const r = await w.api.ok("POST", `${C}/import`, { file, dry_run: true, warehouse_id: w.wh2.id });
    expect(r).toMatchObject({ ok: true, dry_run: true, summary: { items_created: 1, items_skipped: 2, recipes: 1, stock_lines: 2 } });
    const [{ n }] = await sql`select count(*)::int as n from core.items where code = 'beer-05'`;
    expect(n).toBe(0); // пробный — ничего не сохранено
  });

  test("файл LibreOffice: товары, тех. карты с вложенным сетом, остатки с ценой", async () => {
    const file = await b64("./fixtures/import-libreoffice.xlsx");
    expect((await w.cashier.call("POST", `${C}/import`, { file, warehouse_id: w.wh2.id })).status).toBe(403);
    const r = await w.api.ok("POST", `${C}/import`, { file, file_name: "import.xlsx", warehouse_id: w.wh2.id, doc_date: "01.12.2026" });
    expect(r.summary).toMatchObject({ items_created: 5, items_skipped: 0, recipes: 2, stock_lines: 3 });
    expect(await stock(sql, w.wh2.id, "keg")).toEqual({ qty: "100.000", cost: 30000 });
    expect(await stock(sql, w.wh2.id, "nuts")).toEqual({ qty: "2.500", cost: 3100 });
    expect(await stock(sql, w.wh2.id, "cup")).toEqual({ qty: "200.000", cost: 1000 });
    const [pk] = await sql`select p.factor from core.item_packs p join core.items i on i.id = p.item_id where i.code = 'keg'`;
    expect(pk.factor).toBe("50.000");
    // сет: пиво 0,5 (0,52 л + стакан) + 0,1 кг орешков
    await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "IMP-1", location_id: "yasamal", lines: [{ product_id: "snack", qty: 2 }] });
    expect((await stock(sql, w.wh2.id, "keg")).qty).toBe("98.960");
    expect((await stock(sql, w.wh2.id, "cup")).qty).toBe("198.000");
    expect((await stock(sql, w.wh2.id, "nuts")).qty).toBe("2.300");
  });

  test("повтор: товары пропускаются, а остатки не задваиваются без add_to_existing", async () => {
    const file = await b64("./fixtures/import-openpyxl.xlsx");
    const r = await w.api.call("POST", `${C}/import`, { file, warehouse_id: w.wh2.id });
    expect(r.status).toBe(422);
    expect(r.data.details[0].message).toContain("уже вводились");
    const ok = await w.api.ok("POST", `${C}/import`, { file, warehouse_id: w.wh2.id, dry_run: true, add_to_existing: true });
    expect(ok.summary).toMatchObject({ items_created: 0, items_skipped: 5, recipes: 2, stock_lines: 3 });
    expect((await stock(sql, w.wh2.id, "keg")).qty).toBe("98.960");
  });

  test("ошибки собираются по строкам, и ничего не сохраняется", async () => {
    const file = Buffer.from(writeXlsx([
      { name: "Товары", rows: [["Код", "Название", "Вид", "Ед."], ["ok-1", "Годный", "товар", "pcs"], ["bad-1", "Плохой", "космос", "pcs"],
        ["ok-1", "Повтор", "товар", "pcs"], ["beer-keg", "Пиво", "блюдо", "pcs"]] },
      { name: "Тех. карты", rows: [["Блюдо", "Компонент", "Нетто"], ["ok-1", "nothing", "1"], ["beer-draft-05", "bread", "0,0005"]] },
    ])).toString("base64");
    const r = await w.api.call("POST", `${C}/import`, { file });
    expect(r.status).toBe(422);
    const msgs = r.data.details.map((d: any) => `${d.sheet}:${d.row}`);
    expect(msgs).toEqual(["Товары:3", "Товары:4", "Товары:5", "Тех. карты:2", "Тех. карты:3"]);
    const [{ n }] = await sql`select count(*)::int as n from core.items where code = 'ok-1'`;
    expect(n).toBe(0);
  });

  test("нет нужных колонок — понятная ошибка; CSV с запятой в числах", async () => {
    const noCol = Buffer.from(writeXlsx([{ name: "Товары", rows: [["Код", "Название"], ["x", "y"]] }])).toString("base64");
    const r = await w.api.call("POST", `${C}/import`, { file: noCol });
    expect(r.status).toBe(422);
    expect(r.data.details[0].message).toBe("Нет колонок: вид, ед");
    const csv = Buffer.from("Код;Название;Вид;Ед.;Упаковка;В упаковке\ncola;Кола 0,5;товар;pcs;Блок;\"12\"\n").toString("base64");
    expect((await w.api.call("POST", `${C}/import`, { file: csv })).status).toBe(400); // без sheet
    const ok = await w.api.ok("POST", `${C}/import`, { file: csv, sheet: "items" });
    expect(ok.summary.items_created).toBe(1);
  });
});

describe("отчёты", () => {
  const T1 = "2026-12-10T08:00:00Z";
  beforeAll(async () => {
    const d = await w.api.ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id, doc_date: T1,
      lines: [{ item: "beer-keg", qty: 60, price: 300 }, { item: "pet-1l", qty: 50, price: 20 },
              { item: "fish", qty: 5, price: 1800, lot_no: "F-9", expires_at: "2026-12-23" }] });
    await w.api.ok("POST", `${W}/docs/${d.id}/post`);
    // продажи с суммами: 10 × 0,5 по 4 ₼ (касса) и 2 × 1 л навынос по 7 ₼ (Wolt)
    await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "M-1", location_id: "narimanov", sold_at: "2026-12-10T12:00:00Z",
      lines: [{ product_id: "beer-draft-05", qty: 10, amount: 4000 }] });
    await w.device.ok("POST", `${W}/sales`, { source: "wolt", external_id: "M-2", location_id: "narimanov", sold_at: "2026-12-10T13:00:00Z",
      lines: [{ product_id: "beer-1l-togo", qty: 2, amount: 1400 }] });
    await w.device.ok("POST", `${W}/sales`, { source: "pos", external_id: "M-3", location_id: "narimanov", sold_at: "2026-12-10T14:00:00Z",
      lines: [{ product_id: "beer-draft-05", qty: 1 }] });
    // возврат 2 из 10 порций
    await w.cashier.ok("POST", `${W}/sales/pos/M-1/returns`, { external_id: "MR-1", lines: [{ product_id: "beer-draft-05", qty: 2 }] });
    // списание пены 0,3 л
    const wo = await w.api.ok("POST", `${W}/docs`, { type: "write_off", warehouse_from: w.wh.id, reason: "foam", doc_date: "2026-12-10T15:00:00Z",
      lines: [{ item: "beer-keg", qty: "0.3" }] });
    await w.manager.ok("POST", `${W}/docs/${wo.id}/post`);
  });

  test("маржа по товару и каналу; кассир не видит", async () => {
    const q = "from=2026-12-10T00:00:00Z&to=2026-12-31T00:00:00Z";
    expect((await w.cashier.call("GET", `${W}/reports/margin?${q}`)).status).toBe(403);
    const byItem = await w.manager.ok("GET", `${W}/reports/margin?${q}`);
    const b05 = byItem.find((r: any) => r.key === "beer-draft-05");
    // 11 продано − 2 возврата = 9; выручка 4000 − 800 = 3200; себестоимость 9 × 0,52 л × 3 ₼ = 14,04 ₼
    expect(b05).toMatchObject({ qty: "9.000", revenue: 3200, cost: 1404, margin: 1796, lines_without_price: 1 });
    const togo = byItem.find((r: any) => r.key === "beer-1l-togo");
    expect(togo).toMatchObject({ revenue: 1400, cost: 2 * 312 + 2 * 20 });
    const byChannel = await w.manager.ok("GET", `${W}/reports/margin?${q}&group=channel`);
    expect(byChannel.map((r: any) => [r.key, r.revenue])).toEqual([["pos", 3200], ["wolt", 1400]]);
  });

  test("план-факт: по тех. картам, списано и расхождение инвентаризации", async () => {
    const c = await w.api.ok("POST", `${W}/counts`, { warehouse_id: w.wh.id });
    const book = (await stock(sql, w.wh.id, "beer-keg")).qty;
    await Bun.sleep(5);
    await w.api.ok("PUT", `${W}/counts/${c.id}/lines`, { lines: [{ item: "beer-keg", counted_qty: (Number(book) - 0.5).toFixed(3) }] });
    await w.manager.ok("POST", `${W}/counts/${c.id}/complete`);
    const rows = await w.api.ok("GET", `${W}/reports/plan-fact?warehouse_id=${w.wh.id}&from=2026-12-10T00:00:00Z&to=2030-01-01T00:00:00Z`);
    const keg = rows.find((r: any) => r.code === "beer-keg");
    // 9 × 0,52 + 2 × 1,04 = 6,76 л по картам; 0,3 л пены; недостача 0,5 л → факт 7,56
    expect(keg).toMatchObject({ plan_qty: "6.760", write_off_qty: "0.300", count_diff_qty: "-0.500", actual_qty: "7.560", diff_pct: -7.4 });
    const counts = await w.api.ok("GET", `${W}/reports/count-results?from=2026-01-01T00:00:00Z&to=2030-01-01T00:00:00Z`);
    expect(counts.at(-1)).toMatchObject({ counted_items: 1, shortage_items: 1, shortage_cost: 150, surplus_cost: 0, net_cost: -150 });
  });

  test("списания по причинам и сотрудникам", async () => {
    const rows = await w.api.ok("GET", `${W}/reports/write-offs?from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z`);
    expect(rows).toEqual([{ reason: "foam", warehouse: "Nərimanov", user: "Владелец", docs: 1, cost: 90 }]);
  });

  test("ниже минимума и истекающие сроки", async () => {
    await w.manager.ok("PUT", `${W}/stock-rules`, { warehouse_id: w.wh.id, item_id: w.pet.id, min_qty: 100, max_qty: 150 });
    const low = await w.cashier.ok("GET", `${W}/reports/below-min`);
    expect(low).toEqual([{ warehouse: "Nərimanov", code: "pet-1l", name: "ПЭТ 1 л", unit: "pcs", qty: "48.000",
      min_qty: "100.000", max_qty: "150.000", to_order: "102.000" }]);
    const exp = await w.api.ok("GET", `${W}/reports/expiring?days=30`);
    const f9 = exp.find((r: any) => r.lot_no === "F-9");
    expect(f9).toMatchObject({ code: "fish", expires_at: "2026-12-23", qty: "5.000", cost: 9000 });
    expect(Number.isInteger(f9.days_left)).toBe(true);
    const cashierView = await w.cashier.ok("GET", `${W}/reports/expiring?days=30`);
    expect("cost" in cashierView[0]).toBe(false);
    expect((await w.api.call("GET", `${W}/reports/expiring?days=-1`)).status).toBe(400);
  });

  test("карточка товара: остаток после каждого движения сходится с остатком склада", async () => {
    const rows = await w.api.ok("GET", `${W}/reports/item-card?item=beer-keg&warehouse_id=${w.wh.id}`);
    expect(rows.at(-1).balance).toBe((await stock(sql, w.wh.id, "beer-keg")).qty);
    expect(rows.map((r: any) => r.doc_type)).toContain("count_adjust");
  });

  test("выгрузка в Excel и CSV: русские заголовки, суммы в манатах", async () => {
    const q = "from=2026-12-10T00:00:00Z&to=2026-12-31T00:00:00Z";
    const res = await raw(w.manager, `${W}/reports/margin?${q}&format=xlsx`);
    expect(res.headers.get("content-disposition")).toMatch(/margin-\d{4}-\d{2}-\d{2}\.xlsx/);
    const sheet = [...readXlsx(new Uint8Array(await res.arrayBuffer())).values()][0];
    expect(sheet[0].slice(0, 5)).toEqual(["Код", "Название", "Количество", "Выручка, ₼", "Себестоимость, ₼"]);
    expect(sheet.find((r) => r[0] === "beer-draft-05")!.slice(3, 6)).toEqual(["32", "14.04", "17.96"]);
    const csv = await (await raw(w.manager, `${W}/reports/write-offs?from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z&format=csv`)).text();
    expect(csv).toBe("\uFEFFПричина;Склад;Сотрудник;Документов;Себестоимость, ₼\r\nfoam;Nərimanov;Владелец;1;0.9\r\n");
    expect((await w.api.call("GET", `${W}/reports/nope`)).status).toBe(404);
    expect((await w.api.call("GET", `${W}/reports/turnover?warehouse_id=${w.wh.id}&from=2026-01-01T00:00:00Z&to=2030-01-01T00:00:00Z`)).status).toBe(200);
  });
});
