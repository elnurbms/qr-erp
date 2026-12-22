// Движок проведения: каждое изменение остатка = строка wh.moves + обновление
// wh.balances (и wh.batch_stock) в той же транзакции, под блокировкой строки остатка.
import type { Sql } from "../db";
import { emit } from "../core/events";
import { fromMilli, mulDiv, toMilli, type Milli } from "../qty";

const UNIT_SCALE = 10_000; // last_unit_cost хранится с 4 знаками

export interface MoveReq {
  warehouseId: string;
  itemId: string;
  /** со знаком, в тысячных: + приход, − расход */
  qty: Milli;
  /** Для прихода: стоимость прихода в гяпиках (без неё — по средней). Для расхода: снимаемая стоимость (без неё — по средней). Всегда ≥ 0. */
  cost?: number;
  /** id партии; "auto" — расход по сроку (FEFO); "partner:<uuid>" — расход только из партий поставщика; null — без партии */
  batch?: string | null;
  lineId?: string | null;
  reverses?: string | null;
  /** Только для сторно: точное изменение стоимости остатка со знаком (минус исходного) */
  exactCostDelta?: number;
  /** Расход: части из партий снимать по цене партии (возврат поставщику), остальное — по средней */
  costFromBatch?: boolean;
}

export interface MoveRow {
  id: string; warehouseId: string; itemId: string; batchId: string | null;
  qty: Milli; cost: number; lineId: string | null;
}

interface Bal { qty: Milli; cost: number; last: number | null }
type Key = string;
const key = (w: string, i: string): Key => `${w}|${i}`;

/** Блокирует строки остатков в одном порядке (против взаимных блокировок) и возвращает их */
export async function lockBalances(tx: Sql, tenantId: string, pairs: Array<[string, string]>) {
  const uniq = [...new Map(pairs.map((p) => [key(p[0], p[1]), p])).values()]
    .sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1));
  const out = new Map<Key, Bal>();
  for (const [w, i] of uniq) {
    await tx`insert into wh.balances (tenant_id, warehouse_id, item_id) values (${tenantId}, ${w}, ${i})
             on conflict (warehouse_id, item_id) do nothing`;
    const [b] = await tx`select qty, cost, last_unit_cost from wh.balances
                         where warehouse_id = ${w} and item_id = ${i} for update`;
    out.set(key(w, i), {
      qty: toMilli(b.qty), cost: Number(b.cost),
      last: b.last_unit_cost === null ? null : Math.round(Number(b.last_unit_cost) * UNIT_SCALE),
    });
  }
  return out;
}

function avgCostFor(b: Bal, q: Milli): number {
  // стоимость q единиц (q > 0) по текущей средней
  if (b.qty > 0 && b.cost >= 0) {
    if (q <= b.qty) return mulDiv(b.cost, q, b.qty);
    return b.cost + mulDiv(b.cost, q - b.qty, b.qty);
  }
  return b.last === null ? 0 : mulDiv(b.last, q, UNIT_SCALE * 1000);
}

/** Применяет изменение к остатку; возвращает фактическое изменение стоимости */
function applyToBalance(b: Bal, dq: Milli, explicitCost: number | undefined, exactDelta?: number): number {
  const oldQty = b.qty, oldCost = b.cost;
  const newQty = oldQty + dq;
  let newCost: number;
  if (exactDelta !== undefined) {
    newCost = oldCost + exactDelta;
  } else if (dq > 0) {
    const inCost = explicitCost ?? avgCostFor(b, dq);
    if (oldQty < 0 && newQty > 0) newCost = mulDiv(inCost, newQty, dq); // минус уже был оценён при расходе
    else newCost = oldCost + inCost;
    if (dq > 0 && inCost >= 0) b.last = mulDiv(inCost, UNIT_SCALE * 1000, dq);
  } else {
    const outCost = explicitCost ?? avgCostFor(b, -dq);
    newCost = oldCost - outCost;
  }
  if (newQty === 0) newCost = 0;
  if (newQty > 0 && newCost < 0) newCost = 0;
  if (newQty > 0) b.last = mulDiv(newCost, UNIT_SCALE * 1000, newQty);
  b.qty = newQty;
  b.cost = newCost;
  return newCost - oldCost;
}

/** Делит q (и стоимость) по партиям: FEFO, либо только партии поставщика */
async function allocateBatches(tx: Sql, warehouseId: string, itemId: string, q: Milli, partnerId: string | null) {
  const rows = partnerId
    ? await tx`select s.batch_id, s.qty, b.unit_cost from wh.batch_stock s join wh.batches b on b.id = s.batch_id
               where s.warehouse_id = ${warehouseId} and s.item_id = ${itemId} and s.qty > 0 and b.partner_id = ${partnerId}
               order by b.expires_at nulls last, b.received_at, b.id`
    : await tx`select s.batch_id, s.qty, b.unit_cost from wh.batch_stock s join wh.batches b on b.id = s.batch_id
               where s.warehouse_id = ${warehouseId} and s.item_id = ${itemId} and s.qty > 0
               order by b.expires_at nulls last, b.received_at, b.id`;
  const parts: Array<{ batchId: string | null; qty: Milli; unitCost?: number }> = [];
  let left = q;
  for (const r of rows) {
    if (left <= 0) break;
    const take = Math.min(left, toMilli(r.qty));
    parts.push({ batchId: r.batch_id, qty: take,
                 unitCost: r.unit_cost == null ? undefined : Math.round(Number(r.unit_cost) * UNIT_SCALE) });
    left -= take;
  }
  if (left > 0) parts.push({ batchId: null, qty: left });
  return parts;
}

