// Складские документы: черновик → проведение → отмена.
import { inTx, type Sql } from "../db";
import { audit, emit } from "../core/events";
import { requireRole, type Ctx } from "../core/auth";
import { HttpError, fromMilli, mulDiv, mulMilli, toMilli, type Milli } from "../qty";
import { applyMoves, lockBalances, reverseDoc, type MoveReq } from "./ledger";
import * as units from "./units";

export const MANUAL_TYPES = ["receipt", "write_off", "transfer", "return_to_supplier", "surplus", "opening"] as const;
type ManualType = (typeof MANUAL_TYPES)[number];

const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

export async function resolveItem(tx: Sql, tenantId: string, ref: string) {
  const rows = isUuid(ref)
    ? await tx`select id, code, kind from core.items where tenant_id = ${tenantId} and id = ${ref}`
    : await tx`select id, code, kind from core.items where tenant_id = ${tenantId} and code = ${ref}`;
  return rows[0] as { id: string; code: string; kind: string } | undefined;
}

export async function getWarehouse(tx: Sql, tenantId: string, id: unknown) {
  if (!isUuid(id)) return undefined;
  const [w] = await tx`select id, company_id, kind from wh.warehouses where tenant_id = ${tenantId} and id = ${id}`;
  return w as { id: string; company_id: string; kind: string } | undefined;
}

export async function transitWarehouse(tx: Sql, tenantId: string, companyId: string): Promise<string> {
  await tx`insert into wh.warehouses (tenant_id, company_id, name, kind)
           values (${tenantId}, ${companyId}, 'В пути', 'transit')
           on conflict do nothing`;
  const [w] = await tx`select id from wh.warehouses where tenant_id = ${tenantId} and company_id = ${companyId} and kind = 'transit'`;
  return w.id;
}

export interface DocLineIn {
  item: string; pack_id?: string; qty: string | number; price?: number;
  lot_no?: string; expires_at?: string; return_to_stock?: boolean; units?: unknown;
}
export interface DocIn {
  type: ManualType; doc_date?: string; warehouse_from?: string; warehouse_to?: string;
  partner_id?: string; reason?: string; order_ref?: string; business_unit_id?: string; lines: DocLineIn[];
}

