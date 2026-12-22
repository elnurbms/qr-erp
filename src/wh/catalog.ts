// Тех. карты, остатки, штрихкоды, отчёты.
import { inTx, type Sql } from "../db";
import { audit } from "../core/events";
import { canSeeCost, requireRole, type Ctx } from "../core/auth";
import { HttpError, fromMilli, mulDiv, toMilli } from "../qty";
import { getWarehouse, resolveItem } from "./docs";

export interface RecipeIn {
  valid_from: string; yield_qty: string | number;
  lines: Array<{ item: string; qty_net: string | number; qty_gross?: string | number }>;
}

/** Есть ли путь от start к target по составам тех. карт (любой версии) */
async function reaches(tx: Sql, tenantId: string, start: string, target: string): Promise<boolean> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === target) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const next = await tx`select distinct l.component_item_id from wh.recipes r join wh.recipe_lines l on l.recipe_id = r.id
                          where r.tenant_id = ${tenantId} and r.item_id = ${cur}`;
    for (const n of next) stack.push(n.component_item_id);
  }
  return false;
}

export async function putRecipe(sql: Sql, ctx: Ctx, itemRef: string, body: RecipeIn) {
  requireRole(ctx, "manager");
  const yieldQ = toMilli(body?.yield_qty ?? 0);
  if (yieldQ <= 0) throw new HttpError(400, "bad_yield", "Выход тех. карты должен быть больше нуля");
  const from = new Date(body.valid_from);
  if (Number.isNaN(from.getTime())) throw new HttpError(400, "bad_date", "Неверная дата начала");
  if (!Array.isArray(body.lines) || !body.lines.length) throw new HttpError(400, "no_lines", "В тех. карте нет состава");
  return inTx(sql, async (tx) => {
    // одна запись тех. карт на аккаунт за раз — проверка циклов не гоняется с параллельной записью
    await tx`select pg_advisory_xact_lock(hashtext(${"recipes:" + ctx.tenantId}))`;
    const item = await resolveItem(tx, ctx.tenantId, itemRef);
    if (!item) throw new HttpError(404, "not_found", "Товар не найден");
    const comps: Array<{ id: string; net: number; gross: number }> = [];
    for (const l of body.lines) {
      const c = await resolveItem(tx, ctx.tenantId, l.item);
      if (!c) throw new HttpError(400, "unknown_item", `Компонент не найден: ${l.item}`);
      if (c.id === item.id) throw new HttpError(400, "recipe_cycle", "Тех. карта не может содержать саму себя");
      if (await reaches(tx, ctx.tenantId, c.id, item.id))
        throw new HttpError(400, "recipe_cycle", `Цикл: ${c.code} уже содержит ${item.code}`);
      const net = toMilli(l.qty_net), gross = toMilli(l.qty_gross ?? l.qty_net);
      if (net <= 0 || gross < net) throw new HttpError(400, "bad_quantity", "Нетто > 0 и брутто не меньше нетто");
      if (comps.some((x) => x.id === c.id)) throw new HttpError(400, "duplicate_component", `Компонент дважды: ${c.code}`);
      comps.push({ id: c.id, net, gross });
    }
    const [r] = await tx`insert into wh.recipes (tenant_id, item_id, valid_from, yield_qty)
                         values (${ctx.tenantId}, ${item.id}, ${from}, ${fromMilli(yieldQ)})
                         on conflict (item_id, valid_from) do update set yield_qty = excluded.yield_qty returning id`;
    await tx`delete from wh.recipe_lines where recipe_id = ${r.id}`;
    for (const c of comps)
      await tx`insert into wh.recipe_lines (recipe_id, component_item_id, qty_net, qty_gross)
               values (${r.id}, ${c.id}, ${fromMilli(c.net)}, ${fromMilli(c.gross)})`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "put_recipe",
                      objectType: "item", objectId: item.id, after: body });
    return { recipe_id: r.id };
  });
}