export interface ApplyResult {
  moves: MoveRow[];
  changed: Array<{ warehouseId: string; itemId: string; before: Milli; after: Milli }>;
}

/**
 * Проводит набор движений одного документа. Вызывать внутри транзакции.
 * События wh.stock.* пишутся в core.outbox в той же транзакции.
 */
export async function applyMoves(tx: Sql, tenantId: string, docId: string, movedAt: Date | string, reqs: MoveReq[]): Promise<ApplyResult> {
  const bals = await lockBalances(tx, tenantId, reqs.map((r) => [r.warehouseId, r.itemId]));
  const before = new Map([...bals].map(([k, b]) => [k, b.qty]));
  const moves: MoveRow[] = [];

  for (const r of reqs) {
    if (r.qty === 0) continue;
    const b = bals.get(key(r.warehouseId, r.itemId))!;
    // раскладка по партиям
    let parts: Array<{ batchId: string | null; qty: Milli; unitCost?: number }>;
    if (r.qty < 0 && (r.batch === "auto" || r.batch?.startsWith("partner:"))) {
      const partner = r.batch.startsWith("partner:") ? r.batch.slice(8) : null;
      parts = (await allocateBatches(tx, r.warehouseId, r.itemId, -r.qty, partner)).map((p) => ({ ...p, qty: -p.qty }));
    } else {
      parts = [{ batchId: r.batch && r.batch !== "auto" ? r.batch : null, qty: r.qty }];
    }
    // явная стоимость делится по частям пропорционально количеству, остаток — последней части
    const total = r.exactCostDelta ?? r.cost;
    let costLeft = total;
    for (let pi = 0; pi < parts.length; pi++) {
      const p = parts[pi];
      let partCost: number | undefined;
      if (r.costFromBatch && p.unitCost !== undefined && total === undefined) {
        partCost = mulDiv(p.unitCost, Math.abs(p.qty), UNIT_SCALE * 1000);
      } else if (total !== undefined) {
        partCost = pi === parts.length - 1 ? costLeft! : mulDiv(total, Math.abs(p.qty), Math.abs(r.qty));
        costLeft! -= partCost;
      }
      const delta = r.exactCostDelta !== undefined
        ? applyToBalance(b, p.qty, undefined, partCost)
        : applyToBalance(b, p.qty, partCost);
      if (p.batchId) {
        await tx`insert into wh.batch_stock (tenant_id, warehouse_id, batch_id, item_id, qty)
                 values (${tenantId}, ${r.warehouseId}, ${p.batchId}, ${r.itemId}, ${fromMilli(p.qty)})
                 on conflict (warehouse_id, batch_id) do update set qty = wh.batch_stock.qty + excluded.qty`;
      }
      const [m] = await tx`
        insert into wh.moves (tenant_id, doc_id, line_id, item_id, warehouse_id, batch_id, qty, cost, moved_at, reverses)
        values (${tenantId}, ${docId}, ${r.lineId ?? null}, ${r.itemId}, ${r.warehouseId}, ${p.batchId},
                ${fromMilli(p.qty)}, ${delta}, ${movedAt}, ${r.reverses ?? null})
        returning id`;
      moves.push({ id: String(m.id), warehouseId: r.warehouseId, itemId: r.itemId, batchId: p.batchId,
                   qty: p.qty, cost: delta, lineId: r.lineId ?? null });
    }
  }

  const changed: ApplyResult["changed"] = [];
  for (const [k, b] of bals) {
    const [w, i] = k.split("|");
    await tx`update wh.balances set qty = ${fromMilli(b.qty)}, cost = ${b.cost},
             last_unit_cost = ${b.last === null ? null : (b.last / UNIT_SCALE).toFixed(4)}
             where warehouse_id = ${w} and item_id = ${i}`;
    const was = before.get(k)!;
    if (was !== b.qty) changed.push({ warehouseId: w, itemId: i, before: was, after: b.qty });
  }
  await emitStockEvents(tx, tenantId, changed);
  return { moves, changed };
}

async function emitStockEvents(tx: Sql, tenantId: string, changed: ApplyResult["changed"]) {
  for (const c of changed) {
    const base = { warehouse_id: c.warehouseId, item_id: c.itemId, qty: fromMilli(c.after) };
    await emit(tx, tenantId, "wh.stock.changed", base);
    if (c.after < 0 && c.before >= 0) await emit(tx, tenantId, "wh.stock.negative", base);
    const [rule] = await tx`select min_qty from wh.stock_rules where warehouse_id = ${c.warehouseId} and item_id = ${c.itemId}`;
    if (rule?.min_qty != null) {
      const min = toMilli(rule.min_qty);
      if (c.after < min && c.before >= min) await emit(tx, tenantId, "wh.stock.below_min", { ...base, min_qty: rule.min_qty });
    }
  }
}

/** Сторнирует все ещё не сторнированные движения документа: ровно те же количества, партии и стоимость */
export async function reverseDoc(tx: Sql, tenantId: string, docId: string, movedAt: Date | string) {
  const orig = await tx`
    select m.* from wh.moves m
    where m.doc_id = ${docId} and m.reverses is null
      and not exists (select 1 from wh.moves r where r.reverses = m.id)
    order by m.id`;
  const reqs: MoveReq[] = orig.map((m: any) => ({
    warehouseId: m.warehouse_id, itemId: m.item_id, qty: -toMilli(m.qty),
    exactCostDelta: -Number(m.cost), batch: m.batch_id, lineId: m.line_id, reverses: String(m.id),
  }));
  return applyMoves(tx, tenantId, docId, movedAt, reqs);
}
