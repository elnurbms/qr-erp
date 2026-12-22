// Отчёты склада из раздела «Отчёты» спецификации (этап MVP).
// Суммы в JSON — целые гяпики; при выгрузке в Excel и CSV они переводятся в манаты.
import type { Sql } from "../db";
import { canSeeCost, requireRole, type Ctx } from "../core/auth";
import { HttpError, fromMilli, toMilli } from "../qty";
import { getWarehouse, resolveItem } from "./docs";

const TZ = process.env.ERP_TZ ?? "Asia/Baku";
type Row = Record<string, unknown>;

function date(q: URLSearchParams, key: string, required: boolean): Date | null {
  const v = q.get(key);
  if (!v) { if (required) throw new HttpError(400, "bad_date", `Нужна дата ${key}`); return null; }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, "bad_date", `Неверная дата ${key}`);
  return d;
}
function period(q: URLSearchParams) {
  const from = date(q, "from", true)!, to = date(q, "to", true)!;
  if (from > to) throw new HttpError(400, "bad_date", "Начало периода позже конца");
  return { from, to };
}
async function optWarehouse(sql: Sql, ctx: Ctx, q: URLSearchParams, required = false) {
  const id = q.get("warehouse_id");
  if (!id) { if (required) throw new HttpError(400, "bad_warehouse", "Нужен склад"); return null; }
  const w = await getWarehouse(sql, ctx.tenantId, id);
  if (!w) throw new HttpError(404, "not_found", "Склад не найден");
  return w.id as string;
}
const pct = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 1000) / 10);

/** Карточка товара: все движения по порядку с остатком после каждого */
export async function itemCard(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "storekeeper");
  const item = q.get("item") ? await resolveItem(sql, ctx.tenantId, q.get("item")!) : null;
  if (!item) throw new HttpError(404, "not_found", "Товар не найден");
  const wh = await optWarehouse(sql, ctx, q);
  const from = date(q, "from", false), to = date(q, "to", false);
  const rows = await sql`
    select * from (
      select m.id, m.moved_at, d.type, d.number, d.source, d.external_id, w.name as warehouse, m.qty, m.cost,
             sum(m.qty) over (partition by m.warehouse_id order by m.moved_at, m.id) as balance
      from wh.moves m join wh.docs d on d.id = m.doc_id join wh.warehouses w on w.id = m.warehouse_id
      where m.tenant_id = ${ctx.tenantId} and m.item_id = ${item.id}
        and (${wh}::uuid is null or m.warehouse_id = ${wh}::uuid)) x
    where (${from}::timestamptz is null or x.moved_at >= ${from}::timestamptz)
      and (${to}::timestamptz is null or x.moved_at <= ${to}::timestamptz)
    order by x.moved_at, x.id limit 5000`;
  return rows.map((r: any) => ({ moved_at: r.moved_at, doc_type: r.type, doc_number: Number(r.number),
    external_id: r.external_id, warehouse: r.warehouse, qty: r.qty, cost: Number(r.cost), balance: r.balance }));
}

/** План-факт расхода: сколько ушло по тех. картам и сколько показала инвентаризация */
export async function planFact(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "storekeeper");
  const wh = await optWarehouse(sql, ctx, q, true);
  const { from, to } = period(q);
  const rows = await sql`
    select i.code, i.name, i.base_uom,
      coalesce(-sum(m.qty) filter (where d.type in ('sale','sale_return')), 0) as plan_qty,
      coalesce(-sum(m.qty) filter (where d.type = 'write_off'), 0) as write_off_qty,
      coalesce(sum(m.qty) filter (where d.type = 'count_adjust'), 0) as count_diff_qty,
      coalesce(sum(m.cost) filter (where d.type = 'count_adjust'), 0) as count_diff_cost
    from wh.moves m join wh.docs d on d.id = m.doc_id join core.items i on i.id = m.item_id
    where m.warehouse_id = ${wh} and m.moved_at >= ${from} and m.moved_at <= ${to}
      and d.type in ('sale','sale_return','write_off','count_adjust')
    group by i.code, i.name, i.base_uom order by i.code`;
  return rows
    .map((r: any) => {
      const plan = toMilli(r.plan_qty), wo = toMilli(r.write_off_qty), diff = toMilli(r.count_diff_qty);
      // факт = по тех. картам + списано − расхождение инвентаризации (недостача со знаком минус увеличивает факт)
      return { code: r.code, name: r.name, unit: r.base_uom, plan_qty: fromMilli(plan), write_off_qty: fromMilli(wo),
        count_diff_qty: fromMilli(diff), actual_qty: fromMilli(plan + wo - diff), diff_pct: pct(diff, plan),
        count_diff_cost: Number(r.count_diff_cost) };
    })
    .filter((r: any) => r.plan_qty !== "0.000" || r.count_diff_qty !== "0.000" || r.write_off_qty !== "0.000");
}

