// Продажи с кассы, Wolt и Bolt Food: списание по тех. картам, возвраты, отмены.
import type { Sql } from "../db";
import { audit, emit } from "../core/events";
import { requireRole, type Ctx } from "../core/auth";
import { HttpError, fromMilli, mulDiv, toMilli, type Milli } from "../qty";
import { applyMoves, reverseDoc, type MoveReq } from "./ledger";
import { checkPeriod, resolveItem } from "./docs";

const STOCKED = new Set(["goods", "ingredient", "semi", "consumable", "tare"]);
const SOURCES = new Set(["pos", "wolt", "bolt", "api"]);
const MAX_DEPTH = 8;

export interface SaleIn {
  source: string; external_id: string; location_id: string; sold_at?: string;
  lines: Array<{ product_id: string; qty: string | number; modifiers?: string[]; amount?: number }>;
}

async function stableHash(v: unknown) {
  const s = JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Buffer.from(buf).toString("hex");
}

/** Раскладка: товар → что списать со склада. Возвращает null и причину, если разложить нельзя. */
export async function explode(tx: Sql, tenantId: string, itemId: string, kind: string, qty: Milli, at: Date,
                              depth = 0, path: string[] = []): Promise<{ parts: Map<string, Milli> } | { problem: string }> {
  if (depth > MAX_DEPTH || path.includes(itemId)) return { problem: "recipe_cycle" };
  const [r] = await tx`select id, yield_qty from wh.recipes
                       where tenant_id = ${tenantId} and item_id = ${itemId} and valid_from <= ${at}
                       order by valid_from desc limit 1`;
  const parts = new Map<string, Milli>();
  if (!r) {
    if (STOCKED.has(kind)) { parts.set(itemId, qty); return { parts }; }
    if (kind === "service") return { parts };
    return { problem: "no_recipe" };
  }
  const yieldQ = toMilli(r.yield_qty);
  const lines = await tx`select l.component_item_id, l.qty_gross, i.kind from wh.recipe_lines l
                         join core.items i on i.id = l.component_item_id where l.recipe_id = ${r.id}
                         order by l.component_item_id`;
  for (const l of lines) {
    const need = mulDiv(qty, toMilli(l.qty_gross), yieldQ);
    if (need === 0) continue;
    if (l.kind === "dish" || l.kind === "kit") {
      const sub = await explode(tx, tenantId, l.component_item_id, l.kind, need, at, depth + 1, [...path, itemId]);
      if ("problem" in sub) return sub;
      for (const [k, v] of sub.parts) parts.set(k, (parts.get(k) ?? 0) + v);
    } else {
      parts.set(l.component_item_id, (parts.get(l.component_item_id) ?? 0) + need);
    }
  }
  return { parts };
}

function validateSale(b: SaleIn) {
  if (!b || !SOURCES.has(b.source)) throw new HttpError(400, "bad_source", "source: pos, wolt, bolt или api");
  if (typeof b.external_id !== "string" || !b.external_id.trim() || b.external_id.length > 100)
    throw new HttpError(400, "bad_external_id", "Нужен номер чека или заказа (external_id)");
  if (typeof b.location_id !== "string") throw new HttpError(400, "bad_location", "Нужна точка (location_id)");
  if (!Array.isArray(b.lines) || !b.lines.length) throw new HttpError(400, "no_lines", "В чеке нет строк");
  if (b.lines.length > 500) throw new HttpError(400, "too_many_lines", "Больше 500 строк в чеке");
  if (b.sold_at && Number.isNaN(Date.parse(b.sold_at))) throw new HttpError(400, "bad_date", "Неверное время продажи");
  for (const l of b.lines) {
    if (typeof l?.product_id !== "string") throw new HttpError(400, "bad_line", "В строке нет товара");
    if (toMilli(l.qty) <= 0) throw new HttpError(400, "bad_quantity", "Количество должно быть больше нуля");
    if (l.amount !== undefined && l.amount !== null && (!Number.isSafeInteger(l.amount) || l.amount < 0))
      throw new HttpError(400, "bad_amount", "Сумма строки — целое число гяпиков, не меньше нуля");
  }
}

