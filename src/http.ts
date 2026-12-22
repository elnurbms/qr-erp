import type { Sql } from "./db";
import { authenticate, type Ctx } from "./core/auth";
import * as admin from "./core/admin";
import { HttpError } from "./qty";
import * as docs from "./wh/docs";
import * as sales from "./wh/sales";
import * as counts from "./wh/counts";
import * as catalog from "./wh/catalog";
import * as reports from "./wh/reports";
import { importFile, importTemplate } from "./core/importer";
import * as lists from "./core/lists";
import * as pur from "./wh/purchasing";
import * as journal from "./wh/journal";
import * as units from "./wh/units";
import * as repairs from "./wh/repairs";
import * as issues from "./wh/issues";
import appHtmlRaw from "./ui/app.html" with { type: "text" };
const appHtml = appHtmlRaw as unknown as string;
import { writeCsv, writeXlsx } from "./core/xlsx";

type Handler = (a: { sql: Sql; ctx: Ctx; body: any; p: string[]; q: URLSearchParams }) => Promise<unknown>;
const routes: Array<[string, RegExp, Handler, number?]> = [];
const r = (m: string, path: string, h: Handler, status?: number) =>
  routes.push([m, new RegExp("^" + path.replace(/:[a-z_]+/g, "([^/]+)") + "$"), h, status]);