/** Маржа: выручка, себестоимость и наценка по товару, точке или каналу */
export async function margin(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "manager");
  const { from, to } = period(q);
  const group = q.get("group") ?? "item";
  if (!["item", "location", "channel"].includes(group)) throw new HttpError(400, "bad_group", "group: item, location или channel");
  const rows = await sql`
    with lines as (
      select case ${group}::text when 'item' then i.code when 'location' then coalesce(loc.code, w.name) else d.source end as key,
             case ${group}::text when 'item' then i.name when 'location' then coalesce(loc.name, w.name) else d.source end as title,
             case when d.type = 'sale' then 1 else -1 end as sign, l.qty, l.amount,
             (select coalesce(sum(m.cost), 0) from wh.moves m where m.line_id = l.id) as mcost
      from wh.doc_lines l join wh.docs d on d.id = l.doc_id join core.items i on i.id = l.item_id
      join wh.warehouses w on w.id = coalesce(d.warehouse_from, d.warehouse_to)
      left join core.locations loc on loc.id = w.location_id
      where d.tenant_id = ${ctx.tenantId} and d.type in ('sale','sale_return') and d.status = 'posted'
        and d.doc_date >= ${from} and d.doc_date <= ${to})
    select key, title, sum(sign * qty) as qty, sum(sign * amount) as revenue, -sum(mcost) as cost,
           count(*) filter (where amount is null) as no_price
    from lines group by key, title order by key`;
  return rows.map((r: any) => {
    const revenue = Number(r.revenue ?? 0), cost = Number(r.cost);
    return { key: r.key, name: r.title, qty: r.qty, revenue, cost, margin: revenue - cost,
      margin_pct: pct(revenue - cost, revenue), markup_pct: pct(revenue - cost, cost), lines_without_price: Number(r.no_price) };
  });
}

/** Списания по причинам, складам и сотрудникам */
export async function writeOffs(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "storekeeper");
  const { from, to } = period(q);
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select coalesce(r.name, '—') as reason, w.name as warehouse, coalesce(u.name, '—') as user_name,
           count(distinct d.id) as docs, -sum(m.cost) as cost
    from wh.docs d join wh.moves m on m.doc_id = d.id join wh.warehouses w on w.id = d.warehouse_from
    left join wh.reasons r on r.id = d.reason_id left join core.users u on u.id = d.created_by
    where d.tenant_id = ${ctx.tenantId} and d.type = 'write_off' and d.status = 'posted'
      and d.doc_date >= ${from} and d.doc_date <= ${to} and (${wh}::uuid is null or d.warehouse_from = ${wh}::uuid)
    group by 1, 2, 3 order by 5 desc`;
  return rows.map((r: any) => ({ reason: r.reason, warehouse: r.warehouse, user: r.user_name, docs: Number(r.docs), cost: Number(r.cost) }));
}

/** Итоги инвентаризаций: недостачи и излишки по каждой проверке */
export async function countResults(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "storekeeper");
  const { from, to } = period(q);
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select c.id, w.name as warehouse, c.blind, c.started_at, c.completed_at,
      (select count(*) from wh.count_lines l where l.count_id = c.id) as counted_items,
      coalesce((select sum(m.cost) from wh.moves m where m.doc_id = c.result_doc_id and m.cost > 0), 0) as surplus_cost,
      coalesce((select -sum(m.cost) from wh.moves m where m.doc_id = c.result_doc_id and m.cost < 0), 0) as shortage_cost,
      (select count(distinct m.item_id) from wh.moves m where m.doc_id = c.result_doc_id and m.qty < 0) as shortage_items,
      (select count(distinct m.item_id) from wh.moves m where m.doc_id = c.result_doc_id and m.qty > 0) as surplus_items
    from wh.counts c join wh.warehouses w on w.id = c.warehouse_id
    where c.tenant_id = ${ctx.tenantId} and c.status = 'completed'
      and c.completed_at >= ${from} and c.completed_at <= ${to} and (${wh}::uuid is null or c.warehouse_id = ${wh}::uuid)
    order by c.completed_at`;
  return rows.map((r: any) => ({ count_id: r.id, warehouse: r.warehouse, blind: r.blind, started_at: r.started_at,
    completed_at: r.completed_at, counted_items: Number(r.counted_items), shortage_items: Number(r.shortage_items),
    shortage_cost: Number(r.shortage_cost), surplus_items: Number(r.surplus_items), surplus_cost: Number(r.surplus_cost),
    net_cost: Number(r.surplus_cost) - Number(r.shortage_cost) }));
}

