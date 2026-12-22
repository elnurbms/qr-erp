// Карточка товара (фото, цена продажи), главная страница, заказы поставщикам, оплаты и долги контрагентам.
import { inTx, type Sql } from "../db";
import { audit, emit } from "../core/events";
import { canSeeCost, requireRole, type Ctx } from "../core/auth";
import { HttpError, fromMilli, mulDiv, toMilli } from "../qty";
import { createDraft, postDoc, resolveItem, getWarehouse } from "./docs";
import { unitSummary } from "./units";
import { dashboardCounts } from "./repairs";
import { dashboardCounts as issueCounts } from "./issues";

const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const TZ = process.env.ERP_TZ ?? "Asia/Baku";
const money = (v: unknown, what: string) => {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw new HttpError(400, "bad_price", `${what}: целое число гяпиков, не меньше нуля`);
  return v as number;
};
const dateOnly = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : String(v).slice(0, 10));

// ---------- товар ----------

export async function updateItem(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "manager");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Товар не найден");
  return inTx(sql, async (tx) => {
    const [before] = await tx`select id, name, sale_price, photo is not null as has_photo from core.items
      where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!before) throw new HttpError(404, "not_found", "Товар не найден");
    if (b?.name !== undefined) {
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 200) throw new HttpError(400, "bad_field", "Поле name обязательно");
      await tx`update core.items set name = ${b.name.trim()} where id = ${id}`;
    }
    if (b?.sale_price !== undefined) {
      const p = b.sale_price === null ? null : money(b.sale_price, "Цена продажи");
      await tx`update core.items set sale_price = ${p} where id = ${id}`;
    }
    if (b?.track_units !== undefined) {
      if (typeof b.track_units !== "boolean") throw new HttpError(400, "bad_field", "track_units: да или нет");
      const [st] = await tx`select coalesce(sum(abs(qty)), 0) as q from wh.balances where item_id = ${id}`;
      const [un] = await tx`select count(*)::int as n from wh.units where item_id = ${id} and condition <> 'voided'`;
      const [cur] = await tx`select track_units from core.items where id = ${id}`;
      if (cur.track_units !== b.track_units && (Number(st.q) !== 0 || un.n > 0))
        throw new HttpError(409, "has_stock", "Учёт по единицам включается и выключается только у товара без остатков");
      await tx`update core.items set track_units = ${b.track_units} where id = ${id}`;
    }
    if (b?.photo !== undefined) {
      if (b.photo !== null && (typeof b.photo !== "string" || b.photo.length > 400_000
          || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.photo)))
        throw new HttpError(400, "bad_photo", "Фото: JPEG, PNG или WebP до 300 КБ");
      await tx`update core.items set photo = ${b.photo} where id = ${id}`;
    }
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "update", objectType: "item", objectId: id,
      before: { name: before.name, sale_price: before.sale_price === null ? null : Number(before.sale_price), photo: before.has_photo },
      after: { name: b?.name, sale_price: b?.sale_price, photo: b?.photo === undefined ? undefined : b.photo !== null } });
    return { id };
  });
}

export async function itemDetail(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "cashier");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Товар не найден");
  const [it] = await sql`
    select i.id, i.code, i.name, i.kind, i.base_uom, i.sale_price, i.photo, i.track_units,
      coalesce(s.is_alcohol, false) as is_alcohol, coalesce(s.track_expiry, false) as track_expiry,
      coalesce((select json_agg(json_build_object('id', p.id, 'name', p.name, 'factor', p.factor::text) order by p.name)
        from core.item_packs p where p.item_id = i.id), '[]') as packs,
      coalesce((select json_agg(b.code order by b.code) from core.barcodes b where b.item_id = i.id), '[]') as barcodes
    from core.items i left join wh.item_settings s on s.item_id = i.id
    where i.tenant_id = ${ctx.tenantId} and i.id = ${id}`;
  if (!it) throw new HttpError(404, "not_found", "Товар не найден");
  const seeCost = canSeeCost(ctx);
  const stock = await sql`
    select w.id as warehouse_id, w.name as warehouse, b.qty, b.cost, r.min_qty, r.max_qty
    from wh.warehouses w left join wh.balances b on b.warehouse_id = w.id and b.item_id = ${id}
    left join wh.stock_rules r on r.warehouse_id = w.id and r.item_id = ${id}
    where w.tenant_id = ${ctx.tenantId} and w.kind <> 'transit' and (b.qty is not null and b.qty <> 0 or r.min_qty is not null)
    order by w.name`;
  const [last] = seeCost ? await sql`
    select l.price, l.qty, l.pack_id, l.qty_base, d.doc_date, p.name as partner
    from wh.doc_lines l join wh.docs d on d.id = l.doc_id left join core.partners p on p.id = d.partner_id
    where l.item_id = ${id} and d.type = 'receipt' and d.status = 'posted' and l.price is not null
    order by d.doc_date desc, d.number desc limit 1` : [];
  const [sold] = await sql`
    select coalesce(sum(case when d.type = 'sale' then l.qty else -l.qty end), 0) as qty
    from wh.doc_lines l join wh.docs d on d.id = l.doc_id
    where l.item_id = ${id} and d.status = 'posted' and d.type in ('sale','sale_return') and d.doc_date >= now() - interval '30 days'`;
  const parse = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
  const lastUnit = last ? mulDiv(Number(last.price), toMilli(last.qty), toMilli(last.qty_base)) : null;
  const avgCost = seeCost ? (() => {
    const q = stock.reduce((a: number, r: any) => a + (r.qty ? Math.max(0, toMilli(r.qty)) : 0), 0);
    const c = stock.reduce((a: number, r: any) => a + (r.qty && toMilli(r.qty) > 0 ? Number(r.cost) : 0), 0);
    return q > 0 ? mulDiv(c, 1000, q) : lastUnit;
  })() : undefined;
  return {
    id: it.id, code: it.code, name: it.name, kind: it.kind, base_uom: it.base_uom, is_alcohol: it.is_alcohol, track_expiry: it.track_expiry,
    track_units: it.track_units, units: it.track_units ? await unitSummary(sql, it.id) : undefined,
    sale_price: it.sale_price === null ? null : Number(it.sale_price), photo: it.photo, packs: parse(it.packs), barcodes: parse(it.barcodes),
    sold_30d: sold.qty,
    stock: stock.map((r: any) => ({ warehouse_id: r.warehouse_id, warehouse: r.warehouse, qty: r.qty ?? "0.000", min_qty: r.min_qty, max_qty: r.max_qty,
      ...(seeCost ? { cost: r.cost === null ? 0 : Number(r.cost) } : {}) })),
    ...(seeCost ? {
      avg_cost: avgCost,
      last_purchase: last ? { unit_price: lastUnit, date: last.doc_date, partner: last.partner } : null,
      markup_pct: it.sale_price !== null && avgCost ? Math.round((Number(it.sale_price) - avgCost) / avgCost * 1000) / 10 : null,
    } : {}),
  };
}

// ---------- главная ----------

export async function dashboard(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id");
  if (wid && !(await getWarehouse(sql, ctx.tenantId, wid))) throw new HttpError(404, "not_found", "Склад не найден");
  const seeCost = canSeeCost(ctx), seeMoney = ctx.role === "owner" || ctx.role === "manager";
  const [t] = await sql`
    select
      (select count(*) from wh.balances b where b.tenant_id = ${ctx.tenantId} and b.qty > 0 and (${wid}::uuid is null or b.warehouse_id = ${wid}::uuid)) as items_in_stock,
      (select coalesce(sum(b.cost), 0) from wh.balances b where b.tenant_id = ${ctx.tenantId} and (${wid}::uuid is null or b.warehouse_id = ${wid}::uuid)) as stock_cost,
      (select coalesce(sum(round(b.qty * i.sale_price)), 0) from wh.balances b join core.items i on i.id = b.item_id
         where b.tenant_id = ${ctx.tenantId} and b.qty > 0 and i.sale_price is not null and (${wid}::uuid is null or b.warehouse_id = ${wid}::uuid)) as stock_retail,
      (select count(*) from wh.balances b where b.tenant_id = ${ctx.tenantId} and b.qty < 0 and (${wid}::uuid is null or b.warehouse_id = ${wid}::uuid)) as negative,
      (select count(*) from wh.stock_rules r left join wh.balances b on b.warehouse_id = r.warehouse_id and b.item_id = r.item_id
         where r.tenant_id = ${ctx.tenantId} and r.min_qty is not null and coalesce(b.qty, 0) < r.min_qty and (${wid}::uuid is null or r.warehouse_id = ${wid}::uuid)) as below_min,
      (select count(*) from wh.batch_stock s join wh.batches bt on bt.id = s.batch_id
         where s.tenant_id = ${ctx.tenantId} and s.qty > 0 and bt.expires_at is not null
           and bt.expires_at <= (now() at time zone ${TZ})::date + 3 and (${wid}::uuid is null or s.warehouse_id = ${wid}::uuid)) as expiring,
      (select count(*) from wh.docs d where d.tenant_id = ${ctx.tenantId} and d.status = 'draft'
         and (${wid}::uuid is null or d.warehouse_from = ${wid}::uuid or d.warehouse_to = ${wid}::uuid)) as drafts,
      (select count(*) from wh.docs d where d.tenant_id = ${ctx.tenantId} and d.status = 'held') as held_sales,
      (select count(*) from wh.docs d where d.tenant_id = ${ctx.tenantId} and d.type = 'transfer' and d.status = 'posted'
         and (${wid}::uuid is null or d.warehouse_to = ${wid}::uuid)
         and not exists (select 1 from wh.docs x where x.base_doc_id = d.id and x.type = 'transfer_receive' and x.status = 'posted')) as in_transit,
      (select count(*) from wh.counts c where c.tenant_id = ${ctx.tenantId} and c.status = 'open') as open_counts,
      (select count(*) from wh.purchase_orders o where o.tenant_id = ${ctx.tenantId} and o.status = 'open'
         and (${wid}::uuid is null or o.warehouse_id = ${wid}::uuid)) as open_orders,
      (select count(*) from wh.unmatched_sale_lines u join wh.docs d on d.id = u.doc_id
         where u.tenant_id = ${ctx.tenantId} and d.status = 'posted' and u.created_at > now() - interval '7 days') as unmatched_7d`;
  // по дням за 14 дней, по местному времени
  const days = await sql`
    with d as (select generate_series((now() at time zone ${TZ})::date - 13, (now() at time zone ${TZ})::date, interval '1 day')::date as day)
    select d.day,
      coalesce((select sum(m.cost) from wh.moves m join wh.docs x on x.id = m.doc_id
        where m.tenant_id = ${ctx.tenantId} and x.type = 'receipt' and m.reverses is null and x.status = 'posted'
          and (m.moved_at at time zone ${TZ})::date = d.day and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)), 0) as received,
      coalesce((select -sum(m.cost) from wh.moves m join wh.docs x on x.id = m.doc_id
        where m.tenant_id = ${ctx.tenantId} and x.type in ('sale','sale_return') and x.status = 'posted'
          and (m.moved_at at time zone ${TZ})::date = d.day and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)), 0) as sold_cost,
      coalesce((select -sum(m.cost) from wh.moves m join wh.docs x on x.id = m.doc_id
        where m.tenant_id = ${ctx.tenantId} and x.type = 'write_off' and x.status = 'posted'
          and (m.moved_at at time zone ${TZ})::date = d.day and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)), 0) as written_off,
      coalesce((select sum(case when x.type = 'sale' then l.amount else -l.amount end) from wh.doc_lines l join wh.docs x on x.id = l.doc_id
        where x.tenant_id = ${ctx.tenantId} and x.type in ('sale','sale_return') and x.status = 'posted'
          and (x.doc_date at time zone ${TZ})::date = d.day
          and (${wid}::uuid is null or coalesce(x.warehouse_from, x.warehouse_to) = ${wid}::uuid)), 0) as revenue,
      (select count(*) from wh.docs x where x.tenant_id = ${ctx.tenantId} and x.type = 'sale' and x.status = 'posted'
          and (x.doc_date at time zone ${TZ})::date = d.day and (${wid}::uuid is null or x.warehouse_from = ${wid}::uuid)) as checks
    from d order by d.day`;
  const top = await sql`
    select i.id, i.code, i.name, i.base_uom, sum(case when x.type = 'sale' then l.qty else -l.qty end) as qty,
      sum(case when x.type = 'sale' then l.amount else -l.amount end) as revenue
    from wh.doc_lines l join wh.docs x on x.id = l.doc_id join core.items i on i.id = l.item_id
    where x.tenant_id = ${ctx.tenantId} and x.type in ('sale','sale_return') and x.status = 'posted' and x.doc_date >= now() - interval '7 days'
      and (${wid}::uuid is null or coalesce(x.warehouse_from, x.warehouse_to) = ${wid}::uuid)
    group by i.id, i.code, i.name, i.base_uom having sum(case when x.type = 'sale' then l.qty else -l.qty end) > 0
    order by 5 desc limit 5`;
  const [debt] = seeMoney ? await sql`select coalesce(sum(greatest(debt, 0)), 0) as d from (${partnerTotals(sql, ctx.tenantId)}) x` : [{ d: 0 }];
  const n = (v: any) => Number(v);
  return {
    tiles: {
      items_in_stock: n(t.items_in_stock), negative: n(t.negative), below_min: n(t.below_min), expiring: n(t.expiring),
      drafts: n(t.drafts), held_sales: n(t.held_sales), in_transit: n(t.in_transit), open_counts: n(t.open_counts),
      open_orders: n(t.open_orders), unmatched_7d: n(t.unmatched_7d), stock_retail: n(t.stock_retail),
      ...(seeCost ? { stock_cost: n(t.stock_cost) } : {}), ...(seeMoney ? { supplier_debt: n(debt.d) } : {}),
      ...(await dashboardCounts(sql, ctx, wid)), ...(await issueCounts(sql, ctx)),
    },
    days: days.map((d: any) => ({ day: dateOnly(d.day), checks: n(d.checks),
      ...(seeCost ? { received: n(d.received), sold_cost: n(d.sold_cost), written_off: n(d.written_off) } : {}),
      ...(seeMoney ? { revenue: n(d.revenue) } : {}) })),
    top: top.map((r: any) => ({ id: r.id, code: r.code, name: r.name, unit: r.base_uom, qty: r.qty, ...(seeMoney ? { revenue: n(r.revenue ?? 0) } : {}) })),
  };
}

// ---------- заказы поставщикам ----------

export async function createOrder(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "storekeeper");
  if (!Array.isArray(b?.lines) || !b.lines.length) throw new HttpError(400, "no_lines", "В заказе нет строк");
  if (b.lines.length > 500) throw new HttpError(400, "too_many_lines", "Больше 500 строк в заказе");
  if (b.expected_at != null && !/^\d{4}-\d{2}-\d{2}$/.test(b.expected_at)) throw new HttpError(400, "bad_date", "Дата поставки: ГГГГ-ММ-ДД");
  return inTx(sql, async (tx) => {
    const w = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
    if (!w || w.kind === "transit") throw new HttpError(400, "bad_warehouse", "Не указан склад");
    if (!isUuid(b.partner_id)) throw new HttpError(400, "no_partner", "Не указан поставщик");
    const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
    if (!p) throw new HttpError(400, "no_partner", "Поставщик не найден");
    const [o] = await tx`insert into wh.purchase_orders (tenant_id, company_id, partner_id, warehouse_id, expected_at, note, created_by)
      values (${ctx.tenantId}, ${w.company_id}, ${p.id}, ${w.id}, ${b.expected_at ?? null}, ${typeof b.note === "string" ? b.note.slice(0, 500) : null}, ${ctx.userId})
      returning id, number`;
    const seen = new Set<string>();
    let n = 0;
    for (const l of b.lines) {
      const it = await resolveItem(tx, ctx.tenantId, l?.item);
      if (!it) throw new HttpError(400, "unknown_item", `Товар не найден: ${l?.item}`);
      if (seen.has(it.id)) throw new HttpError(400, "duplicate_item", `Товар дважды в заказе: ${it.code}`);
      seen.add(it.id);
      const qty = toMilli(l.qty);
      if (qty <= 0) throw new HttpError(400, "bad_quantity", "Количество должно быть больше нуля");
      await tx`insert into wh.purchase_order_lines (order_id, line_no, item_id, qty, price)
        values (${o.id}, ${++n}, ${it.id}, ${fromMilli(qty)}, ${money(l.price, "Цена")})`;
    }
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "purchase_order", objectId: o.id, after: b });
    await emit(tx, ctx.tenantId, "wh.order.created", { order_id: o.id, number: Number(o.number) });
    return { id: o.id, number: Number(o.number), status: "open" };
  });
}

async function orderLines(tx: Sql, orderId: string) {
  return tx`
    select l.line_no, l.item_id, i.code, i.name, i.base_uom, l.qty, l.price,
      coalesce((select sum(dl.qty_base) from wh.doc_lines dl join wh.docs d on d.id = dl.doc_id
        where d.purchase_order_id = ${orderId} and d.status = 'posted' and dl.item_id = l.item_id), 0) as received
    from wh.purchase_order_lines l join core.items i on i.id = l.item_id
    where l.order_id = ${orderId} order by l.line_no`;
}

function orderState(status: string, lines: any[]) {
  if (status !== "open") return status;
  const got = lines.reduce((a, l) => a + Math.min(toMilli(l.received), toMilli(l.qty)), 0);
  const need = lines.reduce((a, l) => a + toMilli(l.qty), 0);
  return got === 0 ? "ordered" : got >= need ? "received" : "partial";
}

export async function listOrders(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "storekeeper");
  const status = q.get("status");
  if (status && !["open", "closed", "cancelled"].includes(status)) throw new HttpError(400, "bad_status", "Неизвестный статус");
  const pid = q.get("partner_id");
  if (pid && !isUuid(pid)) throw new HttpError(400, "bad_ref", "Поставщик не найден");
  const rows = await sql`
    select o.id, o.number, o.status, o.expected_at, o.created_at, o.note, p.name as partner, o.partner_id, w.name as warehouse, o.warehouse_id,
      (select sum(round(l.price * l.qty)) from wh.purchase_order_lines l where l.order_id = o.id) as total,
      (select count(*) from wh.purchase_order_lines l where l.order_id = o.id) as lines
    from wh.purchase_orders o join core.partners p on p.id = o.partner_id join wh.warehouses w on w.id = o.warehouse_id
    where o.tenant_id = ${ctx.tenantId} and (${status}::text is null or o.status = ${status}::text)
      and (${pid}::uuid is null or o.partner_id = ${pid}::uuid)
    order by o.number desc limit 200`;
  const out = [];
  for (const r of rows) {
    const lines = await orderLines(sql, r.id);
    out.push({ ...r, number: Number(r.number), expected_at: dateOnly(r.expected_at), total: Number(r.total ?? 0), lines: Number(r.lines),
      state: orderState(r.status, lines) });
  }
  return out;
}

export async function getOrder(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "storekeeper");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Заказ не найден");
  const [o] = await sql`select o.*, p.name as partner, w.name as warehouse, u.name as created_by_name
    from wh.purchase_orders o join core.partners p on p.id = o.partner_id join wh.warehouses w on w.id = o.warehouse_id
    left join core.users u on u.id = o.created_by where o.tenant_id = ${ctx.tenantId} and o.id = ${id}`;
  if (!o) throw new HttpError(404, "not_found", "Заказ не найден");
  const lines = await orderLines(sql, id);
  const receipts = await sql`select id, number, doc_date, status from wh.docs where purchase_order_id = ${id} order by number`;
  return {
    id: o.id, number: Number(o.number), status: o.status, state: orderState(o.status, lines), partner: o.partner, partner_id: o.partner_id,
    warehouse: o.warehouse, warehouse_id: o.warehouse_id, expected_at: dateOnly(o.expected_at), note: o.note, created_at: o.created_at,
    created_by: o.created_by_name,
    total: lines.reduce((a: number, l: any) => a + mulDiv(Number(l.price), toMilli(l.qty), 1000), 0),
    lines: lines.map((l: any) => ({ item_id: l.item_id, code: l.code, name: l.name, unit: l.base_uom, qty: l.qty, price: Number(l.price),
      sum: mulDiv(Number(l.price), toMilli(l.qty), 1000), received: fromMilli(toMilli(l.received)),
      remaining: fromMilli(Math.max(0, toMilli(l.qty) - toMilli(l.received))) })),
    receipts: receipts.map((r: any) => ({ id: r.id, number: Number(r.number), doc_date: r.doc_date, status: r.status })),
  };
}

/** Приёмка по заказу: по умолчанию весь остаток, можно меньше, больше или по другой цене */
export async function receiveOrder(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Заказ не найден");
  return inTx(sql, async (tx) => {
    const [o] = await tx`select * from wh.purchase_orders where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!o) throw new HttpError(404, "not_found", "Заказ не найден");
    if (o.status !== "open") throw new HttpError(409, "bad_status", "Заказ закрыт или отменён");
    const lines = await orderLines(tx, id);
    let take: Array<{ item: string; qty: string; price: number; lot_no?: string; expires_at?: string }>;
    if (Array.isArray(b?.lines) && b.lines.length) {
      take = [];
      for (const l of b.lines) {
        const it = await resolveItem(tx, ctx.tenantId, l?.item);
        const ol = it && lines.find((x: any) => x.item_id === it.id);
        if (!ol) throw new HttpError(400, "not_in_order", `Этого товара нет в заказе: ${l?.item}`);
        const qty = toMilli(l.qty);
        if (qty < 0) throw new HttpError(400, "bad_quantity", "Отрицательное количество");
        if (qty === 0) continue;
        take.push({ item: ol.item_id, qty: fromMilli(qty), price: l.price === undefined ? Number(ol.price) : money(l.price, "Цена"),
                    lot_no: l.lot_no || undefined, expires_at: l.expires_at || undefined });
      }
    } else {
      take = lines.map((l: any) => ({ item: l.item_id, qty: fromMilli(toMilli(l.qty) - toMilli(l.received)), price: Number(l.price) }))
        .filter((l: any) => toMilli(l.qty) > 0);
    }
    if (!take.length) throw new HttpError(400, "nothing_to_receive", "Нечего принимать: всё уже пришло");
    const d = await createDraft(tx, ctx, { type: "receipt", warehouse_to: o.warehouse_id, partner_id: o.partner_id,
      order_ref: typeof b?.order_ref === "string" ? b.order_ref.slice(0, 100) : undefined, doc_date: b?.doc_date, lines: take });
    await tx`update wh.docs set purchase_order_id = ${id} where id = ${d.id}`;
    await postDoc(tx, ctx, d.id);
    const after = await orderLines(tx, id);
    return { doc_id: d.id, doc_number: d.number, state: orderState("open", after) };
  });
}