export async function getStock(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "device");
  const wid = q.get("warehouse_id");
  const at = q.get("at");
  const showCost = canSeeCost(ctx);
  if (wid && !(await getWarehouse(sql, ctx.tenantId, wid))) throw new HttpError(404, "not_found", "Склад не найден");
  let itemId: string | null = null;
  if (q.get("item")) {
    const it = await resolveItem(sql, ctx.tenantId, q.get("item")!);
    if (!it) throw new HttpError(404, "not_found", "Товар не найден");
    itemId = it.id;
  }
  if (at) {
    const t = new Date(at);
    if (Number.isNaN(t.getTime())) throw new HttpError(400, "bad_date", "Неверная дата");
    const rows = await sql`
      select m.warehouse_id, m.item_id, i.code, sum(m.qty) as qty, sum(m.cost) as cost
      from wh.moves m join core.items i on i.id = m.item_id
      where m.tenant_id = ${ctx.tenantId} and m.moved_at <= ${t}
        and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid) and (${itemId}::uuid is null or m.item_id = ${itemId}::uuid)
      group by 1, 2, 3 order by 3`;
    return rows.map((r: any) => ({ warehouse_id: r.warehouse_id, item_id: r.item_id, code: r.code, qty: r.qty,
                                    ...(showCost ? { cost: Number(r.cost) } : {}) }));
  }
  const rows = await sql`
    select b.warehouse_id, b.item_id, i.code, b.qty, b.cost, i.sale_price
    from wh.balances b join core.items i on i.id = b.item_id
    where b.tenant_id = ${ctx.tenantId}
      and (${wid}::uuid is null or b.warehouse_id = ${wid}::uuid) and (${itemId}::uuid is null or b.item_id = ${itemId}::uuid)
      and (b.qty <> 0 or ${q.get("changed_since")}::timestamptz is not null)
      and (${q.get("changed_since")}::timestamptz is null or exists (
            select 1 from wh.moves m where m.warehouse_id = b.warehouse_id and m.item_id = b.item_id
              and m.created_at > ${q.get("changed_since")}::timestamptz))
    order by i.code`;
  return rows.map((r: any) => ({ warehouse_id: r.warehouse_id, item_id: r.item_id, code: r.code, qty: r.qty,
                                  ...(showCost ? { cost: Number(r.cost) } : {}),
                                  ...(r.sale_price === null ? {} : { retail: mulDiv(Number(r.sale_price), toMilli(r.qty), 1000) }) }));
}

function ean13ok(code: string) {
  if (!/^\d{13}$/.test(code)) return false;
  const d = code.split("").map(Number);
  const sum = d.slice(0, 12).reduce((a, x, i) => a + x * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === d[12];
}

/** Штрихкод: точное совпадение, иначе весовой EAN-13 «PP CCCCC WWWWW K» с весом в граммах */
export async function lookupBarcode(sql: Sql, ctx: Ctx, code: string) {
  requireRole(ctx, "device");
  const [exact] = await sql`select b.item_id, i.code, b.pack_id, b.kind from core.barcodes b join core.items i on i.id = b.item_id
                            where b.tenant_id = ${ctx.tenantId} and b.code = ${code}`;
  if (exact) return { item_id: exact.item_id, code: exact.code, pack_id: exact.pack_id, qty: null };
  const [s] = await sql`select value from core.settings where tenant_id = ${ctx.tenantId} and key = 'weight_barcode_prefixes'`;
  const prefixes: string[] = s?.value ?? [];
  if (ean13ok(code) && prefixes.includes(code.slice(0, 2))) {
    const [w] = await sql`select b.item_id, i.code from core.barcodes b join core.items i on i.id = b.item_id
                          where b.tenant_id = ${ctx.tenantId} and b.kind = 'weight' and b.code = ${code.slice(0, 7)}`;
    if (w) return { item_id: w.item_id, code: w.code, pack_id: null, qty: fromMilli(Number(code.slice(7, 12))) };
  }
  throw new HttpError(404, "not_found", "Штрихкод не найден");
}

/** Оборотная ведомость: начало, приход, расход, конец по товарам склада */
export async function turnover(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "storekeeper");
  const w = await getWarehouse(sql, ctx.tenantId, q.get("warehouse_id"));
  if (!w) throw new HttpError(400, "bad_warehouse", "Нужен склад");
  const from = new Date(q.get("from") ?? ""), to = new Date(q.get("to") ?? "");
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) throw new HttpError(400, "bad_date", "Неверный период");
  const rows = await sql`
    select i.code,
      coalesce(sum(m.qty) filter (where m.moved_at < ${from}), 0) as opening,
      coalesce(sum(m.qty) filter (where m.moved_at >= ${from} and m.moved_at <= ${to} and m.qty > 0), 0) as qty_in,
      coalesce(-sum(m.qty) filter (where m.moved_at >= ${from} and m.moved_at <= ${to} and m.qty < 0), 0) as qty_out,
      coalesce(sum(m.qty) filter (where m.moved_at <= ${to}), 0) as closing
    from wh.moves m join core.items i on i.id = m.item_id
    where m.warehouse_id = ${w.id} group by i.code order by i.code`;
  return rows.map((r: any) => ({ code: r.code, opening: r.opening, in: r.qty_in, out: r.qty_out, closing: r.closing }));
}