async function findSale(tx: Sql, tenantId: string, source: string, externalId: string) {
  const [d] = await tx`select * from wh.docs where tenant_id = ${tenantId} and type = 'sale'
                       and source = ${source} and external_id = ${externalId}`;
  return d;
}

export async function recordSale(sql: Sql, ctx: Ctx, body: SaleIn) {
  requireRole(ctx, "device");
  validateSale(body);
  const hash = await stableHash({ l: body.location_id, s: body.sold_at ?? null, lines: body.lines });
  return sql.begin(async (tx) => {
    const [loc] = await tx`select l.id, l.company_id, w.id as warehouse_id from core.locations l
                           left join wh.warehouses w on w.location_id = l.id and w.sales_default
                           where l.tenant_id = ${ctx.tenantId} and (l.code = ${body.location_id} or l.id::text = ${body.location_id})`;
    if (!loc) throw new HttpError(400, "bad_location", "Точка не найдена");
    if (!loc.warehouse_id) throw new HttpError(422, "no_sales_warehouse", "У точки не выбран склад для продаж");
    const soldAt = body.sold_at ? new Date(body.sold_at) : new Date();
    const [ins] = await tx`
      insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, source, external_id, payload_hash, created_by)
      values (${ctx.tenantId}, ${loc.company_id}, 'sale', ${soldAt}, 'draft', ${loc.warehouse_id}, ${body.source},
              ${body.external_id}, ${hash}, ${ctx.userId})
      on conflict (tenant_id, source, external_id) where external_id is not null do nothing
      returning id`;
    if (!ins) {
      const prev = await findSale(tx, ctx.tenantId, body.source, body.external_id);
      if (!prev || prev.payload_hash !== hash)
        throw new HttpError(409, "external_id_conflict", "Чек с этим номером уже есть, но с другими строками");
      return { id: prev.id, status: prev.status, idempotent: true };
    }
    const docId = ins.id;
    await tx`update wh.docs set payload = ${JSON.stringify(body)}::text::jsonb where id = ${docId}`;
    const [co] = await tx`select closed_until from core.companies where id = ${loc.company_id}`;
    if (co?.closed_until && new Date(co.closed_until) >= soldAt) {
      await tx`update wh.docs set status = 'held' where id = ${docId}`;
      await emit(tx, ctx.tenantId, "wh.sale.held", { doc_id: docId, external_id: body.external_id, reason: "period_closed" });
      return { id: docId, status: "held" };
    }
    const unmatched = await postSaleLines(tx, ctx, docId, loc.warehouse_id, soldAt, body);
    return { id: docId, status: "posted", unmatched };
  });
}