export async function setOrderStatus(sql: Sql, ctx: Ctx, id: string, to: "closed" | "cancelled") {
  requireRole(ctx, "manager");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Заказ не найден");
  return inTx(sql, async (tx) => {
    const [o] = await tx`select status from wh.purchase_orders where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!o) throw new HttpError(404, "not_found", "Заказ не найден");
    if (o.status === to) return { id, status: to, already: true };
    if (o.status !== "open") throw new HttpError(409, "bad_status", "Заказ уже закрыт или отменён");
    if (to === "cancelled") {
      const [r] = await tx`select 1 from wh.docs where purchase_order_id = ${id} and status = 'posted'`;
      if (r) throw new HttpError(409, "has_receipts", "По заказу уже есть приёмка; его можно только закрыть");
    }
    await tx`update wh.purchase_orders set status = ${to} where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: to, objectType: "purchase_order", objectId: id });
    return { id, status: to };
  });
}

// ---------- оплаты и долги ----------

/** Подзапрос: по каждому контрагенту приход, возвраты, оплаты и долг (сколько мы должны) */
function partnerTotals(sql: Sql, tenantId: string) {
  return sql`
    select p.id, p.name, p.voen, p.kind,
      coalesce((select sum(round(l.price * l.qty)) from wh.doc_lines l join wh.docs d on d.id = l.doc_id
        where d.tenant_id = ${tenantId} and d.partner_id = p.id and d.type = 'receipt' and d.status = 'posted'), 0) as purchased,
      coalesce((select -sum(m.cost) from wh.moves m join wh.docs d on d.id = m.doc_id
        where d.tenant_id = ${tenantId} and d.partner_id = p.id and d.type = 'return_to_supplier' and d.status = 'posted'
          and m.reverses is null and m.warehouse_id = d.warehouse_from), 0) as returned,
      coalesce((select sum(case when y.direction = 'out' then y.amount else -y.amount end) from core.payments y
        where y.tenant_id = ${tenantId} and y.partner_id = p.id and y.cancelled_at is null), 0) as paid,
      coalesce((select sum(r.labor_cost) from wh.repairs r where r.tenant_id = ${tenantId} and r.partner_id = p.id and r.status = 'done'), 0) as services,
      coalesce((select sum(round(l.price * l.qty)) from wh.doc_lines l join wh.docs d on d.id = l.doc_id
        where d.tenant_id = ${tenantId} and d.partner_id = p.id and d.type = 'receipt' and d.status = 'posted'), 0)
      - coalesce((select -sum(m.cost) from wh.moves m join wh.docs d on d.id = m.doc_id
        where d.tenant_id = ${tenantId} and d.partner_id = p.id and d.type = 'return_to_supplier' and d.status = 'posted'
          and m.reverses is null and m.warehouse_id = d.warehouse_from), 0)
      - coalesce((select sum(case when y.direction = 'out' then y.amount else -y.amount end) from core.payments y
        where y.tenant_id = ${tenantId} and y.partner_id = p.id and y.cancelled_at is null), 0)
      + coalesce((select sum(r.labor_cost) from wh.repairs r where r.tenant_id = ${tenantId} and r.partner_id = p.id and r.status = 'done'), 0) as debt
    from core.partners p where p.tenant_id = ${tenantId}`;
}

