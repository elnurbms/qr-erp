// Инвентаризация: расхождение считается от остатка на момент подсчёта строки,
// поэтому продажи во время подсчёта учитываются верно.
import type { Sql } from "../db";
import { audit, emit } from "../core/events";
import { canSeeCost, requireRole, type Ctx } from "../core/auth";
import { HttpError, fromMilli, toMilli } from "../qty";
import { applyMoves, type MoveReq } from "./ledger";
import { getWarehouse, resolveItem } from "./docs";

const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

export async function startCount(sql: Sql, ctx: Ctx, body: { warehouse_id: string; blind?: boolean }) {
  requireRole(ctx, "storekeeper");
  return sql.begin(async (tx) => {
    const w = await getWarehouse(tx, ctx.tenantId, body?.warehouse_id);
    if (!w || w.kind === "transit") throw new HttpError(400, "bad_warehouse", "Склад не найден");
    const [c] = await tx`insert into wh.counts (tenant_id, warehouse_id, blind) values (${ctx.tenantId}, ${w.id}, ${!!body.blind})
                         on conflict do nothing returning id`;
    if (!c) throw new HttpError(409, "count_open", "На этом складе уже идёт инвентаризация");
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "start", objectType: "count", objectId: c.id });
    return { id: c.id, status: "open" };
  });
}

async function lockCount(tx: Sql, tenantId: string, id: string) {
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Инвентаризация не найдена");
  const [c] = await tx`select * from wh.counts where tenant_id = ${tenantId} and id = ${id} for update`;
  if (!c) throw new HttpError(404, "not_found", "Инвентаризация не найдена");
  return c;
}

export async function putCountLines(sql: Sql, ctx: Ctx, id: string, lines: Array<{ item: string; counted_qty: string | number; counted_at?: string }>) {
  requireRole(ctx, "cashier");
  if (!Array.isArray(lines) || !lines.length) throw new HttpError(400, "no_lines", "Нет строк подсчёта");
  return sql.begin(async (tx) => {
    const c = await lockCount(tx, ctx.tenantId, id);
    if (c.status !== "open") throw new HttpError(409, "bad_status", "Инвентаризация уже закрыта");
    for (const l of lines) {
      const item = await resolveItem(tx, ctx.tenantId, l.item);
      if (!item) throw new HttpError(400, "unknown_item", `Товар не найден: ${l.item}`);
      const q = toMilli(l.counted_qty);
      if (q < 0) throw new HttpError(400, "bad_quantity", "Подсчёт не может быть отрицательным");
      const at = l.counted_at ? new Date(l.counted_at) : new Date();
      if (Number.isNaN(at.getTime())) throw new HttpError(400, "bad_date", "Неверное время подсчёта");
      await tx`insert into wh.count_lines (count_id, item_id, counted_qty, counted_at)
               values (${id}, ${item.id}, ${fromMilli(q)}, ${at})
               on conflict (count_id, item_id) do update set counted_qty = excluded.counted_qty, counted_at = excluded.counted_at`;
    }
    return { id, lines: lines.length };
  });
}

async function bookQty(tx: Sql, warehouseId: string, itemId: string, at: Date) {
  const [r] = await tx`select coalesce(sum(qty), 0) as q from wh.moves
                       where warehouse_id = ${warehouseId} and item_id = ${itemId} and moved_at <= ${at}`;
  return toMilli(r.q);
}

export async function getCount(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "cashier");
  const c = await sql.begin((tx) => lockCount(tx, ctx.tenantId, id));
  const lines = await sql`select l.item_id, i.code, l.counted_qty, l.counted_at from wh.count_lines l
                          join core.items i on i.id = l.item_id where l.count_id = ${id} order by i.code`;
  const showBook = !c.blind || canSeeCost(ctx);
  const out = [];
  for (const l of lines) {
    const row: any = { item_id: l.item_id, code: l.code, counted_qty: l.counted_qty };
    if (showBook) row.book_qty = fromMilli(await bookQty(sql, c.warehouse_id, l.item_id, new Date(l.counted_at)));
    out.push(row);
  }
  return { id, status: c.status, blind: c.blind, lines: out };
}

export async function completeCount(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const c = await lockCount(tx, ctx.tenantId, id);
    if (c.status === "completed") return { id, status: "completed", already: true, doc_id: c.result_doc_id };
    if (c.status !== "open") throw new HttpError(409, "bad_status", "Инвентаризация отменена");
    const [w] = await tx`select company_id from wh.warehouses where id = ${c.warehouse_id}`;
    const lines = await tx`select item_id, counted_qty, counted_at from wh.count_lines where count_id = ${id} order by item_id`;
    const [doc] = await tx`insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, warehouse_to, created_by, posted_at)
                           values (${ctx.tenantId}, ${w.company_id}, 'count_adjust', now(), 'posted', ${c.warehouse_id},
                                   ${null}, ${ctx.userId}, now()) returning id`;
    // строки по времени подсчёта: движения пишутся тем же временем
    let surplus = 0, shortage = 0;
    for (const l of lines) {
      const at = new Date(l.counted_at);
      const diff = toMilli(l.counted_qty) - (await bookQty(tx, c.warehouse_id, l.item_id, at));
      if (diff === 0) continue;
      const req: MoveReq = { warehouseId: c.warehouse_id, itemId: l.item_id, qty: diff, batch: diff < 0 ? "auto" : null };
      const r = await applyMoves(tx, ctx.tenantId, doc.id, at, [req]);
      for (const m of r.moves) (m.cost >= 0 ? (surplus += m.cost) : (shortage -= m.cost));
    }
    await tx`update wh.counts set status = 'completed', completed_at = now(), result_doc_id = ${doc.id} where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "complete", objectType: "count",
                      objectId: id, after: { surplus_cost: surplus, shortage_cost: shortage } });
    await emit(tx, ctx.tenantId, "wh.count.completed", { count_id: id, doc_id: doc.id, surplus_cost: surplus, shortage_cost: shortage });
    return { id, status: "completed", doc_id: doc.id, surplus_cost: surplus, shortage_cost: shortage };
  });
}