/** Раскладывает строки чека, пишет строки документа, неразобранное и движения; документ становится проведённым */
async function postSaleLines(tx: Sql, ctx: Ctx, docId: string, warehouseId: string, soldAt: Date, body: SaleIn) {
    const reqs: MoveReq[] = [];
    const unmatched: Array<{ code: string; qty: Milli; problem: string }> = [];
    let n = 0;
    for (const l of body.lines) {
      const qty = toMilli(l.qty);
      const item = await resolveItem(tx, ctx.tenantId, l.product_id);
      if (!item) { unmatched.push({ code: l.product_id, qty, problem: "unknown_product" }); continue; }
      const [line] = await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, qty, qty_base, amount)
                              values (${docId}, ${ctx.tenantId}, ${++n}, ${item.id}, ${fromMilli(qty)}, ${fromMilli(qty)}, ${l.amount ?? null})
                              returning id`;
      const parts = new Map<string, Milli>();
      const pieces = [{ item, qty }];
      for (const m of l.modifiers ?? []) {
        const mi = await resolveItem(tx, ctx.tenantId, m);
        if (!mi) { unmatched.push({ code: m, qty, problem: "unknown_modifier" }); continue; }
        pieces.push({ item: mi, qty });
      }
      for (const p of pieces) {
        const r = await explode(tx, ctx.tenantId, p.item.id, p.item.kind, p.qty, soldAt);
        if ("problem" in r) { unmatched.push({ code: p.item.code, qty: p.qty, problem: r.problem }); continue; }
        for (const [k, v] of r.parts) parts.set(k, (parts.get(k) ?? 0) + v);
      }
      for (const [itemId, q] of parts)
        reqs.push({ warehouseId, itemId, qty: -q, batch: "auto", lineId: line.id });
    }
    for (const u of unmatched)
      await tx`insert into wh.unmatched_sale_lines (tenant_id, doc_id, product_code, qty, problem)
               values (${ctx.tenantId}, ${docId}, ${u.code}, ${fromMilli(u.qty)}, ${u.problem})`;
    if (unmatched.length)
      await emit(tx, ctx.tenantId, "wh.sale.unmatched", { doc_id: docId, external_id: body.external_id, lines: unmatched.length });
    await applyMoves(tx, ctx.tenantId, docId, soldAt, reqs);
    await tx`update wh.docs set status = 'posted', posted_at = now() where id = ${docId}`;
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: docId, type: "sale", external_id: body.external_id });
    return unmatched.length;
}

/** Проводит чек, отложенный из-за закрытого периода: владелец, либо любой менеджер после открытия периода */
export async function postHeldSale(sql: Sql, ctx: Ctx, source: string, externalId: string) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const d0 = await findSale(tx, ctx.tenantId, source, externalId);
    if (!d0) throw new HttpError(404, "not_found", "Чек не найден");
    const [d] = await tx`select * from wh.docs where id = ${d0.id} for update`;
    if (d.status === "posted") return { id: d.id, status: "posted", already: true };
    if (d.status !== "held") throw new HttpError(409, "bad_status", "Чек не отложен");
    await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
    const unmatched = await postSaleLines(tx, ctx, d.id, d.warehouse_from, new Date(d.doc_date), d.payload);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "post_held", objectType: "doc", objectId: d.id });
    return { id: d.id, status: "posted", unmatched };
  });
}

export async function cancelSale(sql: Sql, ctx: Ctx, source: string, externalId: string) {
  requireRole(ctx, "cashier");
  return sql.begin(async (tx) => {
    const d0 = await findSale(tx, ctx.tenantId, source, externalId);
    if (!d0) throw new HttpError(404, "not_found", "Чек не найден");
    const [d] = await tx`select * from wh.docs where id = ${d0.id} for update`;
    if (d.status === "cancelled") return { id: d.id, status: "cancelled", already: true };
    const [ret] = await tx`select 1 from wh.docs where base_doc_id = ${d.id} and type = 'sale_return' and status = 'posted'`;
    if (ret) throw new HttpError(409, "has_returns", "По чеку есть возвраты, сначала отмените их");
    if (d.status === "posted") {
      await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
      await reverseDoc(tx, ctx.tenantId, d.id, d.doc_date);
    }
    await tx`update wh.docs set status = 'cancelled', cancelled_at = now() where id = ${d.id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "cancel_sale",
                      objectType: "doc", objectId: d.id, before: { status: d.status } });
    await emit(tx, ctx.tenantId, "wh.doc.cancelled", { doc_id: d.id, type: "sale", external_id: externalId });
    return { id: d.id, status: "cancelled" };
  });
}

export interface ReturnIn {
  external_id: string;
  lines: Array<{ product_id: string; qty: string | number; to_stock?: boolean }>;
}