export async function createDraft(sql: Sql, ctx: Ctx, body: DocIn) {
  requireRole(ctx, "storekeeper");
  if (!MANUAL_TYPES.includes(body?.type as ManualType)) throw new HttpError(400, "bad_type", "Неизвестный тип документа");
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new HttpError(400, "no_lines", "В документе нет строк");
  const t = body.type;
  const needFrom = ["write_off", "transfer", "return_to_supplier"].includes(t);
  const needTo = ["receipt", "transfer", "surplus", "opening"].includes(t);
  return inTx(sql, async (tx) => {
    const from = needFrom ? await getWarehouse(tx, ctx.tenantId, body.warehouse_from) : undefined;
    const to = needTo ? await getWarehouse(tx, ctx.tenantId, body.warehouse_to) : undefined;
    if (needFrom && !from) throw new HttpError(400, "bad_warehouse", "Не указан склад-отправитель");
    if (needTo && !to) throw new HttpError(400, "bad_warehouse", "Не указан склад-получатель");
    if (from?.kind === "transit" || to?.kind === "transit") throw new HttpError(400, "bad_warehouse", "Склад «В пути» служебный");
    if (t === "transfer" && from!.id === to!.id) throw new HttpError(400, "same_warehouse", "Перемещение в тот же склад");
    if (t === "transfer" && from!.company_id !== to!.company_id)
      throw new HttpError(400, "cross_company", "Перемещение между юрлицами оформляется внутренней продажей (этап 3)");
    let partnerId: string | null = null;
    if (t === "receipt" || t === "return_to_supplier") {
      if (!isUuid(body.partner_id)) throw new HttpError(400, "no_partner", "Не указан поставщик");
      const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${body.partner_id!}`;
      if (!p) throw new HttpError(400, "no_partner", "Поставщик не найден");
      partnerId = p.id;
    }
    let reasonId: string | null = null;
    if (t === "write_off") {
      if (!body.reason) throw new HttpError(400, "no_reason", "Списание без причины не проводится");
      const [r] = await tx`select id from wh.reasons where tenant_id = ${ctx.tenantId} and code = ${body.reason}`;
      if (!r) throw new HttpError(400, "no_reason", "Причина списания не найдена");
      reasonId = r.id;
    }
    const companyId = (from ?? to)!.company_id;
    const [doc] = await tx`
      insert into wh.docs (tenant_id, company_id, business_unit_id, type, doc_date, warehouse_from, warehouse_to,
                           partner_id, reason_id, order_ref, created_by)
      values (${ctx.tenantId}, ${companyId}, ${body.business_unit_id ?? null}, ${t},
              ${body.doc_date ? new Date(body.doc_date) : new Date()}, ${from?.id ?? null}, ${to?.id ?? null},
              ${partnerId}, ${reasonId}, ${body.order_ref ?? null}, ${ctx.userId})
      returning id, number`;
    let n = 0;
    for (const l of body.lines) {
      const item = await resolveItem(tx, ctx.tenantId, l.item);
      if (!item) throw new HttpError(400, "unknown_item", `Товар не найден: ${l.item}`);
      const qty = toMilli(l.qty);
      if (qty <= 0) throw new HttpError(400, "bad_quantity", "Количество должно быть больше нуля");
      let factor = 1000;
      if (l.pack_id) {
        const [p] = await tx`select factor from core.item_packs where tenant_id = ${ctx.tenantId} and id = ${l.pack_id} and item_id = ${item.id}`;
        if (!p) throw new HttpError(400, "bad_pack", "Упаковка не найдена");
        factor = toMilli(p.factor);
      }
      const qtyBase = mulMilli(qty, factor);
      if (qtyBase <= 0) throw new HttpError(400, "bad_quantity", "Количество в базовой единице меньше 0,001");
      if (l.price !== undefined && (!Number.isInteger(l.price) || l.price < 0))
        throw new HttpError(400, "bad_price", "Цена — целое число гяпиков, не меньше нуля");
      if (t === "receipt" && l.price === undefined) throw new HttpError(400, "no_price", "В приёмке нужна цена закупки");
      const unitSpec = await units.checkDraftUnits(tx, ctx, t, item, fromMilli(qtyBase), from?.id ?? null, l.units);
      await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, pack_id, qty, qty_base, price, lot_no, expires_at, units)
               values (${doc.id}, ${ctx.tenantId}, ${++n}, ${item.id}, ${l.pack_id ?? null}, ${fromMilli(qty)},
                       ${fromMilli(qtyBase)}, ${l.price ?? null}, ${l.lot_no ?? null}, ${l.expires_at ?? null},
                       ${unitSpec === null ? null : JSON.stringify(unitSpec)}::text::jsonb)`;
    }
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create",
                      objectType: "doc", objectId: doc.id, after: body });
    return { id: doc.id, number: Number(doc.number), status: "draft" };
  });
}

async function lockDoc(tx: Sql, tenantId: string, id: string) {
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Документ не найден");
  const [d] = await tx`select * from wh.docs where tenant_id = ${tenantId} and id = ${id} for update`;
  if (!d) throw new HttpError(404, "not_found", "Документ не найден");
  return d;
}

export async function checkPeriod(tx: Sql, ctx: Ctx, companyId: string, date: Date) {
  const [c] = await tx`select closed_until from core.companies where id = ${companyId}`;
  if (c?.closed_until && new Date(c.closed_until) >= date && ctx.role !== "owner")
    throw new HttpError(409, "period_closed", "Период закрыт: документ задним числом проводит только владелец");
}