/** Ниже минимума: что пора заказать на каждом складе */
export async function belowMin(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "cashier");
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select w.name as warehouse, i.code, i.name, i.base_uom, coalesce(b.qty, 0) as qty, sr.min_qty, sr.max_qty
    from wh.stock_rules sr join wh.warehouses w on w.id = sr.warehouse_id join core.items i on i.id = sr.item_id
    left join wh.balances b on b.warehouse_id = sr.warehouse_id and b.item_id = sr.item_id
    where sr.tenant_id = ${ctx.tenantId} and sr.min_qty is not null and coalesce(b.qty, 0) < sr.min_qty
      and (${wh}::uuid is null or sr.warehouse_id = ${wh}::uuid)
    order by w.name, i.code`;
  return rows.map((r: any) => {
    const qty = toMilli(r.qty), target = toMilli(r.max_qty ?? r.min_qty);
    return { warehouse: r.warehouse, code: r.code, name: r.name, unit: r.base_uom, qty: r.qty, min_qty: r.min_qty,
      max_qty: r.max_qty, to_order: fromMilli(Math.max(0, target - qty)) };
  });
}

/** Истекающие сроки: партии, у которых срок кончается в ближайшие N дней (и уже истёкшие) */
export async function expiring(sql: Sql, ctx: Ctx, q: URLSearchParams): Promise<Row[]> {
  requireRole(ctx, "cashier");
  const days = Number(q.get("days") ?? 3);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw new HttpError(400, "bad_days", "days: от 0 до 365");
  const wh = await optWarehouse(sql, ctx, q);
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select w.name as warehouse, i.code, i.name, b.lot_no, b.expires_at, s.qty, b.unit_cost,
           (b.expires_at - (now() at time zone ${TZ})::date) as days_left
    from wh.batch_stock s join wh.batches b on b.id = s.batch_id join core.items i on i.id = s.item_id
    join wh.warehouses w on w.id = s.warehouse_id
    where s.tenant_id = ${ctx.tenantId} and s.qty > 0 and b.expires_at is not null
      and b.expires_at <= (now() at time zone ${TZ})::date + ${days}::int
      and (${wh}::uuid is null or s.warehouse_id = ${wh}::uuid)
    order by b.expires_at, w.name, i.code`;
  return rows.map((r: any) => ({ warehouse: r.warehouse, code: r.code, name: r.name, lot_no: r.lot_no,
    expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString().slice(0, 10) : String(r.expires_at).slice(0, 10),
    days_left: Number(r.days_left), qty: r.qty,
    ...(seeCost ? { cost: r.unit_cost == null ? null : Math.round((Number(r.unit_cost) * toMilli(r.qty)) / 1000) } : {}) }));
}

export const REPORTS: Record<string, (sql: Sql, ctx: Ctx, q: URLSearchParams) => Promise<Row[]>> = {
  "item-card": itemCard, "plan-fact": planFact, margin, "write-offs": writeOffs,
  "count-results": countResults, "below-min": belowMin, expiring,
};

/** Заголовки колонок для выгрузки; суммы (гяпики) переводятся в манаты */
export const TITLES: Record<string, string> = {
  moved_at: "Дата", doc_type: "Документ", doc_number: "Номер", external_id: "Чек", warehouse: "Склад", qty: "Количество",
  cost: "Себестоимость, ₼", balance: "Остаток", code: "Код", name: "Название", unit: "Ед.", plan_qty: "По тех. картам",
  write_off_qty: "Списано", count_diff_qty: "Расхождение инвентаризации", actual_qty: "Факт", diff_pct: "Расхождение, %",
  count_diff_cost: "Расхождение, ₼", key: "Код", revenue: "Выручка, ₼", margin: "Маржа, ₼", margin_pct: "Маржа, %",
  markup_pct: "Наценка, %", lines_without_price: "Строк без цены", reason: "Причина", user: "Сотрудник", docs: "Документов",
  count_id: "Инвентаризация", blind: "Слепая", started_at: "Начало", completed_at: "Конец", counted_items: "Позиций",
  shortage_items: "Позиций с недостачей", shortage_cost: "Недостача, ₼", surplus_items: "Позиций с излишком",
  surplus_cost: "Излишек, ₼", net_cost: "Итог, ₼", min_qty: "Минимум", max_qty: "Максимум", to_order: "Заказать",
  lot_no: "Партия", expires_at: "Годен до", days_left: "Дней осталось", opening: "Начало", in: "Приход", out: "Расход",
  closing: "Конец", doc_status: "Статус", reversal: "Отмена", route: "Маршрут", partner: "Поставщик", source: "Касса", retail: "Розничная сумма, ₼", sale_price: "Цена продажи, ₼",
};
export const MONEY = new Set(["cost", "count_diff_cost", "revenue", "margin", "shortage_cost", "surplus_cost", "net_cost", "retail", "sale_price"]);
