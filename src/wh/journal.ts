// Журнал движений (каждое изменение остатка) и журнал действий сотрудников.
import type { Sql } from "../db";
import { canSeeCost, requireRole, type Ctx } from "../core/auth";
import { HttpError } from "../qty";
import { getWarehouse, resolveItem } from "./docs";

const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const DOC_TYPES = ["receipt", "write_off", "transfer", "transfer_receive", "return_to_supplier", "surplus", "opening",
  "sale", "sale_return", "count_adjust"];
function when(q: URLSearchParams, k: string) {
  const v = q.get(k); if (!v) return null;
  const d = new Date(v); if (Number.isNaN(d.getTime())) throw new HttpError(400, "bad_date", `Неверная дата ${k}`);
  return d;
}
function cursor(q: URLSearchParams) {
  const v = q.get("before"); if (v == null) return null;
  if (!/^\d{1,18}$/.test(v)) throw new HttpError(400, "bad_cursor", "Неверный курсор");
  return v;
}
function limit(q: URLSearchParams, def: number, max: number) {
  const n = Number(q.get("limit") ?? def);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new HttpError(400, "bad_limit", `limit: от 1 до ${max}`);
  return n;
}

export async function moves(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id");
  if (wid && !(await getWarehouse(sql, ctx.tenantId, wid))) throw new HttpError(404, "not_found", "Склад не найден");
  let itemId: string | null = null;
  if (q.get("item")) { const it = await resolveItem(sql, ctx.tenantId, q.get("item")!); if (!it) throw new HttpError(404, "not_found", "Товар не найден"); itemId = it.id; }
  const type = q.get("type");
  if (type && !DOC_TYPES.includes(type)) throw new HttpError(400, "bad_type", "Неизвестный тип документа");
  const from = when(q, "from"), to = when(q, "to"), before = cursor(q), lim = limit(q, 100, 2000);
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select m.id, m.moved_at, m.qty, m.cost, m.reverses is not null as reversal, m.item_id, i.code, i.name, i.base_uom,
      w.name as warehouse, w.kind as warehouse_kind, d.id as doc_id, d.type, d.number, d.status, d.source, d.external_id,
      wf.name as wh_from, wt.name as wh_to, p.name as partner, r.name as reason, u.name as user_name, b.lot_no
    from wh.moves m join wh.docs d on d.id = m.doc_id join core.items i on i.id = m.item_id join wh.warehouses w on w.id = m.warehouse_id
      left join wh.warehouses wf on wf.id = d.warehouse_from left join wh.warehouses wt on wt.id = d.warehouse_to
      left join core.partners p on p.id = d.partner_id left join wh.reasons r on r.id = d.reason_id
      left join core.users u on u.id = d.created_by left join wh.batches b on b.id = m.batch_id
    where m.tenant_id = ${ctx.tenantId}
      and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)
      and (${itemId}::uuid is null or m.item_id = ${itemId}::uuid)
      and (${type}::text is null or d.type = ${type}::text)
      and (${from}::timestamptz is null or m.moved_at >= ${from}::timestamptz)
      and (${to}::timestamptz is null or m.moved_at <= ${to}::timestamptz)
      and (${before}::bigint is null or m.id < ${before}::bigint)
      and (${q.get("include_transit") === "1"} or w.kind <> 'transit')
    order by m.id desc limit ${lim}`;
  return rows.map((r: any) => ({
    move_id: String(r.id), moved_at: r.moved_at, doc_type: r.type, doc_number: Number(r.number), doc_id: r.doc_id, doc_status: r.status,
    reversal: r.reversal, warehouse: r.warehouse, item_id: r.item_id, code: r.code, name: r.name, unit: r.base_uom, qty: r.qty,
    ...(seeCost ? { cost: Number(r.cost) } : {}),
    route: r.type === "transfer" || r.type === "transfer_receive" ? [r.wh_from, r.wh_to].filter(Boolean).join(" → ").replace("В пути", "в пути") : null,
    partner: r.partner, reason: r.reason, user: r.user_name, source: r.source === "manual" ? null : r.source, external_id: r.external_id, lot_no: r.lot_no,
  }));
}

const OBJECTS = ["doc", "item", "count", "user", "company", "purchase_order", "payment", "file"];

export async function actions(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "manager");
  const uid = q.get("user_id"), ot = q.get("object_type");
  if (uid && !isUuid(uid)) throw new HttpError(400, "bad_ref", "Сотрудник не найден");
  if (ot && !OBJECTS.includes(ot)) throw new HttpError(400, "bad_type", "Неизвестный тип объекта");
  const from = when(q, "from"), to = when(q, "to"), before = cursor(q), lim = limit(q, 100, 1000);
  const rows = await sql`
    select a.id, a.at, a.action, a.object_type, a.object_id, u.name as user_name, u.role,
      d.type as doc_type, d.number as doc_number, i.name as item_name, po.number as order_number, pp.name as partner,
      ou.name as obj_user, a.after->>'type' as a_type, a.after->>'name' as a_name, a.after->>'role' as a_role, a.after->>'file_name' as a_file,
      a.after->>'amount' as a_amount, a.before->>'status' as b_status
    from core.audit_log a left join core.users u on u.id = a.user_id
      left join wh.docs d on a.object_type = 'doc' and d.id = a.object_id
      left join core.items i on a.object_type = 'item' and i.id = a.object_id
      left join wh.purchase_orders po on a.object_type = 'purchase_order' and po.id = a.object_id
      left join core.payments py on a.object_type = 'payment' and py.id = a.object_id
      left join core.partners pp on pp.id = coalesce(py.partner_id, po.partner_id, d.partner_id)
      left join core.users ou on a.object_type = 'user' and ou.id = a.object_id
    where a.tenant_id = ${ctx.tenantId}
      and (${uid}::uuid is null or a.user_id = ${uid}::uuid)
      and (${ot}::text is null or a.object_type = ${ot}::text)
      and (${from}::timestamptz is null or a.at >= ${from}::timestamptz)
      and (${to}::timestamptz is null or a.at <= ${to}::timestamptz)
      and (${before}::bigint is null or a.id < ${before}::bigint)
    order by a.id desc limit ${lim}`;
  return rows.map((r: any) => ({
    id: String(r.id), at: r.at, user: r.user_name, role: r.role, action: r.action, object_type: r.object_type, object_id: r.object_id,
    doc_type: r.doc_type ?? r.a_type, doc_number: r.doc_number == null ? null : Number(r.doc_number),
    order_number: r.order_number == null ? null : Number(r.order_number), item: r.item_name ?? (r.object_type === "item" ? r.a_name : null),
    partner: r.partner, name: r.object_type === "user" ? r.obj_user ?? r.a_name : null, new_role: r.a_role, file_name: r.a_file,
    amount: r.a_amount == null ? null : Number(r.a_amount), before_status: r.b_status,
  }));
}