export async function postDoc(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (!MANUAL_TYPES.includes(d.type)) throw new HttpError(409, "wrong_type", "Этот документ проводится своим методом");
    if (d.status === "posted") return { id, status: "posted", already: true };
    if (d.status !== "draft") throw new HttpError(409, "bad_status", `Документ в статусе ${d.status}`);
    if (d.type === "write_off") requireRole(ctx, "manager");
    await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
    const lines = await tx`select * from wh.doc_lines where doc_id = ${id} order by line_no`;
    const reqs: MoveReq[] = [];
    for (const l of lines) {
      const q = toMilli(l.qty_base);
      const lineCost = l.price === null ? undefined : mulDiv(Number(l.price), toMilli(l.qty), 1000);
      switch (d.type as ManualType) {
        case "receipt": {
          const [b] = await tx`insert into wh.batches (tenant_id, item_id, partner_id, lot_no, received_at, expires_at, unit_cost)
            values (${ctx.tenantId}, ${l.item_id}, ${d.partner_id}, ${l.lot_no}, ${d.doc_date}, ${l.expires_at},
                    ${(lineCost! / (q / 1000)).toFixed(4)}) returning id`;
          reqs.push({ warehouseId: d.warehouse_to, itemId: l.item_id, qty: q, cost: lineCost, batch: b.id, lineId: l.id });
          break;
        }
        case "opening":
        case "surplus":
          reqs.push({ warehouseId: d.warehouse_to, itemId: l.item_id, qty: q, cost: lineCost, batch: null, lineId: l.id });
          break;
        case "write_off":
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: "auto", lineId: l.id });
          break;
        case "return_to_supplier": {
          const [r] = await tx`
            select coalesce(sum(case when d2.type = 'receipt' then l2.qty_base else -l2.qty_base end), 0) as avail
            from wh.doc_lines l2 join wh.docs d2 on d2.id = l2.doc_id
            where d2.tenant_id = ${ctx.tenantId} and d2.partner_id = ${d.partner_id} and l2.item_id = ${l.item_id}
              and d2.status = 'posted' and d2.type in ('receipt','return_to_supplier')`;
          if (q > toMilli(r.avail))
            throw new HttpError(409, "return_exceeds_receipt", "Возврат больше, чем принято от этого поставщика");
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: `partner:${d.partner_id}`, costFromBatch: true, lineId: l.id });
          break;
        }
        case "transfer":
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: "auto", lineId: l.id });
          break;
      }
    }
    let transit: string | null = null;
    if (d.type === "transfer") {
      // блокируем остатки и отправителя, и «В пути» сразу, в общем порядке — иначе возможна взаимная блокировка с приёмкой
      transit = await transitWarehouse(tx, ctx.tenantId, d.company_id);
      await lockBalances(tx, ctx.tenantId, reqs.flatMap((r) => [[r.warehouseId, r.itemId], [transit!, r.itemId]] as Array<[string, string]>));
    }
    const res = await applyMoves(tx, ctx.tenantId, id, d.doc_date, reqs);
    if (transit) {
      // зеркальный приход на склад «В пути» с теми же партиями и стоимостью
      await applyMoves(tx, ctx.tenantId, id, d.doc_date, res.moves.map((m) => ({
        warehouseId: transit, itemId: m.itemId, qty: -m.qty, cost: -m.cost, batch: m.batchId, lineId: m.lineId,
      })));
    }
    await units.onPost(tx, ctx, d);
    await tx`update wh.docs set status = 'posted', posted_at = now() where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "post", objectType: "doc", objectId: id });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: id, type: d.type });
    return { id, status: "posted" };
  });
}

export async function cancelDoc(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (d.status === "cancelled") return { id, status: "cancelled", already: true };
    if (d.type === "count_adjust") throw new HttpError(409, "wrong_type", "Итог инвентаризации не отменяется; проведите новую инвентаризацию");
    if (d.type === "transfer") {
      const [rcv] = await tx`select 1 from wh.docs where base_doc_id = ${id} and type = 'transfer_receive' and status = 'posted'`;
      if (rcv) throw new HttpError(409, "already_received", "Перемещение уже принято, отменить нельзя");
    }
    if (d.type === "sale") {
      const [ret] = await tx`select 1 from wh.docs where base_doc_id = ${id} and type = 'sale_return' and status = 'posted'`;
      if (ret) throw new HttpError(409, "has_returns", "По чеку есть возвраты, сначала отмените их");
    }
    if (d.status === "posted") {
      await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
      await units.onCancel(tx as unknown as Sql, ctx, d);
      await reverseDoc(tx, ctx.tenantId, id, d.doc_date);
    }
    await tx`update wh.docs set status = 'cancelled', cancelled_at = now() where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "cancel", objectType: "doc",
                      objectId: id, before: { status: d.status } });
    await emit(tx, ctx.tenantId, "wh.doc.cancelled", { doc_id: id, type: d.type });
    return { id, status: "cancelled" };
  });
}

