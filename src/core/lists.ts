// Списки для экранов: справочники, документы, инвентаризации. Только чтение.
import type { Sql } from "../db";
import { canSeeCost, requireRole, type Ctx } from "./auth";
import { HttpError, mulDiv, toMilli } from "../qty";

const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const limitOf = (q: URLSearchParams, def = 100, max = 500) => {
  const n = Number(q.get("limit") ?? def);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new HttpError(400, "bad_limit", `limit: от 1 до ${max}`);
  return n;
};

export async function me(sql: Sql, ctx: Ctx) {
  const [u] = await sql`select u.name, t.name as tenant from core.users u join core.tenants t on t.id = u.tenant_id
    where u.id = ${ctx.userId}`;
  return { user_id: ctx.userId, name: u.name, role: ctx.role, tenant: u.tenant, can_see_cost: canSeeCost(ctx) };
}

export async function companies(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "cashier");
  return sql`select id, name, voen, closed_until from core.companies where tenant_id = ${ctx.tenantId} order by name`;
}

export async function locations(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "cashier");
  return sql`select l.id, l.code, l.name, l.company_id, c.name as company from core.locations l
    join core.companies c on c.id = l.company_id where l.tenant_id = ${ctx.tenantId} order by l.name`;
}

export async function partners(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "storekeeper");
  return sql`select id, name, voen, kind from core.partners where tenant_id = ${ctx.tenantId} order by name`;
}

/** Сотрудники для выбора мастера в заявке на ремонт: только имя */
export async function staff(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "storekeeper");
  return sql`select id, name from core.users where tenant_id = ${ctx.tenantId} and role <> 'device' order by name`;
}

export async function users(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "owner");
  return sql`select id, name, role from core.users where tenant_id = ${ctx.tenantId} order by name`;
}

export async function warehouses(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "cashier");
  return sql`select w.id, w.name, w.kind, w.sales_default, w.company_id, c.name as company, w.location_id, l.name as location
    from wh.warehouses w join core.companies c on c.id = w.company_id left join core.locations l on l.id = w.location_id
    where w.tenant_id = ${ctx.tenantId} and w.kind <> 'transit' order by w.name`;
}

export async function reasons(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "cashier");
  return sql`select id, code, name from wh.reasons where tenant_id = ${ctx.tenantId} order by name`;
}

/** Товары с упаковками и штрихкодами; q ищет по коду, названию и штрихкоду */
export async function items(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const term = (q.get("q") ?? "").trim().slice(0, 100);
  const like = "%" + term.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const rows = await sql`
    select i.id, i.code, i.name, i.kind, i.base_uom, coalesce(s.is_alcohol, false) as is_alcohol,
      coalesce(s.track_expiry, false) as track_expiry,
      coalesce((select json_agg(json_build_object('id', p.id, 'name', p.name, 'factor', p.factor::text) order by p.name)
        from core.item_packs p where p.item_id = i.id), '[]') as packs,
      coalesce((select json_agg(b.code order by b.code) from core.barcodes b where b.item_id = i.id), '[]') as barcodes,
      exists (select 1 from wh.recipes r where r.item_id = i.id) as has_recipe, i.sale_price, i.photo is not null as has_photo, i.track_units
    from core.items i left join wh.item_settings s on s.item_id = i.id
    where i.tenant_id = ${ctx.tenantId}
      and (${term} = '' or i.code ilike ${like} or i.name ilike ${like}
        or exists (select 1 from core.barcodes b where b.item_id = i.id and b.code = ${term}))
      and (${q.get("kind")}::text is null or i.kind = ${q.get("kind")}::text)
    order by i.name limit ${limitOf(q, 200, 1000)}`;
  return rows.map((r: any) => ({ ...r, sale_price: r.sale_price === null ? null : Number(r.sale_price), packs: typeof r.packs === "string" ? JSON.parse(r.packs) : r.packs,
    barcodes: typeof r.barcodes === "string" ? JSON.parse(r.barcodes) : r.barcodes }));
}

export async function recipe(sql: Sql, ctx: Ctx, itemId: string) {
  requireRole(ctx, "cashier");
  if (!isUuid(itemId)) throw new HttpError(404, "not_found", "Товар не найден");
  const [r] = await sql`select r.id, r.valid_from, r.yield_qty from wh.recipes r
    where r.tenant_id = ${ctx.tenantId} and r.item_id = ${itemId} and r.valid_from <= now()
    order by r.valid_from desc limit 1`;
  if (!r) return null;
  const lines = await sql`select i.code, i.name, i.base_uom, l.qty_net, l.qty_gross from wh.recipe_lines l
    join core.items i on i.id = l.component_item_id where l.recipe_id = ${r.id} order by i.name`;
  return { valid_from: r.valid_from, yield_qty: r.yield_qty, lines };
}

const DOC_TYPES = ["receipt", "write_off", "transfer", "transfer_receive", "return_to_supplier", "surplus", "opening",
  "sale", "sale_return", "count_adjust"];