/** Возврат по чеку: обратно ровно то, что списал чек (пропорционально), в ту же партию */
export async function returnSale(sql: Sql, ctx: Ctx, source: string, saleExternalId: string, body: ReturnIn) {
  requireRole(ctx, "cashier");
  if (typeof body?.external_id !== "string" || !body.external_id) throw new HttpError(400, "bad_external_id", "Нужен номер возврата");
  if (!Array.isArray(body.lines) || !body.lines.length) throw new HttpError(400, "no_lines", "В возврате нет строк");
  const hash = await stableHash({ sale: saleExternalId, lines: body.lines });
  return sql.begin(async (tx) => {
    const s0 = await findSale(tx, ctx.tenantId, source, saleExternalId);
    if (!s0) throw new HttpError(404, "not_found", "Чек не найден");
    const [sale] = await tx`select * from wh.docs where id = ${s0.id} for update`;
    if (sale.status !== "posted") throw new HttpError(409, "bad_status", "Возврат возможен только по проведённому чеку");
    const [ins] = await tx`
      insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_to, base_doc_id, source, external_id,
                           payload_hash, created_by, posted_at)
      values (${ctx.tenantId}, ${sale.company_id}, 'sale_return', now(), 'posted', ${sale.warehouse_from}, ${sale.id},
              ${source}, ${"ret:" + body.external_id}, ${hash}, ${ctx.userId}, now())
      on conflict (tenant_id, source, external_id) where external_id is not null do nothing
      returning id, doc_date`;
    if (!ins) {
      const [prev] = await tx`select id, payload_hash from wh.docs where tenant_id = ${ctx.tenantId} and source = ${source}
                              and external_id = ${"ret:" + body.external_id}`;
      if (prev.payload_hash !== hash) throw new HttpError(409, "external_id_conflict", "Возврат с этим номером уже есть с другими строками");
      return { id: prev.id, idempotent: true };
    }
    const reqs: MoveReq[] = [];
    let n = 0;
    for (const rl of body.lines) {
      const item = await resolveItem(tx, ctx.tenantId, rl.product_id);
      if (!item) throw new HttpError(400, "unknown_item", `Товар не найден: ${rl.product_id}`);
      let want = toMilli(rl.qty);
      if (want <= 0) throw new HttpError(400, "bad_quantity", "Количество должно быть больше нуля");
      const saleLines = await tx`select id, qty, amount from wh.doc_lines where doc_id = ${sale.id} and item_id = ${item.id} order by line_no`;
      const [already] = await tx`
        select coalesce(sum(l.qty), 0) as q from wh.doc_lines l join wh.docs d on d.id = l.doc_id
        where d.base_doc_id = ${sale.id} and d.type = 'sale_return' and d.status = 'posted' and l.item_id = ${item.id}`;
      const sold = saleLines.reduce((a: number, l: any) => a + toMilli(l.qty), 0);
      if (want > sold - toMilli(already.q)) throw new HttpError(409, "return_exceeds_sale", "Возврат больше проданного");
      const [rline] = await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, qty, qty_base, return_to_stock)
                               values (${ins.id}, ${ctx.tenantId}, ${++n}, ${item.id}, ${fromMilli(want)}, ${fromMilli(want)},
                                       ${rl.to_stock !== false}) returning id`;
      // уже возвращённое снимаем с первых строк чека, остальное — с последующих
      let skip = toMilli(already.q);
      let amount: number | null = 0; // доля суммы проданных строк, null — если у строки чека не было суммы
      for (const sl of saleLines) {
        if (want <= 0) break;
        const lq = toMilli(sl.qty);
        const before = Math.min(lq, skip); // уже возвращено с этой строки
        skip = Math.max(0, skip - lq);
        const take = Math.min(lq - before, want);
        if (take <= 0) continue;
        want -= take;
        if (sl.amount === null) amount = null;
        else if (amount !== null) amount += mulDiv(Number(sl.amount), before + take, lq) - mulDiv(Number(sl.amount), before, lq);
        const ms = await tx`select item_id, warehouse_id, batch_id, qty, cost from wh.moves
                            where doc_id = ${sale.id} and line_id = ${sl.id} and reverses is null order by id`;
        for (const m of ms) {
          // разность накопленных долей: при полном возврате сумма точно равна списанному
          const oq = -toMilli(m.qty), oc = -Number(m.cost);
          const back = mulDiv(oq, before + take, lq) - mulDiv(oq, before, lq);
          const cost = mulDiv(oc, before + take, lq) - mulDiv(oc, before, lq);
          if (back === 0) continue;
          reqs.push({ warehouseId: m.warehouse_id, itemId: m.item_id, qty: back, cost, batch: m.batch_id, lineId: rline.id });
          if (rl.to_stock === false)
            reqs.push({ warehouseId: m.warehouse_id, itemId: m.item_id, qty: -back, cost, batch: m.batch_id, lineId: rline.id });
        }
      }
      if (amount !== null) await tx`update wh.doc_lines set amount = ${amount} where id = ${rline.id}`;
    }
    await applyMoves(tx, ctx.tenantId, ins.id, ins.doc_date, reqs);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "return", objectType: "doc",
                      objectId: ins.id, after: body });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: ins.id, type: "sale_return", sale_id: sale.id });
    return { id: ins.id, status: "posted" };
  });
}