// ядро
r("POST", "/api/core/v1/users", ({ sql, ctx, body }) => admin.createUser(sql, ctx, body), 201);
r("POST", "/api/core/v1/companies", ({ sql, ctx, body }) => admin.createCompany(sql, ctx, body), 201);
r("PUT", "/api/core/v1/companies/:id/closed-until", ({ sql, ctx, body, p }) => admin.closePeriod(sql, ctx, p[0], body));
r("POST", "/api/core/v1/locations", ({ sql, ctx, body }) => admin.createLocation(sql, ctx, body), 201);
r("POST", "/api/core/v1/partners", ({ sql, ctx, body }) => admin.createPartner(sql, ctx, body), 201);
r("POST", "/api/core/v1/items", ({ sql, ctx, body }) => admin.createItem(sql, ctx, body), 201);
r("PUT", "/api/core/v1/settings/:key", ({ sql, ctx, body, p }) => admin.putSetting(sql, ctx, p[0], body?.value));
r("POST", "/api/core/v1/webhooks", ({ sql, ctx, body }) => admin.createWebhook(sql, ctx, body), 201);
// склад
const W = "/api/wh/v1";
r("POST", `${W}/warehouses`, ({ sql, ctx, body }) => admin.createWarehouse(sql, ctx, body), 201);
r("POST", `${W}/reasons`, ({ sql, ctx, body }) => admin.createReason(sql, ctx, body), 201);
r("PUT", `${W}/stock-rules`, ({ sql, ctx, body }) => admin.putStockRule(sql, ctx, body));
r("PUT", `${W}/recipes/:item`, ({ sql, ctx, body, p }) => catalog.putRecipe(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/sales`, ({ sql, ctx, body }) => sales.recordSale(sql, ctx, body), 201);
r("POST", `${W}/sales/:source/:ext/returns`, ({ sql, ctx, body, p }) => sales.returnSale(sql, ctx, p[0], decodeURIComponent(p[1]), body), 201);
r("POST", `${W}/sales/:source/:ext/post`, ({ sql, ctx, p }) => sales.postHeldSale(sql, ctx, p[0], decodeURIComponent(p[1])));
r("DELETE", `${W}/sales/:source/:ext`, ({ sql, ctx, p }) => sales.cancelSale(sql, ctx, p[0], decodeURIComponent(p[1])));
r("GET", `${W}/stock`, ({ sql, ctx, q }) => catalog.getStock(sql, ctx, q));
r("GET", `${W}/barcodes/:code`, ({ sql, ctx, p }) => catalog.lookupBarcode(sql, ctx, decodeURIComponent(p[0])));
r("POST", `${W}/docs`, ({ sql, ctx, body }) => docs.createDraft(sql, ctx, body), 201);
r("POST", `${W}/docs/:id/post`, ({ sql, ctx, p }) => docs.postDoc(sql, ctx, p[0]));
r("POST", `${W}/docs/:id/cancel`, ({ sql, ctx, p }) => docs.cancelDoc(sql, ctx, p[0]));
r("POST", `${W}/transfers/:id/receive`, ({ sql, ctx, body, p }) => docs.receiveTransfer(sql, ctx, p[0], body?.lines), 201);
r("POST", `${W}/counts`, ({ sql, ctx, body }) => counts.startCount(sql, ctx, body), 201);
r("PUT", `${W}/counts/:id/lines`, ({ sql, ctx, body, p }) => counts.putCountLines(sql, ctx, p[0], body?.lines));
r("GET", `${W}/counts/:id`, ({ sql, ctx, p }) => counts.getCount(sql, ctx, p[0]));
r("POST", `${W}/counts/:id/complete`, ({ sql, ctx, p }) => counts.completeCount(sql, ctx, p[0]));
r("GET", `${W}/reports/:name`, async ({ sql, ctx, p, q }) => {
  const name = p[0];
  const fn = name === "turnover" ? catalog.turnover : reports.REPORTS[name];
  if (!fn) throw new HttpError(404, "not_found", "Нет такого отчёта");
  const rows = (await fn(sql, ctx, q)) as Array<Record<string, unknown>>;
  const format = q.get("format") ?? "json";
  if (format === "json") return rows;
  if (format !== "xlsx" && format !== "csv") throw new HttpError(400, "bad_format", "format: json, xlsx или csv");
  return exportRows(name, rows, format);
});
// импорт товаров, тех. карт и остатков из Excel или CSV
// списки для экранов
r("GET", "/api/core/v1/me", ({ sql, ctx }) => lists.me(sql, ctx));
r("GET", "/api/core/v1/companies", ({ sql, ctx }) => lists.companies(sql, ctx));
r("GET", "/api/core/v1/locations", ({ sql, ctx }) => lists.locations(sql, ctx));
r("GET", "/api/core/v1/partners", ({ sql, ctx }) => lists.partners(sql, ctx));
r("GET", "/api/core/v1/users", ({ sql, ctx }) => lists.users(sql, ctx));
r("GET", "/api/core/v1/items", ({ sql, ctx, q }) => lists.items(sql, ctx, q));
r("GET", "/api/core/v1/items/:id/recipe", ({ sql, ctx, p }) => lists.recipe(sql, ctx, p[0]));
r("GET", `${W}/warehouses`, ({ sql, ctx }) => lists.warehouses(sql, ctx));
r("GET", `${W}/reasons`, ({ sql, ctx }) => lists.reasons(sql, ctx));
r("GET", `${W}/stock-rules`, ({ sql, ctx, q }) => lists.stockRules(sql, ctx, q));
r("GET", `${W}/docs`, ({ sql, ctx, q }) => lists.docList(sql, ctx, q));
r("GET", `${W}/docs/:id`, ({ sql, ctx, p }) => lists.docGet(sql, ctx, p[0]));
r("GET", `${W}/counts`, ({ sql, ctx, q }) => lists.countList(sql, ctx, q));
r("GET", `${W}/reports-meta`, async () => ({ titles: reports.TITLES, money: [...reports.MONEY] }));

// карточка товара, главная, заказы, оплаты
r("GET", "/api/core/v1/items/:id", ({ sql, ctx, p }) => pur.itemDetail(sql, ctx, p[0]));
r("PATCH", "/api/core/v1/items/:id", ({ sql, ctx, body, p }) => pur.updateItem(sql, ctx, p[0], body));
r("GET", `${W}/dashboard`, ({ sql, ctx, q }) => pur.dashboard(sql, ctx, q));
r("POST", `${W}/purchase-orders`, ({ sql, ctx, body }) => pur.createOrder(sql, ctx, body), 201);
r("GET", `${W}/purchase-orders`, ({ sql, ctx, q }) => pur.listOrders(sql, ctx, q));
r("GET", `${W}/purchase-orders/:id`, ({ sql, ctx, p }) => pur.getOrder(sql, ctx, p[0]));
r("POST", `${W}/purchase-orders/:id/receive`, ({ sql, ctx, body, p }) => pur.receiveOrder(sql, ctx, p[0], body), 201);
r("POST", `${W}/purchase-orders/:id/close`, ({ sql, ctx, p }) => pur.setOrderStatus(sql, ctx, p[0], "closed"));
r("POST", `${W}/purchase-orders/:id/cancel`, ({ sql, ctx, p }) => pur.setOrderStatus(sql, ctx, p[0], "cancelled"));
r("GET", "/api/core/v1/partner-balances", ({ sql, ctx }) => pur.partnerBalances(sql, ctx));
r("GET", "/api/core/v1/partners/:id/ledger", ({ sql, ctx, p }) => pur.partnerLedger(sql, ctx, p[0]));
r("POST", "/api/core/v1/payments", ({ sql, ctx, body }) => pur.createPayment(sql, ctx, body), 201);
r("POST", "/api/core/v1/payments/:id/cancel", ({ sql, ctx, p }) => pur.cancelPayment(sql, ctx, p[0]));

// журналы
r("GET", `${W}/moves`, async ({ sql, ctx, q }) => {
  const rows = await journal.moves(sql, ctx, q);
  const f = q.get("format") ?? "json";
  if (f === "json") return rows;
  if (f !== "xlsx" && f !== "csv") throw new HttpError(400, "bad_format", "format: json, xlsx или csv");
  const RU: Record<string, string> = { receipt: "Приёмка", write_off: "Списание", transfer: "Перемещение", transfer_receive: "Приём перемещения",
    return_to_supplier: "Возврат поставщику", surplus: "Излишки", opening: "Начальные остатки", sale: "Продажа", sale_return: "Возврат покупателя",
    count_adjust: "Итог инвентаризации", posted: "проведён", cancelled: "отменён", draft: "черновик", held: "отложен" };
  return exportRows("moves", rows.map(({ move_id, doc_id, item_id, ...r }: any) =>
    ({ ...r, doc_type: RU[r.doc_type] ?? r.doc_type, doc_status: RU[r.doc_status] ?? r.doc_status, reversal: r.reversal ? "да" : "" })), f);
});
r("GET", `${W}/units`, ({ sql, ctx, q }) => units.listUnits(sql, ctx, q));
r("GET", `${W}/units/:id`, ({ sql, ctx, p }) => units.getUnit(sql, ctx, decodeURIComponent(p[0])));
r("PATCH", `${W}/units/:id`, ({ sql, ctx, body, p }) => units.updateUnit(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/units/:id/condition`, ({ sql, ctx, body, p }) => units.changeCondition(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/units/:id/write-off`, ({ sql, ctx, body, p }) => units.writeOffUnit(sql, ctx, decodeURIComponent(p[0]), body), 201);
r("GET", `${W}/units/:id/events/:ev/photo`, ({ sql, ctx, p }) => units.eventPhoto(sql, ctx, decodeURIComponent(p[0]), p[1]));
r("POST", `${W}/units/:id/meter`, ({ sql, ctx, body, p }) => repairs.setMeter(sql, ctx, decodeURIComponent(p[0]), body));
r("GET", "/api/core/v1/staff", ({ sql, ctx }) => lists.staff(sql, ctx));
r("GET", `${W}/repairs`, ({ sql, ctx, q }) => repairs.listRepairs(sql, ctx, q));
r("GET", `${W}/repairs/stats`, ({ sql, ctx, q }) => repairs.repairStats(sql, ctx, q));
r("POST", `${W}/repairs`, ({ sql, ctx, body }) => repairs.createRepair(sql, ctx, body), 201);
r("GET", `${W}/repairs/:id`, ({ sql, ctx, p }) => repairs.getRepair(sql, ctx, p[0]));
r("PATCH", `${W}/repairs/:id`, ({ sql, ctx, body, p }) => repairs.updateRepair(sql, ctx, p[0], body));
r("POST", `${W}/repairs/:id/start`, ({ sql, ctx, body, p }) => repairs.startRepair(sql, ctx, p[0], body));
r("POST", `${W}/repairs/:id/parts`, ({ sql, ctx, body, p }) => repairs.addParts(sql, ctx, p[0], body), 201);
r("POST", `${W}/repairs/:id/finish`, ({ sql, ctx, body, p }) => repairs.finishRepair(sql, ctx, p[0], body));
r("POST", `${W}/repairs/:id/cancel`, ({ sql, ctx, body, p }) => repairs.cancelRepair(sql, ctx, p[0], body));
r("GET", `${W}/maintenance/plans`, ({ sql, ctx, q }) => repairs.listPlans(sql, ctx, q));
r("POST", `${W}/maintenance/plans`, ({ sql, ctx, body }) => repairs.createPlan(sql, ctx, body), 201);
r("PATCH", `${W}/maintenance/plans/:id`, ({ sql, ctx, body, p }) => repairs.updatePlan(sql, ctx, p[0], body));
r("GET", `${W}/maintenance/due`, ({ sql, ctx, q }) => repairs.maintenanceDue(sql, ctx, q));
r("GET", `${W}/sites`, ({ sql, ctx, q }) => issues.listSites(sql, ctx, q));
r("POST", `${W}/sites`, ({ sql, ctx, body }) => issues.createSite(sql, ctx, body), 201);
r("PATCH", `${W}/sites/:id`, ({ sql, ctx, body, p }) => issues.updateSite(sql, ctx, p[0], body));
r("GET", `${W}/issues`, ({ sql, ctx, q }) => issues.listIssues(sql, ctx, q));
r("GET", `${W}/issues/on-hand`, ({ sql, ctx, q }) => issues.onHand(sql, ctx, q));
r("GET", `${W}/issues/holders`, ({ sql, ctx }) => issues.holders(sql, ctx));
r("POST", `${W}/issues`, ({ sql, ctx, body }) => issues.createIssue(sql, ctx, body), 201);
r("GET", `${W}/issues/:id`, ({ sql, ctx, p }) => issues.getIssue(sql, ctx, p[0]));
r("POST", `${W}/issues/:id/return`, ({ sql, ctx, body, p }) => issues.returnUnits(sql, ctx, p[0], body));
r("POST", `${W}/issues/:id/transfer`, ({ sql, ctx, body, p }) => issues.transferIssue(sql, ctx, p[0], body), 201);
r("POST", `${W}/issues/:id/lost`, ({ sql, ctx, body, p }) => issues.markLost(sql, ctx, p[0], body));
r("POST", `${W}/issues/:id/ack`, ({ sql, ctx, p }) => issues.ackIssue(sql, ctx, p[0]));
r("GET", "/api/core/v1/audit", ({ sql, ctx, q }) => journal.actions(sql, ctx, q));

r("POST", "/api/core/v1/import", ({ sql, ctx, body }) => importFile(sql, ctx, body));
r("GET", "/api/core/v1/import/template", async () => file(importTemplate(), "qr-erp-import.xlsx"));

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const file = (data: Uint8Array | string, name: string) => new Response(data as BodyInit, { headers: {
  "content-type": typeof data === "string" ? "text/csv; charset=utf-8" : XLSX,
  "content-disposition": `attachment; filename="${name}"` } });

/** Отчёт в Excel или CSV: русские заголовки, суммы в манатах */
function exportRows(name: string, rows: Array<Record<string, unknown>>, format: "xlsx" | "csv") {
  const keys = rows.length ? Object.keys(rows[0]).filter((k) => !k.endsWith("_id") || k === "count_id") : [];
  const table: unknown[][] = [keys.map((k) => reports.TITLES[k] ?? k)];
  for (const row of rows) table.push(keys.map((k) => {
    const v = row[k];
    return reports.MONEY.has(k) && typeof v === "number" ? v / 100 : v;
  }));
  const stamp = new Date().toISOString().slice(0, 10);
  return format === "csv" ? file(writeCsv(table), `${name}-${stamp}.csv`) : file(writeXlsx([{ name, rows: table }]), `${name}-${stamp}.xlsx`);
}

// Экраны: одна страница, токен хранится в браузере, все данные идут через тот же API с проверкой прав на сервере
const page = () => new Response(appHtml, { headers: {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
} });

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

// Отпечаток запущенного файла: по нему видно, что на сервере ровно та сборка, что проверялась
let buildId: Promise<string> | null = null;
const getBuildId = () => (buildId ??= Bun.file(Bun.main).bytes()
  .then((b) => new Bun.CryptoHasher("sha256").update(b).digest("hex").slice(0, 16))
  .catch(() => "unknown"));

export function makeHandler(sql: Sql) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json(200, { ok: true, build: await getBuildId() });
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/app")) return page();
    try {
      const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (!route) return json(404, { error: "not_found", message: "Нет такого метода" });
      const ctx = await authenticate(sql, req.headers.get("authorization"));
      let body: any = undefined;
      if (req.method !== "GET" && req.method !== "DELETE") {
        const text = await req.text();
        if (text.length > 1_000_000) throw new HttpError(413, "too_large", "Слишком большой запрос");
        try { body = text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, "bad_json", "Тело запроса не JSON"); }
      }
      const p = url.pathname.match(route[1])!.slice(1);
      const res = await route[2]({ sql, ctx, body, p, q: url.searchParams });
      return res instanceof Response ? res : json(route[3] ?? 200, res);
    } catch (e: any) {
      if (e instanceof HttpError) return json(e.status, { error: e.code, message: e.message, ...(e as any).details ? { details: (e as any).details } : {} });
      if (e?.errno === "23505" || e?.code === "23505") return json(409, { error: "conflict", message: "Запись уже есть" });
      console.error(e);
      return json(500, { error: "internal", message: "Внутренняя ошибка" });
    }
  };
}