export async function docList(sql: Sql, ctx: Ctx, q: URLSearchParams, onlyId: string | null = null) {
  requireRole(ctx, "cashier");
  const type = q.get("type"), status = q.get("status"), wh = q.get("warehouse_id");
  if (type && !DOC_TYPES.includes(type)) throw new HttpError(400, "bad_type", "Неизвестный тип документа");
  if (status && !["draft", "posted", "cancelled", "held"].includes(status)) throw new HttpError(400, "bad_status", "Неизвестный статус");
  if (wh && !isUuid(wh)) throw new HttpError(400, "bad_warehouse", "Склад не найден");
  const before = q.get("before") ? Number(q.get("before")) : null;
  if (before !== null && !Number.isSafeInteger(before)) throw new HttpError(400, "bad_cursor", "Неверный курсор");
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select d.id, d.number, d.type, d.status, d.doc_date, d.source, d.external_id, d.order_ref,
      wf.name as warehouse_from, wt.name as warehouse_to, d.warehouse_from as warehouse_from_id, d.warehouse_to as warehouse_to_id,
      p.name as partner, r.name as reason, u.name as created_by,
      (select count(*) from wh.doc_lines l where l.doc_id = d.id) as lines,
      (select round(sum(l.price * l.qty))::bigint from wh.doc_lines l where l.doc_id = d.id) as total,
      (d.type = 'transfer' and exists (select 1 from wh.docs x where x.base_doc_id = d.id
        and x.type = 'transfer_receive' and x.status = 'posted')) as received
    from wh.docs d left join wh.warehouses wf on wf.id = d.warehouse_from left join wh.warehouses wt on wt.id = d.warehouse_to
    left join core.partners p on p.id = d.partner_id left join wh.reasons r on r.id = d.reason_id
    left join core.users u on u.id = d.created_by
    where d.tenant_id = ${ctx.tenantId}
      and (${type}::text is null or d.type = ${type}::text)
      and (${status}::text is null or d.status = ${status}::text)
      and (${wh}::uuid is null or d.warehouse_from = ${wh}::uuid or d.warehouse_to = ${wh}::uuid)
      and (${before}::bigint is null or d.number < ${before}::bigint)
      and (${onlyId}::uuid is null or d.id = ${onlyId}::uuid)
    order by d.number desc limit ${limitOf(q, 50, 200)}`;
  return rows.map((d: any) => {
    const { total, ...rest } = d;
    return { ...rest, number: Number(d.number), lines: Number(d.lines),
      ...(seeCost ? { total: total == null ? null : Number(total) } : {}) };
  });
}

export async function docGet(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "cashier");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Документ не найден");
  const [d] = await docList(sql, ctx, new URLSearchParams({ limit: "1" }), id);
  if (!d) throw new HttpError(404, "not_found", "Документ не найден");
  const seeCost = canSeeCost(ctx);
  const lines = await sql`
    select l.line_no, l.item_id, i.code, i.name, i.base_uom, l.qty, l.qty_base, p.name as pack, l.price, l.amount,
      l.lot_no, l.expires_at, l.return_to_stock,
      (select coalesce(sum(m.cost), 0) from wh.moves m where m.line_id = l.id and m.reverses is null) as cost
    from wh.doc_lines l join core.items i on i.id = l.item_id left join core.item_packs p on p.id = l.pack_id
    where l.doc_id = ${id} order by l.line_no`;
  const ev = await sql`select distinct u.item_id, u.inv_no from wh.unit_events e join wh.units u on u.id = e.unit_id
    where e.doc_id = ${id} and e.kind <> 'cancelled' order by u.inv_no`;
  const invs = new Map<string, string[]>();
  for (const e of ev) invs.set(e.item_id, [...(invs.get(e.item_id) ?? []), e.inv_no]);
  return { ...d, lines: lines.map((l: any) => {
    const { price, amount, cost, ...rest } = l;
    const expires_at = l.expires_at instanceof Date ? l.expires_at.toISOString().slice(0, 10) : l.expires_at;
    return { ...rest, expires_at, units: invs.get(l.item_id) ?? null, ...(seeCost ? { price: price == null ? null : Number(price),
      sum: price == null ? null : mulDiv(Number(price), toMilli(l.qty), 1000), amount: amount == null ? null : Number(amount),
      cost: Number(cost) } : {}) };
  }) };
}

export async function countList(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const status = q.get("status");
  if (status && !["open", "completed", "cancelled"].includes(status)) throw new HttpError(400, "bad_status", "Неизвестный статус");
  const rows = await sql`select c.id, c.status, c.blind, c.started_at, c.completed_at, c.warehouse_id, w.name as warehouse,
      (select count(*) from wh.count_lines l where l.count_id = c.id) as counted_items
    from wh.counts c join wh.warehouses w on w.id = c.warehouse_id
    where c.tenant_id = ${ctx.tenantId} and (${status}::text is null or c.status = ${status}::text)
    order by c.started_at desc limit ${limitOf(q, 50, 200)}`;
  return rows.map((r: any) => ({ ...r, counted_items: Number(r.counted_items) }));
}

export async function stockRules(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const wh = q.get("warehouse_id");
  if (wh && !isUuid(wh)) throw new HttpError(400, "bad_warehouse", "Склад не найден");
  return sql`select r.warehouse_id, w.name as warehouse, r.item_id, i.code, i.name, r.min_qty, r.max_qty
    from wh.stock_rules r join wh.warehouses w on w.id = r.warehouse_id join core.items i on i.id = r.item_id
    where r.tenant_id = ${ctx.tenantId} and (${wh}::uuid is null or r.warehouse_id = ${wh}::uuid) order by w.name, i.name`;
}