export async function partnerBalances(sql: Sql, ctx: Ctx) {
  requireRole(ctx, "manager");
  const rows = await sql`select x.*,
      (select max(d.doc_date) from wh.docs d where d.partner_id = x.id and d.status = 'posted') as last_doc,
      (select count(*) from wh.purchase_orders o where o.partner_id = x.id and o.status = 'open') as open_orders
    from (${partnerTotals(sql, ctx.tenantId)}) x order by x.debt desc, x.name`;
  return rows.map((r: any) => ({ id: r.id, name: r.name, voen: r.voen, kind: r.kind, purchased: Number(r.purchased), returned: Number(r.returned),
    services: Number(r.services), paid: Number(r.paid), debt: Number(r.debt), last_doc: r.last_doc, open_orders: Number(r.open_orders) }));
}

export async function partnerLedger(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "manager");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Контрагент не найден");
  const [p] = await sql`select x.* from (${partnerTotals(sql, ctx.tenantId)}) x where x.id = ${id}`;
  if (!p) throw new HttpError(404, "not_found", "Контрагент не найден");
  const rows = await sql`
    select * from (
      select 'receipt' as kind, d.id, d.number, d.doc_date as at, d.order_ref as note,
        (select sum(round(l.price * l.qty)) from wh.doc_lines l where l.doc_id = d.id) as amount
      from wh.docs d where d.tenant_id = ${ctx.tenantId} and d.partner_id = ${id} and d.type = 'receipt' and d.status = 'posted'
      union all
      select 'return', d.id, d.number, d.doc_date, d.order_ref,
        -(select -sum(m.cost) from wh.moves m where m.doc_id = d.id and m.reverses is null and m.warehouse_id = d.warehouse_from)
      from wh.docs d where d.tenant_id = ${ctx.tenantId} and d.partner_id = ${id} and d.type = 'return_to_supplier' and d.status = 'posted'
      union all
      select 'repair', r.id, r.number, r.finished_at, (select u.inv_no from wh.units u where u.id = r.unit_id) || ': ' || coalesce(r.result, r.problem), r.labor_cost
      from wh.repairs r where r.tenant_id = ${ctx.tenantId} and r.partner_id = ${id} and r.status = 'done' and r.labor_cost > 0      union all
      select 'payment', y.id, null, y.paid_at, coalesce(y.note, y.method),
        -(case when y.direction = 'out' then y.amount else -y.amount end)
      from core.payments y where y.tenant_id = ${ctx.tenantId} and y.partner_id = ${id} and y.cancelled_at is null
    ) e order by e.at, e.number nulls last limit 1000`;
  let bal = 0;
  return {
    partner: { id: p.id, name: p.name, voen: p.voen, purchased: Number(p.purchased), returned: Number(p.returned), services: Number(p.services), paid: Number(p.paid), debt: Number(p.debt) },
    entries: rows.map((r: any) => { bal += Number(r.amount ?? 0);
      return { kind: r.kind, id: r.id, number: r.number == null ? null : Number(r.number), at: r.at, note: r.note, amount: Number(r.amount ?? 0), balance: bal }; }),
  };
}