/** Приёмка перемещения на точке-получателе. received: item → количество (в базовых единицах) */
export async function receiveTransfer(sql: Sql, ctx: Ctx, id: string, received: Array<{ item: string; qty: string | number }>) {
  requireRole(ctx, "cashier");
  return sql.begin(async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (d.type !== "transfer") throw new HttpError(409, "wrong_type", "Это не перемещение");
    if (d.status !== "posted") throw new HttpError(409, "bad_status", "Перемещение не проведено или отменено");
    const [prev] = await tx`select id from wh.docs where base_doc_id = ${id} and type = 'transfer_receive' and status = 'posted'`;
    if (prev) return { id: prev.id, already: true };
    const transit = await transitWarehouse(tx, ctx.tenantId, d.company_id);
    const got = new Map<string, Milli>();
    for (const r of received ?? []) {
      const item = await resolveItem(tx, ctx.tenantId, r.item);
      if (!item) throw new HttpError(400, "unknown_item", `Товар не найден: ${r.item}`);
      const q = toMilli(r.qty);
      if (q < 0) throw new HttpError(400, "bad_quantity", "Отрицательное количество");
      got.set(item.id, (got.get(item.id) ?? 0) + q);
    }
    // что лежит «в пути» по этому документу, по товарам
    const inTransit = await tx`select item_id, batch_id, qty, cost, line_id from wh.moves
                               where doc_id = ${id} and warehouse_id = ${transit} and qty > 0 and reverses is null order by id`;
    const sent = new Map<string, Milli>();
    for (const m of inTransit) sent.set(m.item_id, (sent.get(m.item_id) ?? 0) + toMilli(m.qty));
    for (const [item, q] of got) {
      if (!sent.has(item)) throw new HttpError(400, "not_in_transfer", "Этого товара нет в перемещении");
      if (q > sent.get(item)!) throw new HttpError(409, "received_more", "Принято больше, чем отправлено");
    }
    const [rd] = await tx`insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, warehouse_to,
                                                base_doc_id, created_by, posted_at)
                          values (${ctx.tenantId}, ${d.company_id}, 'transfer_receive', now(), 'posted', ${transit},
                                  ${d.warehouse_to}, ${id}, ${ctx.userId}, now()) returning id, doc_date`;
    const reqs: MoveReq[] = [];
    const left = new Map(got);
    let shortage = 0;
    for (const m of inTransit) {
      const q = toMilli(m.qty), c = Number(m.cost);
      const take = Math.min(q, left.get(m.item_id) ?? 0);
      left.set(m.item_id, (left.get(m.item_id) ?? 0) - take);
      const takeCost = mulDiv(c, take, q);
      if (take > 0) {
        reqs.push({ warehouseId: transit, itemId: m.item_id, qty: -take, cost: takeCost, batch: m.batch_id });
        reqs.push({ warehouseId: d.warehouse_to, itemId: m.item_id, qty: take, cost: takeCost, batch: m.batch_id });
      }
      if (q - take > 0) {
        // недостача: снимаем с «В пути», на точку не приходит
        reqs.push({ warehouseId: transit, itemId: m.item_id, qty: -(q - take), cost: c - takeCost, batch: m.batch_id });
        shortage += c - takeCost;
      }
    }
    await applyMoves(tx, ctx.tenantId, rd.id, rd.doc_date, reqs);
    await units.onTransferReceive(tx as unknown as Sql, ctx, d, rd.id, got, sent);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "receive", objectType: "doc",
                      objectId: rd.id, after: { transfer_id: id, shortage_cost: shortage } });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: rd.id, type: "transfer_receive", shortage_cost: shortage });
    return { id: rd.id, shortage_cost: shortage };
  });
}