export async function createPayment(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  if (!Number.isSafeInteger(b?.amount) || b.amount <= 0) throw new HttpError(400, "bad_amount", "Сумма — целое число гяпиков больше нуля");
  const direction = b.direction ?? "out", method = b.method ?? "bank";
  if (!["out", "in"].includes(direction)) throw new HttpError(400, "bad_field", "direction: out или in");
  if (!["bank", "cash", "card"].includes(method)) throw new HttpError(400, "bad_field", "method: bank, cash или card");
  const paidAt = b.paid_at ? new Date(b.paid_at) : new Date();
  if (Number.isNaN(paidAt.getTime())) throw new HttpError(400, "bad_date", "Неверная дата оплаты");
  return inTx(sql, async (tx) => {
    if (!isUuid(b.partner_id)) throw new HttpError(400, "no_partner", "Не указан контрагент");
    const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
    if (!p) throw new HttpError(400, "no_partner", "Контрагент не найден");
    let companyId = b.company_id;
    if (!companyId) {
      const cs = await tx`select id from core.companies where tenant_id = ${ctx.tenantId}`;
      if (cs.length !== 1) throw new HttpError(400, "no_company", "Укажите юрлицо, с которого платите");
      companyId = cs[0].id;
    } else if (!isUuid(companyId) || !(await tx`select 1 from core.companies where tenant_id = ${ctx.tenantId} and id = ${companyId}`).length)
      throw new HttpError(400, "no_company", "Юрлицо не найдено");
    const [y] = await tx`insert into core.payments (tenant_id, company_id, partner_id, direction, amount, paid_at, method, note, created_by)
      values (${ctx.tenantId}, ${companyId}, ${p.id}, ${direction}, ${b.amount}, ${paidAt}, ${method},
              ${typeof b.note === "string" ? b.note.slice(0, 300) : null}, ${ctx.userId}) returning id`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "payment", objectId: y.id, after: b });
    await emit(tx, ctx.tenantId, "core.payment.created", { payment_id: y.id, partner_id: p.id, amount: b.amount, direction });
    return { id: y.id };
  });
}

export async function cancelPayment(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "manager");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Оплата не найдена");
  return inTx(sql, async (tx) => {
    const [y] = await tx`update core.payments set cancelled_at = now() where tenant_id = ${ctx.tenantId} and id = ${id} and cancelled_at is null returning id`;
    if (!y) {
      const [e] = await tx`select 1 from core.payments where tenant_id = ${ctx.tenantId} and id = ${id}`;
      if (!e) throw new HttpError(404, "not_found", "Оплата не найдена");
      return { id, already: true };
    }
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "cancel", objectType: "payment", objectId: id });
    return { id, cancelled: true };
  });
}
