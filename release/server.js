// @bun
var __esm = (fn, res, err) => () => {
  if (fn)
    try {
      res = fn(fn = 0);
    } catch (e) {
      err = [e];
    }
  if (err)
    throw err[0];
  return res;
};

// src/db.ts
var {SQL } = globalThis.Bun;
function connect(url = process.env.DATABASE_URL) {
  if (!url)
    throw new Error("DATABASE_URL is not set");
  return new SQL(url, { max: 20 });
}
function inTx(sql, fn) {
  const any = sql;
  return typeof any.savepoint === "function" ? any.savepoint(fn) : any.begin(fn);
}
var init_db = () => {};

// src/qty.ts
function toMilli(v) {
  const s = typeof v === "number" ? v.toFixed(3) : v.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s))
    throw new HttpError(400, "bad_quantity", `\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E: ${v}`);
  const neg = s.startsWith("-");
  const [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  if (f.length > 3 && /[1-9]/.test(f.slice(3)))
    throw new HttpError(400, "bad_quantity", `\u0411\u043E\u043B\u044C\u0448\u0435 \u0442\u0440\u0451\u0445 \u0437\u043D\u0430\u043A\u043E\u0432 \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u044F\u0442\u043E\u0439: ${v}`);
  const m = Number(i) * 1000 + Number((f + "000").slice(0, 3));
  if (!Number.isSafeInteger(m))
    throw new HttpError(400, "bad_quantity", `\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E: ${v}`);
  return neg ? -m : m;
}
function fromMilli(m) {
  const neg = m < 0;
  const a = Math.abs(m);
  return `${neg ? "-" : ""}${Math.floor(a / 1000)}.${String(a % 1000).padStart(3, "0")}`;
}
function mulMilli(a, b) {
  const p = BigInt(a) * BigInt(b);
  const q = p / 1000n;
  const r = p % 1000n;
  const adj = (r < 0n ? -r : r) * 2n >= 1000n ? p < 0n ? -1n : 1n : 0n;
  return Number(q + adj);
}
function mulDiv(a, num, den) {
  if (den === 0)
    throw new Error("division by zero");
  const p = BigInt(a) * BigInt(num);
  const d = BigInt(den);
  let q = p / d;
  const r = p % d;
  const twice = (r < 0n ? -r : r) * 2n;
  const dd = d < 0n ? -d : d;
  if (twice >= dd)
    q += p < 0n !== d < 0n ? -1n : 1n;
  return Number(q);
}
var HttpError;
var init_qty = __esm(() => {
  HttpError = class HttpError extends Error {
    status;
    code;
    constructor(status, code, message) {
      super(message);
      this.status = status;
      this.code = code;
    }
  };
});

// src/core/auth.ts
async function hashToken(token) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(buf).toString("hex");
}
async function authenticate(sql, header) {
  const m = header?.match(/^Bearer\s+(\S+)$/);
  if (!m)
    throw new HttpError(401, "unauthorized", "\u041D\u0443\u0436\u0435\u043D \u0442\u043E\u043A\u0435\u043D");
  const rows = await sql`
    select t.tenant_id, u.id as user_id, u.role
    from core.api_tokens t join core.users u on u.id = t.user_id and u.tenant_id = t.tenant_id
    where t.token_hash = ${await hashToken(m[1])}`;
  if (!rows.length)
    throw new HttpError(401, "unauthorized", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0442\u043E\u043A\u0435\u043D");
  return { tenantId: rows[0].tenant_id, userId: rows[0].user_id, role: rows[0].role };
}
function requireRole(ctx, min) {
  if (rank[ctx.role] < rank[min])
    throw new HttpError(403, "forbidden", "\u041D\u0435\u0434\u043E\u0441\u0442\u0430\u0442\u043E\u0447\u043D\u043E \u043F\u0440\u0430\u0432");
}
function canSeeCost(ctx) {
  return rank[ctx.role] >= rank.storekeeper;
}
var rank;
var init_auth = __esm(() => {
  init_qty();
  rank = { device: 0, cashier: 1, storekeeper: 2, manager: 3, owner: 4 };
});

// src/core/events.ts
async function emit(tx, tenantId, event, payload) {
  const [row] = await tx`
    insert into core.outbox (tenant_id, module, event, payload)
    values (${tenantId}, ${event.split(".")[0]}, ${event}, ${JSON.stringify(payload)}::text::jsonb)
    returning id`;
  await tx`
    insert into core.outbox_deliveries (outbox_id, webhook_id)
    select ${row.id}, w.id from core.webhooks w
    where w.tenant_id = ${tenantId} and ${event} = any(w.events)`;
  return row.id;
}
async function audit(tx, a) {
  await tx`
    insert into core.audit_log (tenant_id, module, user_id, action, object_type, object_id, before, after)
    values (${a.tenantId}, ${a.module}, ${a.userId ?? null}, ${a.action}, ${a.objectType}, ${a.objectId ?? null},
            ${a.before === undefined ? null : JSON.stringify(a.before)}::text::jsonb,
            ${a.after === undefined ? null : JSON.stringify(a.after)}::text::jsonb)`;
}

// src/wh/ledger.ts
async function lockBalances(tx, tenantId, pairs) {
  const uniq = [...new Map(pairs.map((p) => [key(p[0], p[1]), p])).values()].sort((a, b) => a[0] + a[1] < b[0] + b[1] ? -1 : 1);
  const out = new Map;
  for (const [w, i] of uniq) {
    await tx`insert into wh.balances (tenant_id, warehouse_id, item_id) values (${tenantId}, ${w}, ${i})
             on conflict (warehouse_id, item_id) do nothing`;
    const [b] = await tx`select qty, cost, last_unit_cost from wh.balances
                         where warehouse_id = ${w} and item_id = ${i} for update`;
    out.set(key(w, i), {
      qty: toMilli(b.qty),
      cost: Number(b.cost),
      last: b.last_unit_cost === null ? null : Math.round(Number(b.last_unit_cost) * UNIT_SCALE)
    });
  }
  return out;
}
function avgCostFor(b, q) {
  if (b.qty > 0 && b.cost >= 0) {
    if (q <= b.qty)
      return mulDiv(b.cost, q, b.qty);
    return b.cost + mulDiv(b.cost, q - b.qty, b.qty);
  }
  return b.last === null ? 0 : mulDiv(b.last, q, UNIT_SCALE * 1000);
}
function applyToBalance(b, dq, explicitCost, exactDelta) {
  const { qty: oldQty, cost: oldCost } = b;
  const newQty = oldQty + dq;
  let newCost;
  if (exactDelta !== undefined) {
    newCost = oldCost + exactDelta;
  } else if (dq > 0) {
    const inCost = explicitCost ?? avgCostFor(b, dq);
    if (oldQty < 0 && newQty > 0)
      newCost = mulDiv(inCost, newQty, dq);
    else
      newCost = oldCost + inCost;
    if (dq > 0 && inCost >= 0)
      b.last = mulDiv(inCost, UNIT_SCALE * 1000, dq);
  } else {
    const outCost = explicitCost ?? avgCostFor(b, -dq);
    newCost = oldCost - outCost;
  }
  if (newQty === 0)
    newCost = 0;
  if (newQty > 0 && newCost < 0)
    newCost = 0;
  if (newQty > 0)
    b.last = mulDiv(newCost, UNIT_SCALE * 1000, newQty);
  b.qty = newQty;
  b.cost = newCost;
  return newCost - oldCost;
}
async function allocateBatches(tx, warehouseId, itemId, q, partnerId) {
  const rows = partnerId ? await tx`select s.batch_id, s.qty, b.unit_cost from wh.batch_stock s join wh.batches b on b.id = s.batch_id
               where s.warehouse_id = ${warehouseId} and s.item_id = ${itemId} and s.qty > 0 and b.partner_id = ${partnerId}
               order by b.expires_at nulls last, b.received_at, b.id` : await tx`select s.batch_id, s.qty, b.unit_cost from wh.batch_stock s join wh.batches b on b.id = s.batch_id
               where s.warehouse_id = ${warehouseId} and s.item_id = ${itemId} and s.qty > 0
               order by b.expires_at nulls last, b.received_at, b.id`;
  const parts = [];
  let left = q;
  for (const r of rows) {
    if (left <= 0)
      break;
    const take = Math.min(left, toMilli(r.qty));
    parts.push({
      batchId: r.batch_id,
      qty: take,
      unitCost: r.unit_cost == null ? undefined : Math.round(Number(r.unit_cost) * UNIT_SCALE)
    });
    left -= take;
  }
  if (left > 0)
    parts.push({ batchId: null, qty: left });
  return parts;
}
async function applyMoves(tx, tenantId, docId, movedAt, reqs) {
  const bals = await lockBalances(tx, tenantId, reqs.map((r) => [r.warehouseId, r.itemId]));
  const before = new Map([...bals].map(([k, b]) => [k, b.qty]));
  const moves = [];
  for (const r of reqs) {
    if (r.qty === 0)
      continue;
    const b = bals.get(key(r.warehouseId, r.itemId));
    let parts;
    if (r.qty < 0 && (r.batch === "auto" || r.batch?.startsWith("partner:"))) {
      const partner = r.batch.startsWith("partner:") ? r.batch.slice(8) : null;
      parts = (await allocateBatches(tx, r.warehouseId, r.itemId, -r.qty, partner)).map((p) => ({ ...p, qty: -p.qty }));
    } else {
      parts = [{ batchId: r.batch && r.batch !== "auto" ? r.batch : null, qty: r.qty }];
    }
    const total = r.exactCostDelta ?? r.cost;
    let costLeft = total;
    for (let pi = 0;pi < parts.length; pi++) {
      const p = parts[pi];
      let partCost;
      if (r.costFromBatch && p.unitCost !== undefined && total === undefined) {
        partCost = mulDiv(p.unitCost, Math.abs(p.qty), UNIT_SCALE * 1000);
      } else if (total !== undefined) {
        partCost = pi === parts.length - 1 ? costLeft : mulDiv(total, Math.abs(p.qty), Math.abs(r.qty));
        costLeft -= partCost;
      }
      const delta = r.exactCostDelta !== undefined ? applyToBalance(b, p.qty, undefined, partCost) : applyToBalance(b, p.qty, partCost);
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
      moves.push({
        id: String(m.id),
        warehouseId: r.warehouseId,
        itemId: r.itemId,
        batchId: p.batchId,
        qty: p.qty,
        cost: delta,
        lineId: r.lineId ?? null
      });
    }
  }
  const changed = [];
  for (const [k, b] of bals) {
    const [w, i] = k.split("|");
    await tx`update wh.balances set qty = ${fromMilli(b.qty)}, cost = ${b.cost},
             last_unit_cost = ${b.last === null ? null : (b.last / UNIT_SCALE).toFixed(4)}
             where warehouse_id = ${w} and item_id = ${i}`;
    const was = before.get(k);
    if (was !== b.qty)
      changed.push({ warehouseId: w, itemId: i, before: was, after: b.qty });
  }
  await emitStockEvents(tx, tenantId, changed);
  return { moves, changed };
}
async function emitStockEvents(tx, tenantId, changed) {
  for (const c of changed) {
    const base = { warehouse_id: c.warehouseId, item_id: c.itemId, qty: fromMilli(c.after) };
    await emit(tx, tenantId, "wh.stock.changed", base);
    if (c.after < 0 && c.before >= 0)
      await emit(tx, tenantId, "wh.stock.negative", base);
    const [rule] = await tx`select min_qty from wh.stock_rules where warehouse_id = ${c.warehouseId} and item_id = ${c.itemId}`;
    if (rule?.min_qty != null) {
      const min = toMilli(rule.min_qty);
      if (c.after < min && c.before >= min)
        await emit(tx, tenantId, "wh.stock.below_min", { ...base, min_qty: rule.min_qty });
    }
  }
}
async function reverseDoc(tx, tenantId, docId, movedAt) {
  const orig = await tx`
    select m.* from wh.moves m
    where m.doc_id = ${docId} and m.reverses is null
      and not exists (select 1 from wh.moves r where r.reverses = m.id)
    order by m.id`;
  const reqs = orig.map((m) => ({
    warehouseId: m.warehouse_id,
    itemId: m.item_id,
    qty: -toMilli(m.qty),
    exactCostDelta: -Number(m.cost),
    batch: m.batch_id,
    lineId: m.line_id,
    reverses: String(m.id)
  }));
  return applyMoves(tx, tenantId, docId, movedAt, reqs);
}
var UNIT_SCALE = 1e4, key = (w, i) => `${w}|${i}`;
var init_ledger = __esm(() => {
  init_qty();
});

// src/wh/repairs.ts
function photoOf(p) {
  if (p === undefined || p === null)
    return null;
  if (typeof p !== "string" || p.length > 400000 || !PHOTO.test(p))
    throw new HttpError(400, "bad_photo", "\u0424\u043E\u0442\u043E: JPEG, PNG \u0438\u043B\u0438 WebP \u0434\u043E 300 \u041A\u0411");
  return p;
}
function text(v, name, max, required = false) {
  if (v === undefined || v === null || typeof v === "string" && !v.trim()) {
    if (required)
      throw new HttpError(400, "no_" + name, name === "problem" ? "\u041E\u043F\u0438\u0448\u0438\u0442\u0435 \u043D\u0435\u0438\u0441\u043F\u0440\u0430\u0432\u043D\u043E\u0441\u0442\u044C \u0438\u043B\u0438 \u0440\u0430\u0431\u043E\u0442\u0443" : "\u0417\u0430\u043F\u043E\u043B\u043D\u0438\u0442\u0435 \u043F\u043E\u043B\u0435 " + name);
    return null;
  }
  if (typeof v !== "string" || v.length > max)
    throw new HttpError(400, "bad_" + name, `\u041F\u043E\u043B\u0435 ${name}: \u0442\u0435\u043A\u0441\u0442 \u0434\u043E ${max} \u0437\u043D\u0430\u043A\u043E\u0432`);
  return v.trim();
}
function meterOf(v) {
  if (v === undefined || v === null || v === "")
    return null;
  const s = String(v).trim().replace(",", ".");
  if (!METER.test(s))
    throw new HttpError(400, "bad_meter", "\u041F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0430: \u0447\u0438\u0441\u043B\u043E, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 1250 \u0438\u043B\u0438 1250.5");
  return s;
}
async function unitFor(tx, tenantId, ref, lock = false) {
  if (typeof ref !== "string" || !ref)
    throw new HttpError(400, "no_unit", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D\u0430 \u0435\u0434\u0438\u043D\u0438\u0446\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0438");
  const [u] = isUuid2(ref) ? lock ? await tx`select * from wh.units where tenant_id = ${tenantId} and id = ${ref} for update` : await tx`select * from wh.units where tenant_id = ${tenantId} and id = ${ref}` : lock ? await tx`select * from wh.units where tenant_id = ${tenantId} and inv_no = ${ref} for update` : await tx`select * from wh.units where tenant_id = ${tenantId} and inv_no = ${ref}`;
  if (!u || u.condition === "voided")
    throw new HttpError(404, "not_found", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return u;
}
async function nextNumber(tx, tenantId) {
  const [c] = await tx`insert into core.counters (tenant_id, key, value) values (${tenantId}, 'repair', 1)
    on conflict (tenant_id, key) do update set value = core.counters.value + 1 returning value`;
  return Number(c.value);
}
async function unitEvent(tx, ctx, unitId, repairId, e) {
  await tx`insert into wh.unit_events (tenant_id, unit_id, kind, from_condition, to_condition, reason, photo, user_id, repair_id)
    values (${ctx.tenantId}, ${unitId}, ${e.kind}, ${e.from ?? null}, ${e.to ?? null}, ${e.reason}, ${e.photo ?? null}, ${ctx.userId}, ${repairId})`;
}
async function setCondition(tx, ctx, u, repairId, to, reason, photo) {
  if (u.condition === to) {
    await unitEvent(tx, ctx, u.id, repairId, { kind: "repair", reason, photo });
    return;
  }
  await tx`update wh.units set condition = ${to} where id = ${u.id}`;
  await unitEvent(tx, ctx, u.id, repairId, { kind: "repair", from: u.condition, to, reason, photo });
  u.condition = to;
}
async function performerOf(tx, ctx, b) {
  const performer = b?.performer ?? null;
  if (performer === null)
    return { performer: null, master_id: null, partner_id: null };
  if (!["own", "contractor"].includes(performer))
    throw new HttpError(400, "bad_performer", "\u041A\u0442\u043E \u0447\u0438\u043D\u0438\u0442: \u0441\u0432\u043E\u0439 \u043C\u0430\u0441\u0442\u0435\u0440 \u0438\u043B\u0438 \u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A");
  if (performer === "own") {
    if (b.master_id == null)
      return { performer, master_id: null, partner_id: null };
    if (!isUuid2(b.master_id))
      throw new HttpError(400, "bad_master", "\u041C\u0430\u0441\u0442\u0435\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [m] = await tx`select id from core.users where tenant_id = ${ctx.tenantId} and id = ${b.master_id}`;
    if (!m)
      throw new HttpError(400, "bad_master", "\u041C\u0430\u0441\u0442\u0435\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    return { performer, master_id: m.id, partner_id: null };
  }
  if (!isUuid2(b.partner_id))
    throw new HttpError(400, "no_partner", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A\u0430");
  const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
  if (!p)
    throw new HttpError(400, "no_partner", "\u041F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return { performer, master_id: null, partner_id: p.id };
}
async function lockRepair(tx, ctx, id) {
  if (!isUuid2(id))
    throw new HttpError(404, "not_found", "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [r] = await tx`select * from wh.repairs where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
  if (!r)
    throw new HttpError(404, "not_found", "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return r;
}
async function openRepairOf(tx, unitId) {
  const [r] = await tx`select number from wh.repairs where unit_id = ${unitId} and status in ('open','in_work')`;
  return r ? Number(r.number) : null;
}
async function createRepair(sql, ctx, b) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, (tx) => createRepairTx(tx, ctx, b));
}
async function createRepairTx(tx, ctx, b) {
  const kind = b?.kind ?? "repair";
  if (!["repair", "maintenance"].includes(kind))
    throw new HttpError(400, "bad_kind", "\u0412\u0438\u0434 \u0437\u0430\u044F\u0432\u043A\u0438: \u0440\u0435\u043C\u043E\u043D\u0442 \u0438\u043B\u0438 \u0422\u041E");
  const photo = photoOf(b?.photo);
  if (b?.due_on != null && !isDate(b.due_on))
    throw new HttpError(400, "bad_date", "\u0421\u0440\u043E\u043A: \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
  {
    const u = await unitFor(tx, ctx.tenantId, b?.unit, true);
    if (!ACTIVE.includes(u.condition))
      throw new HttpError(409, "unit_gone", `${u.inv_no} \u0441\u043F\u0438\u0441\u0430\u043D\u0430 \u0438\u043B\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430`);
    const busy = await openRepairOf(tx, u.id);
    if (busy)
      throw new HttpError(409, "repair_open", `\u041F\u043E ${u.inv_no} \u0443\u0436\u0435 \u043E\u0442\u043A\u0440\u044B\u0442\u0430 \u0437\u0430\u044F\u0432\u043A\u0430 \u2116${busy}`);
    let plan = null;
    if (kind === "maintenance") {
      if (!isUuid2(b?.plan_id))
        throw new HttpError(400, "no_plan", "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0432\u0438\u0434 \u0422\u041E \u0438\u0437 \u0433\u0440\u0430\u0444\u0438\u043A\u0430");
      [plan] = await tx`select * from wh.maint_plans where tenant_id = ${ctx.tenantId} and id = ${b.plan_id}`;
      if (!plan || plan.item_id !== u.item_id)
        throw new HttpError(400, "no_plan", "\u042D\u0442\u043E\u0442 \u0432\u0438\u0434 \u0422\u041E \u043D\u0435 \u043E\u0442\u043D\u043E\u0441\u0438\u0442\u0441\u044F \u043A \u044D\u0442\u043E\u0439 \u0442\u0435\u0445\u043D\u0438\u043A\u0435");
      if (!plan.active)
        throw new HttpError(409, "plan_off", "\u042D\u0442\u043E\u0442 \u0432\u0438\u0434 \u0422\u041E \u0432\u044B\u043A\u043B\u044E\u0447\u0435\u043D");
    } else if (b?.plan_id != null)
      throw new HttpError(400, "bad_plan", "\u0413\u0440\u0430\u0444\u0438\u043A \u0422\u041E \u0443\u043A\u0430\u0437\u044B\u0432\u0430\u0435\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E \u0443 \u0437\u0430\u044F\u0432\u043A\u0438 \u043D\u0430 \u0422\u041E");
    const problem = text(b?.problem, "problem", 2000, kind === "repair") ?? plan.name;
    const who = await performerOf(tx, ctx, b);
    const [w] = await tx`select (${u.warranty_until}::date >= (now() at time zone ${TZ})::date) as ok`;
    const number = await nextNumber(tx, ctx.tenantId);
    const [r] = await tx`insert into wh.repairs (tenant_id, number, unit_id, kind, plan_id, problem, photo, performer, master_id, partner_id, due_on,
        under_warranty, prev_condition, created_by)
      values (${ctx.tenantId}, ${number}, ${u.id}, ${kind}, ${plan?.id ?? null}, ${problem}, ${photo}, ${who.performer}, ${who.master_id}, ${who.partner_id},
        ${b?.due_on ?? null}, ${!!w?.ok}, ${u.condition}, ${ctx.userId}) returning id`;
    const label = (kind === "repair" ? "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442 \u2116" : "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0422\u041E \u2116") + number + ": " + problem;
    if (kind === "repair" && !["needs_repair", "in_repair", "broken"].includes(u.condition))
      await setCondition(tx, ctx, u, r.id, "needs_repair", label, photo);
    else
      await unitEvent(tx, ctx, u.id, r.id, { kind: "repair", reason: label, photo });
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "create",
      objectType: "repair",
      objectId: r.id,
      after: { number, unit: u.inv_no, kind, problem }
    });
    return { id: r.id, number, under_warranty: !!w?.ok };
  }
}
async function startRepair(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  if (b?.due_on != null && !isDate(b.due_on))
    throw new HttpError(400, "bad_date", "\u0421\u0440\u043E\u043A: \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (r.status !== "open")
      throw new HttpError(409, "bad_status", r.status === "in_work" ? "\u0417\u0430\u044F\u0432\u043A\u0430 \u0443\u0436\u0435 \u0432 \u0440\u0430\u0431\u043E\u0442\u0435" : "\u0417\u0430\u044F\u0432\u043A\u0430 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const who = b?.performer !== undefined ? await performerOf(tx, ctx, b) : { performer: r.performer, master_id: r.master_id, partner_id: r.partner_id };
    if (!who.performer)
      throw new HttpError(400, "no_performer", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435, \u043A\u0442\u043E \u0447\u0438\u043D\u0438\u0442: \u0441\u0432\u043E\u0439 \u043C\u0430\u0441\u0442\u0435\u0440 \u0438\u043B\u0438 \u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A");
    await tx`update wh.repairs set status = 'in_work', started_at = now(), performer = ${who.performer}, master_id = ${who.master_id},
      partner_id = ${who.partner_id}, due_on = ${b?.due_on ?? day(r.due_on)} where id = ${r.id}`;
    const [u] = await tx`select * from wh.units where id = ${r.unit_id} for update`;
    const [p] = who.partner_id ? await tx`select name from core.partners where id = ${who.partner_id}` : [null];
    const [m] = who.master_id ? await tx`select name from core.users where id = ${who.master_id}` : [null];
    const label = `\u0417\u0430\u044F\u0432\u043A\u0430 \u2116${r.number} \u0432 \u0440\u0430\u0431\u043E\u0442\u0435: ${p ? "\u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A " + p.name : m ? "\u043C\u0430\u0441\u0442\u0435\u0440 " + m.name : "\u0441\u0432\u043E\u0439 \u043C\u0430\u0441\u0442\u0435\u0440"}`;
    if (r.kind === "repair")
      await setCondition(tx, ctx, u, r.id, "in_repair", label);
    else
      await unitEvent(tx, ctx, u.id, r.id, { kind: "repair", reason: label });
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "start",
      objectType: "repair",
      objectId: r.id,
      after: { performer: who.performer, partner_id: who.partner_id, master_id: who.master_id }
    });
    return { id: r.id, status: "in_work" };
  });
}
async function addParts(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  if (!Array.isArray(b?.lines) || !b.lines.length)
    throw new HttpError(400, "no_lines", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u0438");
  if (b.lines.length > 100)
    throw new HttpError(400, "too_many_lines", "\u0411\u043E\u043B\u044C\u0448\u0435 100 \u0441\u0442\u0440\u043E\u043A");
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status))
      throw new HttpError(409, "bad_status", "\u0417\u0430\u044F\u0432\u043A\u0430 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const w = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
    if (!w || w.kind === "transit")
      throw new HttpError(400, "bad_warehouse", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434, \u043E\u0442\u043A\u0443\u0434\u0430 \u0431\u0435\u0440\u0443\u0442\u0441\u044F \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u0438");
    for (const l of b.lines) {
      const ref = l?.item;
      const [it] = isUuid2(ref) ? await tx`select code, track_units from core.items where tenant_id = ${ctx.tenantId} and id = ${ref}` : await tx`select code, track_units from core.items where tenant_id = ${ctx.tenantId} and code = ${String(ref ?? "")}`;
      if (it?.track_units)
        throw new HttpError(400, "part_is_unit", `${it.code}: \u0442\u0435\u0445\u043D\u0438\u043A\u0443 \u0441 \u043D\u043E\u043C\u0435\u0440\u0430\u043C\u0438 \u043D\u0435\u043B\u044C\u0437\u044F \u0441\u043F\u0438\u0441\u0430\u0442\u044C \u043A\u0430\u043A \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u044C`);
    }
    await tx`insert into wh.reasons (tenant_id, code, name) values (${ctx.tenantId}, 'repair', '\u0417\u0430\u043F\u0447\u0430\u0441\u0442\u0438 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442') on conflict (tenant_id, code) do nothing`;
    const [u] = await tx`select inv_no from wh.units where id = ${r.unit_id}`;
    const d = await createDraft(tx, ctx, {
      type: "write_off",
      warehouse_from: w.id,
      reason: "repair",
      order_ref: `\u0420\u0435\u043C\u043E\u043D\u0442 \u2116${r.number}, ${u.inv_no}`,
      lines: b.lines.map((l) => ({ item: l.item, qty: l.qty, pack_id: l.pack_id }))
    });
    await postDoc(tx, ctx, d.id);
    await tx`insert into wh.repair_parts (repair_id, doc_id) values (${r.id}, ${d.id})`;
    return { id: r.id, doc_id: d.id, doc_number: d.number };
  });
}
async function finishRepair(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  const result = text(b?.result, "result", 2000, false);
  const cond = b?.condition ?? "used";
  if (!RESULT.includes(cond))
    throw new HttpError(400, "bad_condition", "\u041F\u043E\u0441\u043B\u0435 \u0440\u0435\u043C\u043E\u043D\u0442\u0430: \u043D\u043E\u0432\u043E\u0435, \u0431/\u0443 \u0438\u043B\u0438 \u043D\u0435\u0440\u0430\u0431\u043E\u0447\u0435\u0435");
  const labor = b?.labor_cost ?? 0;
  if (!Number.isSafeInteger(labor) || labor < 0)
    throw new HttpError(400, "bad_amount", "\u0421\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C \u0440\u0430\u0431\u043E\u0442\u044B \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432, \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  const meter = meterOf(b?.meter);
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status))
      throw new HttpError(409, "bad_status", "\u0417\u0430\u044F\u0432\u043A\u0430 \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    if (labor > 0 && r.performer === null)
      throw new HttpError(400, "no_performer", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435, \u043A\u0442\u043E \u0434\u0435\u043B\u0430\u043B \u0440\u0430\u0431\u043E\u0442\u0443");
    const [u] = await tx`select * from wh.units where id = ${r.unit_id} for update`;
    if (meter !== null && u.meter !== null && Number(meter) < Number(u.meter))
      throw new HttpError(400, "meter_back", `\u041F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043F\u0440\u0435\u0436\u043D\u0435\u0433\u043E (${Number(u.meter)})`);
    await tx`update wh.repairs set status = 'done', finished_at = now(), started_at = coalesce(started_at, now()), labor_cost = ${labor},
      result = ${result}, result_condition = ${cond}, meter = ${meter} where id = ${r.id}`;
    if (meter !== null)
      await tx`update wh.units set meter = ${meter} where id = ${u.id}`;
    const label = `\u0417\u0430\u044F\u0432\u043A\u0430 \u2116${r.number} \u0432\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u0430` + (result ? ": " + result : "");
    const to = r.kind === "maintenance" && b?.condition === undefined && ["new", "used"].includes(u.condition) ? u.condition : cond;
    await setCondition(tx, ctx, u, r.id, to, label);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "complete",
      objectType: "repair",
      objectId: r.id,
      after: { condition: to, labor_cost: labor, meter }
    });
    return { id: r.id, status: "done", condition: to };
  });
}
async function cancelRepair(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  const reason = text(b?.reason, "reason", 500, true);
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status))
      throw new HttpError(409, "bad_status", "\u0417\u0430\u044F\u0432\u043A\u0430 \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const [parts] = await tx`select count(*)::int as n from wh.repair_parts p join wh.docs d on d.id = p.doc_id where p.repair_id = ${r.id} and d.status = 'posted'`;
    if (parts.n)
      throw new HttpError(409, "has_parts", "\u041F\u043E \u0437\u0430\u044F\u0432\u043A\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u044B \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u0438: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F \u0438\u043B\u0438 \u0437\u0430\u043A\u0440\u043E\u0439\u0442\u0435 \u0437\u0430\u044F\u0432\u043A\u0443");
    await tx`update wh.repairs set status = 'cancelled', finished_at = now(), cancel_reason = ${reason} where id = ${r.id}`;
    const [u] = await tx`select * from wh.units where id = ${r.unit_id} for update`;
    const [manual] = await tx`select 1 from wh.unit_events where unit_id = ${u.id} and kind = 'condition'
      and id > (select min(id) from wh.unit_events where repair_id = ${r.id})`;
    const label = `\u0417\u0430\u044F\u0432\u043A\u0430 \u2116${r.number} \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430: ${reason}`;
    if (!manual && ACTIVE.includes(u.condition) && r.prev_condition && ACTIVE.includes(r.prev_condition))
      await setCondition(tx, ctx, u, r.id, r.prev_condition, label);
    else
      await unitEvent(tx, ctx, u.id, r.id, { kind: "repair", reason: label });
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "cancel", objectType: "repair", objectId: r.id, after: { reason } });
    return { id: r.id, status: "cancelled" };
  });
}
async function updateRepair(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  if (b?.due_on != null && !isDate(b.due_on))
    throw new HttpError(400, "bad_date", "\u0421\u0440\u043E\u043A: \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status))
      throw new HttpError(409, "bad_status", "\u0417\u0430\u044F\u0432\u043A\u0430 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const problem = b?.problem !== undefined ? text(b.problem, "problem", 2000, true) : r.problem;
    const who = b?.performer !== undefined ? await performerOf(tx, ctx, b) : { performer: r.performer, master_id: r.master_id, partner_id: r.partner_id };
    if (r.status === "in_work" && !who.performer)
      throw new HttpError(400, "no_performer", "\u0423 \u0437\u0430\u044F\u0432\u043A\u0438 \u0432 \u0440\u0430\u0431\u043E\u0442\u0435 \u0434\u043E\u043B\u0436\u0435\u043D \u0431\u044B\u0442\u044C \u0438\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C");
    await tx`update wh.repairs set problem = ${problem}, performer = ${who.performer}, master_id = ${who.master_id}, partner_id = ${who.partner_id},
      due_on = ${b?.due_on !== undefined ? b.due_on : day(r.due_on)} where id = ${r.id}`;
    return { id: r.id };
  });
}
async function listRepairs(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const status = q.get("status"), unitRef = q.get("unit"), kind = q.get("kind"), partner = q.get("partner_id");
  if (status && ![...OPEN, "done", "cancelled", "active"].includes(status))
    throw new HttpError(400, "bad_status", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0441\u0442\u0430\u0442\u0443\u0441");
  if (kind && !["repair", "maintenance"].includes(kind))
    throw new HttpError(400, "bad_kind", "\u0412\u0438\u0434: repair \u0438\u043B\u0438 maintenance");
  if (partner && !isUuid2(partner))
    throw new HttpError(400, "bad_partner", "\u041F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  let unitId = null;
  if (unitRef)
    unitId = (await unitFor(sql, ctx.tenantId, unitRef)).id;
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select r.id, r.number, r.kind, r.status, r.problem, r.performer, r.due_on, r.under_warranty, r.created_at, r.started_at, r.finished_at,
      r.labor_cost, r.result_condition, u.id as unit_id, u.inv_no, u.serial_no, u.condition, i.name, i.code,
      p.name as partner, us.name as master, mp.name as plan, ${costSql(sql)} as parts_cost,
      (r.due_on is not null and r.status in ('open','in_work') and r.due_on < (now() at time zone ${TZ})::date) as overdue
    from wh.repairs r join wh.units u on u.id = r.unit_id join core.items i on i.id = u.item_id
      left join core.partners p on p.id = r.partner_id left join core.users us on us.id = r.master_id left join wh.maint_plans mp on mp.id = r.plan_id
    where r.tenant_id = ${ctx.tenantId}
      and (${status}::text is null or (${status}::text = 'active' and r.status in ('open','in_work')) or r.status = ${status}::text)
      and (${kind}::text is null or r.kind = ${kind}::text)
      and (${unitId}::uuid is null or r.unit_id = ${unitId}::uuid)
      and (${partner}::uuid is null or r.partner_id = ${partner}::uuid)
    order by (r.status in ('open','in_work')) desc, r.number desc limit 500`;
  return rows.map((r) => ({
    id: r.id,
    number: Number(r.number),
    kind: r.kind,
    status: r.status,
    problem: r.problem,
    performer: r.performer,
    partner: r.partner,
    master: r.master,
    plan: r.plan,
    due_on: day(r.due_on),
    overdue: r.overdue,
    under_warranty: r.under_warranty,
    created_at: r.created_at,
    started_at: r.started_at,
    finished_at: r.finished_at,
    result_condition: r.result_condition,
    unit_id: r.unit_id,
    inv_no: r.inv_no,
    serial_no: r.serial_no,
    condition: r.condition,
    name: r.name,
    code: r.code,
    ...seeCost ? { labor_cost: Number(r.labor_cost), parts_cost: Number(r.parts_cost), total_cost: Number(r.labor_cost) + Number(r.parts_cost) } : {}
  }));
}
async function getRepair(sql, ctx, id) {
  requireRole(ctx, "cashier");
  if (!isUuid2(id))
    throw new HttpError(404, "not_found", "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [r] = await sql`
    select r.*, u.inv_no, u.serial_no, u.condition, u.meter as unit_meter, u.warranty_until, i.name, i.code, i.meter_unit,
      p.name as partner, us.name as master, cu.name as created_by_name, mp.name as plan, ${costSql(sql)} as parts_cost
    from wh.repairs r join wh.units u on u.id = r.unit_id join core.items i on i.id = u.item_id
      left join core.partners p on p.id = r.partner_id left join core.users us on us.id = r.master_id
      left join core.users cu on cu.id = r.created_by left join wh.maint_plans mp on mp.id = r.plan_id
    where r.tenant_id = ${ctx.tenantId} and r.id = ${id}`;
  if (!r)
    throw new HttpError(404, "not_found", "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const seeCost = canSeeCost(ctx);
  const parts = await sql`
    select d.id as doc_id, d.number as doc_number, d.status, w.name as warehouse, i.code, i.name, i.base_uom, l.qty_base,
      (select -sum(m.cost) from wh.moves m where m.doc_id = d.id and m.item_id = l.item_id and m.reverses is null) as cost
    from wh.repair_parts rp join wh.docs d on d.id = rp.doc_id join wh.doc_lines l on l.doc_id = d.id join core.items i on i.id = l.item_id
      left join wh.warehouses w on w.id = d.warehouse_from
    where rp.repair_id = ${r.id} order by d.number, l.line_no`;
  return {
    id: r.id,
    number: Number(r.number),
    kind: r.kind,
    status: r.status,
    problem: r.problem,
    photo: r.photo,
    performer: r.performer,
    master_id: r.master_id,
    master: r.master,
    partner_id: r.partner_id,
    partner: r.partner,
    plan_id: r.plan_id,
    plan: r.plan,
    due_on: day(r.due_on),
    under_warranty: r.under_warranty,
    created_at: r.created_at,
    created_by: r.created_by_name,
    started_at: r.started_at,
    finished_at: r.finished_at,
    result: r.result,
    result_condition: r.result_condition,
    meter: num(r.meter),
    cancel_reason: r.cancel_reason,
    unit: {
      id: r.unit_id,
      inv_no: r.inv_no,
      serial_no: r.serial_no,
      condition: r.condition,
      name: r.name,
      code: r.code,
      meter: num(r.unit_meter),
      meter_unit: r.meter_unit,
      warranty_until: day(r.warranty_until)
    },
    parts: parts.map((p) => ({
      doc_id: p.doc_id,
      doc_number: Number(p.doc_number),
      status: p.status,
      warehouse: p.warehouse,
      code: p.code,
      name: p.name,
      unit: p.base_uom,
      qty: p.qty_base,
      ...seeCost ? { cost: p.status === "posted" ? Number(p.cost ?? 0) : 0 } : {}
    })),
    ...seeCost ? { labor_cost: Number(r.labor_cost), parts_cost: Number(r.parts_cost), total_cost: Number(r.labor_cost) + Number(r.parts_cost) } : {}
  };
}
async function repairStats(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const from = q.get("from"), to = q.get("to");
  if (from && Number.isNaN(Date.parse(from)) || to && Number.isNaN(Date.parse(to)))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043F\u0435\u0440\u0438\u043E\u0434");
  const rows = await sql`
    select i.id, i.code, i.name,
      (select count(*) from wh.units x where x.item_id = i.id and x.condition = any(${ACTIVE})) as units,
      count(*) filter (where r.kind = 'repair') as repairs,
      count(*) filter (where r.kind = 'maintenance') as maintenance,
      count(distinct r.unit_id) filter (where r.kind = 'repair') as units_repaired,
      avg(extract(epoch from (r.finished_at - r.created_at)) / 86400) filter (where r.kind = 'repair') as avg_days,
      sum(r.labor_cost) as labor, sum(${costSql(sql)}) as parts,
      count(*) filter (where r.result_condition = 'broken') as unrepairable
    from wh.repairs r join wh.units u on u.id = r.unit_id join core.items i on i.id = u.item_id
    where r.tenant_id = ${ctx.tenantId} and r.status = 'done'
      and (${from}::timestamptz is null or r.finished_at >= ${from}::timestamptz)
      and (${to}::timestamptz is null or r.finished_at <= ${to}::timestamptz)
    group by i.id, i.code, i.name order by count(*) filter (where r.kind = 'repair') desc, i.name`;
  return rows.map((r) => ({
    item_id: r.id,
    code: r.code,
    name: r.name,
    units: Number(r.units),
    repairs: Number(r.repairs),
    maintenance: Number(r.maintenance),
    units_repaired: Number(r.units_repaired),
    avg_days: r.avg_days == null ? null : Math.round(Number(r.avg_days) * 10) / 10,
    unrepairable: Number(r.unrepairable),
    labor_cost: Number(r.labor ?? 0),
    parts_cost: Number(r.parts ?? 0),
    total_cost: Number(r.labor ?? 0) + Number(r.parts ?? 0)
  }));
}
function planFields(b, partial) {
  const out = {};
  if (!partial || b?.name !== undefined)
    out.name = text(b?.name, "name", 200, true);
  for (const k of ["every_days", "warn_days"])
    if (b?.[k] !== undefined) {
      if (b[k] !== null && (!Number.isSafeInteger(b[k]) || b[k] < (k === "warn_days" ? 0 : 1) || b[k] > 3650))
        throw new HttpError(400, "bad_" + k, k === "every_days" ? "\u0418\u043D\u0442\u0435\u0440\u0432\u0430\u043B \u0432 \u0434\u043D\u044F\u0445: \u043E\u0442 1 \u0434\u043E 3650" : "\u041F\u0440\u0435\u0434\u0443\u043F\u0440\u0435\u0434\u0438\u0442\u044C \u0437\u0430: \u043E\u0442 0 \u0434\u043E 365 \u0434\u043D\u0435\u0439");
      if (k === "warn_days" && b[k] === null)
        throw new HttpError(400, "bad_warn_days", "\u041F\u0440\u0435\u0434\u0443\u043F\u0440\u0435\u0434\u0438\u0442\u044C \u0437\u0430: \u043E\u0442 0 \u0434\u043E 365 \u0434\u043D\u0435\u0439");
      out[k] = b[k];
    }
  if (b?.every_meter !== undefined)
    out.every_meter = b.every_meter === null ? null : meterOf(b.every_meter);
  if (out.every_meter !== undefined && out.every_meter !== null && Number(out.every_meter) <= 0)
    throw new HttpError(400, "bad_meter", "\u0418\u043D\u0442\u0435\u0440\u0432\u0430\u043B \u043F\u043E \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0443 \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  if (b?.active !== undefined) {
    if (typeof b.active !== "boolean")
      throw new HttpError(400, "bad_active", "active: \u0434\u0430 \u0438\u043B\u0438 \u043D\u0435\u0442");
    out.active = b.active;
  }
  return out;
}
async function createPlan(sql, ctx, b) {
  requireRole(ctx, "manager");
  const f = planFields(b, false);
  if (f.every_days == null && f.every_meter == null)
    throw new HttpError(400, "no_interval", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0438\u043D\u0442\u0435\u0440\u0432\u0430\u043B: \u0434\u043D\u0438 \u0438\u043B\u0438 \u043F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0430");
  return inTx(sql, async (tx) => {
    const ref = b?.item;
    const [it] = isUuid2(ref) ? await tx`select id, track_units from core.items where tenant_id = ${ctx.tenantId} and id = ${ref}` : await tx`select id, track_units from core.items where tenant_id = ${ctx.tenantId} and code = ${String(ref ?? "")}`;
    if (!it)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    if (!it.track_units)
      throw new HttpError(400, "not_unit_item", "\u0413\u0440\u0430\u0444\u0438\u043A \u0422\u041E \u0441\u0442\u0430\u0432\u0438\u0442\u0441\u044F \u043D\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0443 \u0441 \u0443\u0447\u0451\u0442\u043E\u043C \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C");
    if (b?.meter_unit !== undefined) {
      if (b.meter_unit !== null && !["h", "km", "cycles"].includes(b.meter_unit))
        throw new HttpError(400, "bad_meter_unit", "\u0421\u0447\u0451\u0442\u0447\u0438\u043A: \u043C\u043E\u0442\u043E\u0447\u0430\u0441\u044B, \u043A\u043C \u0438\u043B\u0438 \u0446\u0438\u043A\u043B\u044B");
      await tx`update core.items set meter_unit = ${b.meter_unit} where id = ${it.id}`;
    }
    const [p] = await tx`insert into wh.maint_plans (tenant_id, item_id, name, every_days, every_meter, warn_days)
      values (${ctx.tenantId}, ${it.id}, ${f.name}, ${f.every_days ?? null}, ${f.every_meter ?? null}, ${f.warn_days ?? 7}) returning id`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "maint_plan", objectId: p.id, after: { ...f, item_id: it.id } });
    return { id: p.id };
  });
}
async function updatePlan(sql, ctx, id, b) {
  requireRole(ctx, "manager");
  if (!isUuid2(id))
    throw new HttpError(404, "not_found", "\u0413\u0440\u0430\u0444\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const f = planFields(b, true);
  return inTx(sql, async (tx) => {
    const [p] = await tx`select * from wh.maint_plans where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!p)
      throw new HttpError(404, "not_found", "\u0413\u0440\u0430\u0444\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const n = {
      name: f.name ?? p.name,
      every_days: "every_days" in f ? f.every_days : p.every_days,
      every_meter: "every_meter" in f ? f.every_meter : p.every_meter,
      warn_days: f.warn_days ?? p.warn_days,
      active: f.active ?? p.active
    };
    if (n.every_days == null && n.every_meter == null)
      throw new HttpError(400, "no_interval", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0438\u043D\u0442\u0435\u0440\u0432\u0430\u043B: \u0434\u043D\u0438 \u0438\u043B\u0438 \u043F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0430");
    await tx`update wh.maint_plans set name = ${n.name}, every_days = ${n.every_days}, every_meter = ${n.every_meter}, warn_days = ${n.warn_days},
      active = ${n.active} where id = ${p.id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "update",
      objectType: "maint_plan",
      objectId: p.id,
      before: { name: p.name, every_days: p.every_days, every_meter: p.every_meter, active: p.active },
      after: n
    });
    return { id: p.id };
  });
}
async function listPlans(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const item = q.get("item");
  const rows = await sql`select p.id, p.name, p.every_days, p.every_meter, p.warn_days, p.active, p.item_id, i.code, i.name as item_name, i.meter_unit,
      (select count(*) from wh.units u where u.item_id = p.item_id and u.condition = any(${ACTIVE})) as units
    from wh.maint_plans p join core.items i on i.id = p.item_id
    where p.tenant_id = ${ctx.tenantId} and (${item}::text is null or i.code = ${item}::text or i.id::text = ${item}::text)
    order by p.active desc, i.name, p.name`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    every_days: r.every_days,
    every_meter: num(r.every_meter),
    warn_days: r.warn_days,
    active: r.active,
    item_id: r.item_id,
    code: r.code,
    item_name: r.item_name,
    meter_unit: r.meter_unit,
    units: Number(r.units)
  }));
}
async function maintenanceDue(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id"), only = q.get("all") === "1" ? null : "due";
  if (wid && !isUuid2(wid))
    throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const rows = await sql`
    with base as (
      select p.id as plan_id, p.name as plan, p.every_days, p.every_meter, p.warn_days, u.id as unit_id, u.inv_no, u.serial_no, u.condition, u.meter,
        u.warehouse_id, w.name as warehouse, i.name, i.code, i.meter_unit,
        last.finished_at as last_at, last.meter as last_meter, u.created_at,
        (select r.id from wh.repairs r where r.unit_id = u.id and r.plan_id = p.id and r.status in ('open','in_work')) as open_repair,
        (select r.number from wh.repairs r where r.unit_id = u.id and r.plan_id = p.id and r.status in ('open','in_work')) as open_number
      from wh.maint_plans p join wh.units u on u.item_id = p.item_id join core.items i on i.id = u.item_id
        left join wh.warehouses w on w.id = u.warehouse_id
        left join lateral (select r.finished_at, r.meter from wh.repairs r where r.unit_id = u.id and r.plan_id = p.id and r.status = 'done'
                           order by r.finished_at desc limit 1) last on true
      where p.tenant_id = ${ctx.tenantId} and p.active and u.condition = any(${ACTIVE}) and u.condition <> 'broken'
        and (${wid}::uuid is null or u.warehouse_id = ${wid}::uuid)
    ), calc as (
      select b.*,
        case when b.every_days is null then null
             else ((coalesce(b.last_at, b.created_at) at time zone ${TZ})::date + b.every_days) end as due_date,
        case when b.every_meter is null then null else coalesce(b.last_meter, 0) + b.every_meter end as due_meter
      from base b
    )
    select c.*, (now() at time zone ${TZ})::date as today,
      case when c.open_repair is not null then 'in_work'
           when (c.due_date is not null and c.due_date < (now() at time zone ${TZ})::date)
             or (c.due_meter is not null and c.meter is not null and c.meter >= c.due_meter) then 'overdue'
           when (c.due_date is not null and c.due_date - c.warn_days <= (now() at time zone ${TZ})::date)
             or (c.due_meter is not null and c.meter is not null and c.meter >= c.due_meter - c.every_meter * 0.1) then 'soon'
           else 'ok' end as state
    from calc c order by c.due_date nulls last, c.inv_no`;
  const order = { overdue: 0, soon: 1, in_work: 2, ok: 3 };
  return rows.filter((r) => !only || r.state !== "ok").sort((a, b) => order[a.state] - order[b.state]).map((r) => ({
    plan_id: r.plan_id,
    plan: r.plan,
    unit_id: r.unit_id,
    inv_no: r.inv_no,
    serial_no: r.serial_no,
    condition: r.condition,
    name: r.name,
    code: r.code,
    warehouse: r.warehouse,
    state: r.state,
    due_date: day(r.due_date),
    due_meter: num(r.due_meter),
    meter: num(r.meter),
    meter_unit: r.meter_unit,
    last_done: r.last_at,
    open_repair_id: r.open_repair,
    open_repair_number: r.open_number == null ? null : Number(r.open_number)
  }));
}
async function setMeter(sql, ctx, ref, b) {
  requireRole(ctx, "storekeeper");
  const v = meterOf(b?.value);
  if (v === null)
    throw new HttpError(400, "bad_meter", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0430");
  return inTx(sql, async (tx) => {
    const u = await unitFor(tx, ctx.tenantId, ref, true);
    if (!ACTIVE.includes(u.condition))
      throw new HttpError(409, "unit_gone", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u0441\u043F\u0438\u0441\u0430\u043D\u0430 \u0438\u043B\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430");
    if (u.meter !== null && Number(v) < Number(u.meter))
      throw new HttpError(400, "meter_back", `\u041F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043F\u0440\u0435\u0436\u043D\u0435\u0433\u043E (${Number(u.meter)})`);
    await tx`update wh.units set meter = ${v} where id = ${u.id}`;
    await tx`insert into wh.unit_events (tenant_id, unit_id, kind, reason, user_id)
      values (${ctx.tenantId}, ${u.id}, 'meter', ${"\u0421\u0447\u0451\u0442\u0447\u0438\u043A: " + (u.meter === null ? "" : Number(u.meter) + " \u2192 ") + Number(v)}, ${ctx.userId})`;
    return { id: u.id, meter: Number(v) };
  });
}
async function dashboardCounts(sql, ctx, wid) {
  const [t] = await sql`select
      (select count(*) from wh.repairs r join wh.units u on u.id = r.unit_id where r.tenant_id = ${ctx.tenantId} and r.status in ('open','in_work')
         and (${wid}::uuid is null or u.warehouse_id = ${wid}::uuid)) as open_repairs,
      (select count(*) from wh.repairs r join wh.units u on u.id = r.unit_id where r.tenant_id = ${ctx.tenantId} and r.status in ('open','in_work')
         and r.due_on < (now() at time zone ${TZ})::date and (${wid}::uuid is null or u.warehouse_id = ${wid}::uuid)) as late_repairs`;
  const due = await maintenanceDue(sql, ctx, new URLSearchParams(wid ? { warehouse_id: wid } : {}));
  return { open_repairs: Number(t.open_repairs), late_repairs: Number(t.late_repairs), maint_overdue: due.filter((d) => d.state === "overdue").length };
}
var TZ, isUuid2 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s), isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)), PHOTO, OPEN, RESULT, METER, day = (d) => d instanceof Date ? d.toISOString().slice(0, 10) : d ?? null, num = (v) => v == null ? null : Number(v), costSql = (sql) => sql`coalesce((select -sum(m.cost) from wh.repair_parts p join wh.docs d on d.id = p.doc_id join wh.moves m on m.doc_id = d.id
      where p.repair_id = r.id and d.status = 'posted' and m.reverses is null), 0)`;
var init_repairs = __esm(() => {
  init_db();
  init_auth();
  init_qty();
  init_docs();
  init_units();
  TZ = process.env.ERP_TZ ?? "Asia/Baku";
  PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  OPEN = ["open", "in_work"];
  RESULT = ["new", "used", "broken"];
  METER = /^\d{1,12}(\.\d)?$/;
});

// src/wh/issues.ts
function photoOf2(p) {
  if (p === undefined || p === null)
    return null;
  if (typeof p !== "string" || p.length > 400000 || !PHOTO2.test(p))
    throw new HttpError(400, "bad_photo", "\u0424\u043E\u0442\u043E: JPEG, PNG \u0438\u043B\u0438 WebP \u0434\u043E 300 \u041A\u0411");
  return p;
}
function note(v, max = 1000) {
  if (v === undefined || v === null || v === "")
    return null;
  if (typeof v !== "string" || v.length > max)
    throw new HttpError(400, "bad_note", `\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439: \u0442\u0435\u043A\u0441\u0442 \u0434\u043E ${max} \u0437\u043D\u0430\u043A\u043E\u0432`);
  return v.trim() || null;
}
async function listSites(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const all = q.get("all") === "1";
  const rows = await sql`select s.id, s.name, s.address, s.active, s.partner_id, p.name as partner,
      (select count(*) from wh.issue_lines l join wh.issues i on i.id = l.issue_id where i.site_id = s.id and l.closed_at is null) as on_site
    from wh.sites s left join core.partners p on p.id = s.partner_id
    where s.tenant_id = ${ctx.tenantId} and (${all} or s.active) order by s.active desc, s.name`;
  return rows.map((r) => ({ ...r, on_site: Number(r.on_site) }));
}
async function createSite(sql, ctx, b) {
  requireRole(ctx, "storekeeper");
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 200)
    throw new HttpError(400, "no_name", "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u043E\u0431\u044A\u0435\u043A\u0442\u0430: \u043E\u0442 1 \u0434\u043E 200 \u0437\u043D\u0430\u043A\u043E\u0432");
  return inTx(sql, async (tx) => {
    if (b?.partner_id != null) {
      if (!isUuid3(b.partner_id))
        throw new HttpError(400, "bad_partner", "\u041A\u043B\u0438\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
      const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
      if (!p)
        throw new HttpError(400, "bad_partner", "\u041A\u043B\u0438\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    }
    const [dup] = await tx`select id from wh.sites where tenant_id = ${ctx.tenantId} and lower(name) = lower(${name})`;
    if (dup)
      throw new HttpError(409, "duplicate_site", "\u041E\u0431\u044A\u0435\u043A\u0442 \u0441 \u0442\u0430\u043A\u0438\u043C \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    const [s] = await tx`insert into wh.sites (tenant_id, name, address, partner_id) values (${ctx.tenantId}, ${name}, ${note(b?.address, 300)}, ${b?.partner_id ?? null}) returning id`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "site", objectId: s.id, after: { name } });
    return { id: s.id };
  });
}
async function updateSite(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  if (!isUuid3(id))
    throw new HttpError(404, "not_found", "\u041E\u0431\u044A\u0435\u043A\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return inTx(sql, async (tx) => {
    const [s] = await tx`select * from wh.sites where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!s)
      throw new HttpError(404, "not_found", "\u041E\u0431\u044A\u0435\u043A\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const name = b?.name !== undefined ? typeof b.name === "string" ? b.name.trim() : "" : s.name;
    if (!name || name.length > 200)
      throw new HttpError(400, "no_name", "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u043E\u0431\u044A\u0435\u043A\u0442\u0430: \u043E\u0442 1 \u0434\u043E 200 \u0437\u043D\u0430\u043A\u043E\u0432");
    if (name.toLowerCase() !== s.name.toLowerCase()) {
      const [dup] = await tx`select id from wh.sites where tenant_id = ${ctx.tenantId} and lower(name) = lower(${name}) and id <> ${s.id}`;
      if (dup)
        throw new HttpError(409, "duplicate_site", "\u041E\u0431\u044A\u0435\u043A\u0442 \u0441 \u0442\u0430\u043A\u0438\u043C \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    }
    if (b?.active !== undefined && typeof b.active !== "boolean")
      throw new HttpError(400, "bad_active", "active: \u0434\u0430 \u0438\u043B\u0438 \u043D\u0435\u0442");
    if (b?.active === false) {
      const [n] = await tx`select count(*)::int as n from wh.issue_lines l join wh.issues i on i.id = l.issue_id where i.site_id = ${s.id} and l.closed_at is null`;
      if (n.n)
        throw new HttpError(409, "site_busy", `\u041D\u0430 \u043E\u0431\u044A\u0435\u043A\u0442\u0435 \u0435\u0449\u0451 ${n.n} \u0435\u0434. \u0442\u0435\u0445\u043D\u0438\u043A\u0438: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u0440\u0438\u043C\u0438\u0442\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442`);
    }
    await tx`update wh.sites set name = ${name}, address = ${b?.address !== undefined ? note(b.address, 300) : s.address},
      active = ${b?.active ?? s.active} where id = ${s.id}`;
    return { id: s.id };
  });
}
async function nextNumber2(tx, tenantId) {
  const [c] = await tx`insert into core.counters (tenant_id, key, value) values (${tenantId}, 'issue', 1)
    on conflict (tenant_id, key) do update set value = core.counters.value + 1 returning value`;
  return Number(c.value);
}
async function holderOf(tx, ctx, b) {
  let user = null, site = null;
  if (b?.user_id != null) {
    if (!isUuid3(b.user_id))
      throw new HttpError(400, "bad_user", "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    [user] = await tx`select id, name, role from core.users where tenant_id = ${ctx.tenantId} and id = ${b.user_id}`;
    if (!user || user.role === "device")
      throw new HttpError(400, "bad_user", "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  }
  if (b?.site_id != null) {
    if (!isUuid3(b.site_id))
      throw new HttpError(400, "bad_site", "\u041E\u0431\u044A\u0435\u043A\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    [site] = await tx`select id, name, active from wh.sites where tenant_id = ${ctx.tenantId} and id = ${b.site_id}`;
    if (!site)
      throw new HttpError(400, "bad_site", "\u041E\u0431\u044A\u0435\u043A\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    if (!site.active)
      throw new HttpError(409, "site_off", "\u041E\u0431\u044A\u0435\u043A\u0442 \u0437\u0430\u043A\u0440\u044B\u0442");
  }
  if (!user && !site)
    throw new HttpError(400, "no_holder", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435, \u043A\u043E\u043C\u0443 \u0432\u044B\u0434\u0430\u0442\u044C: \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430 \u0438\u043B\u0438 \u043E\u0431\u044A\u0435\u043A\u0442");
  if (b?.due_back != null && !isDate2(b.due_back))
    throw new HttpError(400, "bad_date", "\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E: \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
  return { user, site, label: [user?.name, site && "\u043E\u0431\u044A\u0435\u043A\u0442 " + site.name].filter(Boolean).join(", ") };
}
async function lockUnits(tx, ctx, refs) {
  if (!Array.isArray(refs) || !refs.length)
    throw new HttpError(400, "no_units", "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0443 \u043F\u043E \u043D\u043E\u043C\u0435\u0440\u0430\u043C");
  if (refs.length > 200)
    throw new HttpError(400, "too_many_units", "\u0411\u043E\u043B\u044C\u0448\u0435 200 \u0435\u0434\u0438\u043D\u0438\u0446 \u0437\u0430 \u0440\u0430\u0437");
  const out = [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref)
      throw new HttpError(400, "unknown_unit", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    const [u] = isUuid3(ref) ? await tx`select u.*, i.name from wh.units u join core.items i on i.id = u.item_id where u.tenant_id = ${ctx.tenantId} and u.id = ${ref} for update of u` : await tx`select u.*, i.name from wh.units u join core.items i on i.id = u.item_id where u.tenant_id = ${ctx.tenantId} and u.inv_no = ${ref} for update of u`;
    if (!u || u.condition === "voided")
      throw new HttpError(400, "unknown_unit", `\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430: ${ref}`);
    if (out.some((x) => x.id === u.id))
      throw new HttpError(400, "duplicate_unit", `${u.inv_no} \u0432\u044B\u0431\u0440\u0430\u043D\u0430 \u0434\u0432\u0430\u0436\u0434\u044B`);
    out.push(u);
  }
  return out;
}
async function event(tx, ctx, unitId, issueId, kind, reason, e = {}) {
  await tx`insert into wh.unit_events (tenant_id, unit_id, kind, from_condition, to_condition, reason, photo, user_id, issue_id)
    values (${ctx.tenantId}, ${unitId}, ${kind}, ${e.from ?? null}, ${e.to ?? null}, ${reason}, ${e.photo ?? null}, ${ctx.userId}, ${issueId})`;
}
async function openIssueTx(tx, ctx, b, fromIssueId = null, units) {
  const who = await holderOf(tx, ctx, b);
  const list = units ?? await lockUnits(tx, ctx, b?.units);
  for (const u of list) {
    if (!["new", "used"].includes(u.condition))
      throw new HttpError(409, "unit_not_ready", `${u.inv_no}: \u0432 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0438 \xAB${u.condition === "needs_repair" ? "\u0442\u0440\u0435\u0431\u0443\u0435\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0430" : u.condition === "in_repair" ? "\u0432 \u0440\u0435\u043C\u043E\u043D\u0442\u0435" : u.condition === "broken" ? "\u043D\u0435\u0440\u0430\u0431\u043E\u0447\u0435\u0435" : "\u0441\u043F\u0438\u0441\u0430\u043D\u043E"}\xBB \u0432\u044B\u0434\u0430\u0432\u0430\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F`);
    if (!fromIssueId) {
      const [busy] = await tx`select i.number from wh.issue_lines l join wh.issues i on i.id = l.issue_id where l.unit_id = ${u.id} and l.closed_at is null`;
      if (busy)
        throw new HttpError(409, "unit_issued", `${u.inv_no} \u0443\u0436\u0435 \u0432\u044B\u0434\u0430\u043D\u0430 (\u0432\u044B\u0434\u0430\u0447\u0430 \u2116${busy.number})`);
    }
    const [rep] = await tx`select number from wh.repairs where unit_id = ${u.id} and status in ('open','in_work')`;
    if (rep)
      throw new HttpError(409, "repair_open", `${u.inv_no}: \u043E\u0442\u043A\u0440\u044B\u0442\u0430 \u0437\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442 \u2116${rep.number}`);
    if (!u.warehouse_id)
      throw new HttpError(409, "unit_elsewhere", `${u.inv_no} \u043D\u0435 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435`);
    const [w] = await tx`select kind from wh.warehouses where id = ${u.warehouse_id}`;
    if (w.kind === "transit")
      throw new HttpError(409, "unit_elsewhere", `${u.inv_no} \u0432 \u043F\u0443\u0442\u0438: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u0440\u0438\u043C\u0438\u0442\u0435 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435`);
  }
  const number = await nextNumber2(tx, ctx.tenantId);
  const [i] = await tx`insert into wh.issues (tenant_id, number, user_id, site_id, due_back, note, from_issue_id, issued_by)
    values (${ctx.tenantId}, ${number}, ${who.user?.id ?? null}, ${who.site?.id ?? null}, ${b?.due_back ?? null}, ${note(b?.note)}, ${fromIssueId}, ${ctx.userId})
    returning id`;
  for (const u of list) {
    await tx`insert into wh.issue_lines (issue_id, unit_id, warehouse_id) values (${i.id}, ${u.id}, ${u.warehouse_id})`;
    await event(tx, ctx, u.id, i.id, "issued", `\u0412\u044B\u0434\u0430\u0447\u0430 \u2116${number}: ${who.label}` + (b?.due_back ? `, \u0432\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E ${b.due_back}` : ""));
  }
  await audit(tx, {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    module: "wh",
    action: "create",
    objectType: "issue",
    objectId: i.id,
    after: { number, user_id: who.user?.id ?? null, site_id: who.site?.id ?? null, units: list.map((u) => u.inv_no), from_issue_id: fromIssueId }
  });
  return { id: i.id, number, units: list.length };
}
async function createIssue(sql, ctx, b) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, (tx) => openIssueTx(tx, ctx, b));
}
async function lockIssue(tx, ctx, id) {
  if (!isUuid3(id))
    throw new HttpError(404, "not_found", "\u0412\u044B\u0434\u0430\u0447\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [i] = await tx`select * from wh.issues where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
  if (!i)
    throw new HttpError(404, "not_found", "\u0412\u044B\u0434\u0430\u0447\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return i;
}
async function openLines(tx, issue, refs) {
  const lines = await tx`select l.*, u.inv_no, u.condition, u.item_id from wh.issue_lines l join wh.units u on u.id = l.unit_id
    where l.issue_id = ${issue.id} and l.closed_at is null order by u.inv_no for update of l`;
  if (refs === undefined || refs === null)
    return lines;
  if (!Array.isArray(refs) || !refs.length)
    throw new HttpError(400, "no_units", "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0443");
  const out = [];
  for (const r of refs) {
    const ref = typeof r === "object" && r !== null ? r.unit : r;
    const l = lines.find((x) => x.unit_id === ref || x.inv_no === ref);
    if (!l)
      throw new HttpError(400, "not_in_issue", `${String(ref)}: \u043D\u0435\u0442 \u0441\u0440\u0435\u0434\u0438 \u043D\u0435\u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0451\u043D\u043D\u043E\u0433\u043E \u043F\u043E \u044D\u0442\u043E\u0439 \u0432\u044B\u0434\u0430\u0447\u0435`);
    if (out.includes(l))
      throw new HttpError(400, "duplicate_unit", `${l.inv_no} \u0432\u044B\u0431\u0440\u0430\u043D\u0430 \u0434\u0432\u0430\u0436\u0434\u044B`);
    out.push(l);
  }
  return out;
}
async function closeIfDone(tx, issueId) {
  const [n] = await tx`select count(*)::int as n from wh.issue_lines where issue_id = ${issueId} and closed_at is null`;
  if (!n.n)
    await tx`update wh.issues set status = 'closed', closed_at = now() where id = ${issueId}`;
}
async function returnUnits(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  if (!Array.isArray(b?.lines) || !b.lines.length)
    throw new HttpError(400, "no_units", "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435, \u0447\u0442\u043E \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0430\u0435\u0442\u0441\u044F");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.status !== "open")
      throw new HttpError(409, "issue_closed", "\u041F\u043E \u044D\u0442\u043E\u0439 \u0432\u044B\u0434\u0430\u0447\u0435 \u0432\u0441\u0451 \u0443\u0436\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u043E");
    const lines = await openLines(tx, i, b.lines);
    const repairs = [];
    for (let k = 0;k < lines.length; k++) {
      const l = lines[k], spec = b.lines[k] ?? {};
      const cond = typeof spec === "object" && spec?.condition || null;
      if (cond !== null && !BACK.includes(cond))
        throw new HttpError(400, "bad_condition", "\u041F\u043E\u0441\u043B\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430: \u043D\u043E\u0432\u043E\u0435, \u0431/\u0443, \u0442\u0440\u0435\u0431\u0443\u0435\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0430 \u0438\u043B\u0438 \u043D\u0435\u0440\u0430\u0431\u043E\u0447\u0435\u0435");
      const comment = note(typeof spec === "object" ? spec?.note : null, 1000), photo = photoOf2(typeof spec === "object" ? spec?.photo : null);
      if ((cond === "needs_repair" || cond === "broken") && !comment)
        throw new HttpError(400, "no_note", `${l.inv_no}: \u043E\u043F\u0438\u0448\u0438\u0442\u0435, \u0447\u0442\u043E \u0441 \u043D\u0435\u0439 \u043D\u0435 \u0442\u0430\u043A`);
      const [u] = await tx`select * from wh.units where id = ${l.unit_id} for update`;
      const to = cond ?? u.condition;
      let repairId = null;
      if (to !== u.condition && ["new", "used", "needs_repair", "in_repair", "broken"].includes(u.condition)) {
        await tx`update wh.units set condition = ${to} where id = ${u.id}`;
      }
      await event(tx, ctx, u.id, i.id, "back", `\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E \u0432\u044B\u0434\u0430\u0447\u0435 \u2116${i.number}` + (comment ? ": " + comment : ""), { from: to !== u.condition ? u.condition : null, to: to !== u.condition ? to : null, photo });
      if (to === "needs_repair" || to === "broken") {
        const [open] = await tx`select id from wh.repairs where unit_id = ${u.id} and status in ('open','in_work')`;
        if (!open) {
          const r = await createRepairTx(tx, ctx, { unit: u.id, problem: `\u041F\u043E\u0441\u043B\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430 \u043F\u043E \u0432\u044B\u0434\u0430\u0447\u0435 \u2116${i.number}: ${comment}`, photo });
          repairs.push({ inv_no: u.inv_no, number: r.number, id: r.id });
          repairId = r.id;
        }
      }
      await tx`update wh.issue_lines set closed_at = now(), close_kind = 'returned', return_condition = ${to}, return_note = ${comment},
        return_photo = ${photo}, closed_by = ${ctx.userId}, repair_id = ${repairId} where id = ${l.id}`;
    }
    await closeIfDone(tx, i.id);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "return",
      objectType: "issue",
      objectId: i.id,
      after: { units: lines.map((l) => l.inv_no), repairs: repairs.map((r) => r.number) }
    });
    return { id: i.id, returned: lines.length, repairs };
  });
}
async function transferIssue(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.status !== "open")
      throw new HttpError(409, "issue_closed", "\u041F\u043E \u044D\u0442\u043E\u0439 \u0432\u044B\u0434\u0430\u0447\u0435 \u0432\u0441\u0451 \u0443\u0436\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u043E");
    const lines = await openLines(tx, i, b?.units);
    if ((b?.user_id ?? null) === i.user_id && (b?.site_id ?? null) === i.site_id)
      throw new HttpError(400, "same_holder", "\u0422\u0435\u0445\u043D\u0438\u043A\u0430 \u0443\u0436\u0435 \u0443 \u044D\u0442\u043E\u0433\u043E \u0434\u0435\u0440\u0436\u0430\u0442\u0435\u043B\u044F");
    for (const l of lines)
      await tx`update wh.issue_lines set closed_at = now(), close_kind = 'transferred', closed_by = ${ctx.userId} where id = ${l.id}`;
    const units = [];
    for (const l of lines) {
      const [u] = await tx`select u.*, i.name from wh.units u join core.items i on i.id = u.item_id where u.id = ${l.unit_id} for update of u`;
      units.push(u);
    }
    const n = await openIssueTx(tx, ctx, { user_id: b?.user_id, site_id: b?.site_id, due_back: b?.due_back !== undefined ? b.due_back : day2(i.due_back), note: b?.note }, i.id, units);
    await closeIfDone(tx, i.id);
    return n;
  });
}
async function markLost(sql, ctx, id, b) {
  requireRole(ctx, "manager");
  const comment = note(b?.note);
  if (!comment)
    throw new HttpError(400, "no_note", "\u041E\u043F\u0438\u0448\u0438\u0442\u0435, \u0447\u0442\u043E \u0441\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.status !== "open")
      throw new HttpError(409, "issue_closed", "\u041F\u043E \u044D\u0442\u043E\u0439 \u0432\u044B\u0434\u0430\u0447\u0435 \u0432\u0441\u0451 \u0443\u0436\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u043E");
    const lines = await openLines(tx, i, b?.units);
    for (const l of lines) {
      await tx`update wh.issue_lines set closed_at = now(), close_kind = 'lost', return_note = ${comment}, closed_by = ${ctx.userId} where id = ${l.id}`;
      await event(tx, ctx, l.unit_id, i.id, "lost", `\u0423\u0442\u0435\u0440\u044F\u043D\u0430 \u043F\u043E \u0432\u044B\u0434\u0430\u0447\u0435 \u2116${i.number}: ${comment}`);
    }
    await closeIfDone(tx, i.id);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "lost",
      objectType: "issue",
      objectId: i.id,
      after: { units: lines.map((l) => l.inv_no), note: comment }
    });
    return { id: i.id, lost: lines.map((l) => l.inv_no) };
  });
}
async function ackIssue(sql, ctx, id) {
  requireRole(ctx, "cashier");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.user_id !== ctx.userId)
      throw new HttpError(403, "not_yours", "\u041F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044C \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435 \u043C\u043E\u0436\u0435\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0442\u043E\u0442, \u043A\u043E\u043C\u0443 \u0432\u044B\u0434\u0430\u043D\u043E");
    if (i.ack_at)
      return { id: i.id, ack_at: i.ack_at, already: true };
    const [r] = await tx`update wh.issues set ack_at = now() where id = ${i.id} returning ack_at`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "ack", objectType: "issue", objectId: i.id, after: { number: Number(i.number) } });
    return { id: i.id, ack_at: r.ack_at };
  });
}
async function onHand(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const mine = q.get("mine") === "1" || RANK[ctx.role] < RANK.storekeeper;
  const uid = mine ? ctx.userId : q.get("user_id"), sid = q.get("site_id"), overdue = q.get("overdue") === "1";
  if (uid && !isUuid3(uid) || sid && !isUuid3(sid))
    throw new HttpError(400, "bad_filter", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0444\u0438\u043B\u044C\u0442\u0440");
  const term = (q.get("q") ?? "").trim().slice(0, 100), like = "%" + term.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select i.id as issue_id, i.number, i.issued_at, i.due_back, i.ack_at, i.user_id, us.name as user_name, i.site_id, s.name as site,
      u.id as unit_id, u.inv_no, u.serial_no, u.condition, u.cost, it.name, it.code, w.name as warehouse, ${overdueSql(sql)} as overdue
    from wh.issue_lines l join wh.issues i on i.id = l.issue_id join wh.units u on u.id = l.unit_id join core.items it on it.id = u.item_id
      left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id left join wh.warehouses w on w.id = l.warehouse_id
    where i.tenant_id = ${ctx.tenantId} and l.closed_at is null
      and (${uid}::uuid is null or i.user_id = ${uid}::uuid) and (${sid}::uuid is null or i.site_id = ${sid}::uuid)
      and (not ${overdue} or ${overdueSql(sql)})
      and (${term} = '' or u.inv_no ilike ${like} or u.serial_no ilike ${like} or it.name ilike ${like})
    order by ${overdueSql(sql)} desc, i.due_back nulls last, i.number, u.inv_no limit 2000`;
  return rows.map((r) => ({
    issue_id: r.issue_id,
    number: Number(r.number),
    issued_at: r.issued_at,
    due_back: day2(r.due_back),
    ack_at: r.ack_at,
    overdue: r.overdue,
    user_id: r.user_id,
    user: r.user_name,
    site_id: r.site_id,
    site: r.site,
    unit_id: r.unit_id,
    inv_no: r.inv_no,
    serial_no: r.serial_no,
    condition: r.condition,
    name: r.name,
    code: r.code,
    warehouse: r.warehouse,
    ...seeCost ? { cost: r.cost == null ? null : Number(r.cost) } : {}
  }));
}
async function holders(sql, ctx) {
  requireRole(ctx, "storekeeper");
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select coalesce(i.user_id::text, '') as user_id, us.name as user_name, us.role, coalesce(i.site_id::text, '') as site_id, s.name as site,
      count(*) as units, count(*) filter (where ${overdueSql(sql)}) as overdue, count(*) filter (where i.user_id is not null and i.ack_at is null) as not_ack,
      coalesce(sum(u.cost), 0) as cost, min(i.issued_at) as since
    from wh.issue_lines l join wh.issues i on i.id = l.issue_id join wh.units u on u.id = l.unit_id
      left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id
    where i.tenant_id = ${ctx.tenantId} and l.closed_at is null
    group by 1, 2, 3, 4, 5 order by count(*) filter (where ${overdueSql(sql)}) desc, count(*) desc`;
  return rows.map((r) => ({
    user_id: r.user_id || null,
    user: r.user_name,
    site_id: r.site_id || null,
    site: r.site,
    units: Number(r.units),
    overdue: Number(r.overdue),
    not_ack: Number(r.not_ack),
    since: r.since,
    ...seeCost ? { cost: Number(r.cost) } : {}
  }));
}
async function listIssues(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const status = q.get("status") ?? "open";
  if (!["open", "closed", "all"].includes(status))
    throw new HttpError(400, "bad_status", "\u0421\u0442\u0430\u0442\u0443\u0441: open, closed \u0438\u043B\u0438 all");
  const mine = q.get("mine") === "1" || RANK[ctx.role] < RANK.storekeeper;
  const uid = mine ? ctx.userId : q.get("user_id"), sid = q.get("site_id");
  if (uid && !isUuid3(uid) || sid && !isUuid3(sid))
    throw new HttpError(400, "bad_filter", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0444\u0438\u043B\u044C\u0442\u0440");
  const rows = await sql`
    select i.id, i.number, i.status, i.issued_at, i.due_back, i.ack_at, i.closed_at, i.note, us.name as user_name, s.name as site, ib.name as issued_by,
      (select count(*) from wh.issue_lines l where l.issue_id = i.id) as units,
      (select count(*) from wh.issue_lines l where l.issue_id = i.id and l.closed_at is null) as on_hand,
      (i.status = 'open' and ${overdueSql(sql)}) as overdue
    from wh.issues i left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id left join core.users ib on ib.id = i.issued_by
    where i.tenant_id = ${ctx.tenantId} and (${status} = 'all' or i.status = ${status})
      and (${uid}::uuid is null or i.user_id = ${uid}::uuid) and (${sid}::uuid is null or i.site_id = ${sid}::uuid)
    order by i.number desc limit 500`;
  return rows.map((r) => ({
    id: r.id,
    number: Number(r.number),
    status: r.status,
    issued_at: r.issued_at,
    due_back: day2(r.due_back),
    ack_at: r.ack_at,
    closed_at: r.closed_at,
    note: r.note,
    user: r.user_name,
    site: r.site,
    issued_by: r.issued_by,
    units: Number(r.units),
    on_hand: Number(r.on_hand),
    overdue: r.overdue
  }));
}
async function getIssue(sql, ctx, id) {
  requireRole(ctx, "cashier");
  if (!isUuid3(id))
    throw new HttpError(404, "not_found", "\u0412\u044B\u0434\u0430\u0447\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [i] = await sql`
    select i.*, us.name as user_name, s.name as site, ib.name as issued_by_name, f.number as from_number, ${overdueSql(sql)} as overdue_now
    from wh.issues i left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id
      left join core.users ib on ib.id = i.issued_by left join wh.issues f on f.id = i.from_issue_id
    where i.tenant_id = ${ctx.tenantId} and i.id = ${id}`;
  if (!i)
    throw new HttpError(404, "not_found", "\u0412\u044B\u0434\u0430\u0447\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  if (RANK[ctx.role] < RANK.storekeeper && i.user_id !== ctx.userId)
    throw new HttpError(404, "not_found", "\u0412\u044B\u0434\u0430\u0447\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const lines = await sql`
    select l.unit_id, u.inv_no, u.serial_no, u.condition, it.name, w.name as warehouse, l.closed_at, l.close_kind, l.return_condition, l.return_note,
      l.return_photo is not null as has_photo, cb.name as closed_by, r.id as repair_id, r.number as repair_number,
      (select n.id from wh.issues n where n.from_issue_id = l.issue_id and exists (select 1 from wh.issue_lines x where x.issue_id = n.id and x.unit_id = l.unit_id)) as next_issue_id
    from wh.issue_lines l join wh.units u on u.id = l.unit_id join core.items it on it.id = u.item_id left join wh.warehouses w on w.id = l.warehouse_id
      left join core.users cb on cb.id = l.closed_by left join wh.repairs r on r.id = l.repair_id
    where l.issue_id = ${i.id} order by u.inv_no`;
  return {
    id: i.id,
    number: Number(i.number),
    status: i.status,
    user_id: i.user_id,
    user: i.user_name,
    site_id: i.site_id,
    site: i.site,
    due_back: day2(i.due_back),
    overdue: i.status === "open" && i.overdue_now,
    note: i.note,
    issued_at: i.issued_at,
    issued_by: i.issued_by_name,
    ack_at: i.ack_at,
    closed_at: i.closed_at,
    from_issue_id: i.from_issue_id,
    from_number: i.from_number == null ? null : Number(i.from_number),
    can_ack: i.user_id === ctx.userId && !i.ack_at,
    lines: lines.map((l) => ({
      unit_id: l.unit_id,
      inv_no: l.inv_no,
      serial_no: l.serial_no,
      condition: l.condition,
      name: l.name,
      warehouse: l.warehouse,
      closed_at: l.closed_at,
      close_kind: l.close_kind,
      return_condition: l.return_condition,
      return_note: l.return_note,
      has_photo: l.has_photo,
      closed_by: l.closed_by,
      repair_id: l.repair_id,
      repair_number: l.repair_number == null ? null : Number(l.repair_number),
      next_issue_id: l.next_issue_id
    }))
  };
}
async function dashboardCounts2(sql, ctx) {
  const mine = RANK[ctx.role] < RANK.storekeeper ? ctx.userId : null;
  const [t] = await sql`select count(*) as on_hand, count(*) filter (where ${overdueSql(sql)}) as overdue,
      count(distinct i.id) filter (where i.user_id = ${ctx.userId} and i.ack_at is null) as to_ack
    from wh.issue_lines l join wh.issues i on i.id = l.issue_id
    where i.tenant_id = ${ctx.tenantId} and l.closed_at is null and (${mine}::uuid is null or i.user_id = ${mine}::uuid)`;
  return { issued_on_hand: Number(t.on_hand), issued_overdue: Number(t.overdue), issued_to_ack: Number(t.to_ack) };
}
async function holderOfUnit(sql, unitId) {
  const [h] = await sql`select i.id, i.number, i.due_back, i.issued_at, i.ack_at, us.name as user_name, s.name as site, ${overdueSql(sql)} as overdue
    from wh.issue_lines l join wh.issues i on i.id = l.issue_id left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id
    where l.unit_id = ${unitId} and l.closed_at is null`;
  return h ? { issue_id: h.id, number: Number(h.number), user: h.user_name, site: h.site, due_back: day2(h.due_back), issued_at: h.issued_at, ack_at: h.ack_at, overdue: h.overdue } : null;
}
var TZ2, isUuid3 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s), isDate2 = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)), PHOTO2, BACK, RANK, day2 = (d) => d instanceof Date ? d.toISOString().slice(0, 10) : d ?? null, overdueSql = (sql) => sql`(i.due_back is not null and i.due_back < (now() at time zone ${TZ2})::date)`;
var init_issues = __esm(() => {
  init_db();
  init_auth();
  init_qty();
  init_repairs();
  TZ2 = process.env.ERP_TZ ?? "Asia/Baku";
  PHOTO2 = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  BACK = ["new", "used", "needs_repair", "broken"];
  RANK = { device: 0, cashier: 1, storekeeper: 2, manager: 3, owner: 4 };
});

// src/wh/units.ts
function wholeCount(qtyBase, code) {
  const m = toMilli(qtyBase);
  if (m % 1000 !== 0)
    throw new HttpError(400, "units_whole", `${code}: \u0442\u0435\u0445\u043D\u0438\u043A\u0430 \u0441 \u043D\u043E\u043C\u0435\u0440\u0430\u043C\u0438 \u0443\u0447\u0438\u0442\u044B\u0432\u0430\u0435\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E \u0446\u0435\u043B\u044B\u043C\u0438 \u0448\u0442\u0443\u043A\u0430\u043C\u0438`);
  return m / 1000;
}
async function checkDraftUnits(tx, ctx, type, item, qtyBase, warehouseFrom, given) {
  const [it] = await tx`select track_units from core.items where id = ${item.id}`;
  if (!it?.track_units) {
    if (given !== undefined && given !== null)
      throw new HttpError(400, "not_unit_item", `${item.code}: \u0443 \u0442\u043E\u0432\u0430\u0440\u0430 \u043D\u0435\u0442 \u0443\u0447\u0451\u0442\u0430 \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C`);
    return null;
  }
  const n = wholeCount(qtyBase, item.code);
  if (IN_TYPES.includes(type)) {
    const specs = given === undefined || given === null ? [] : given;
    if (!Array.isArray(specs) || specs.length > n)
      throw new HttpError(400, "bad_units", `${item.code}: \u0435\u0434\u0438\u043D\u0438\u0446 \u0431\u043E\u043B\u044C\u0448\u0435, \u0447\u0435\u043C \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E`);
    const out = specs.map((u) => {
      const serial = u?.serial_no == null || u.serial_no === "" ? null : String(u.serial_no).trim().slice(0, 100);
      const inv = u?.inv_no == null || u.inv_no === "" ? null : String(u.inv_no).trim().slice(0, 50);
      const condition = u?.condition ?? "new";
      if (!ACTIVE.includes(condition))
        throw new HttpError(400, "bad_condition", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u043E\u0435 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435");
      return { serial_no: serial, inv_no: inv, condition };
    });
    const seen = new Set(out.flatMap((u) => [u.serial_no && "s:" + u.serial_no, u.inv_no && "i:" + u.inv_no].filter(Boolean)));
    if (seen.size !== out.reduce((a, u) => a + (u.serial_no ? 1 : 0) + (u.inv_no ? 1 : 0), 0))
      throw new HttpError(400, "duplicate_unit", `${item.code}: \u043D\u043E\u043C\u0435\u0440 \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u0435\u0442\u0441\u044F`);
    return out;
  }
  if (OUT_TYPES.includes(type)) {
    if (!Array.isArray(given) || given.length !== n)
      throw new HttpError(400, "units_required", `${item.code}: \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 ${n} \u0448\u0442. \u043F\u043E \u043D\u043E\u043C\u0435\u0440\u0430\u043C`);
    const ids = [];
    for (const ref of given) {
      const u = await findUnit(tx, ctx.tenantId, ref);
      if (!u || u.item_id !== item.id)
        throw new HttpError(400, "unknown_unit", `\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430: ${ref}`);
      if (!ACTIVE.includes(u.condition))
        throw new HttpError(409, "unit_gone", `${u.inv_no} \u0443\u0436\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u0430 \u0438\u043B\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430`);
      if (u.warehouse_id !== warehouseFrom)
        throw new HttpError(409, "unit_elsewhere", `${u.inv_no} \u043D\u0435 \u043D\u0430 \u044D\u0442\u043E\u043C \u0441\u043A\u043B\u0430\u0434\u0435`);
      const [iss] = await tx`select i.number from wh.issue_lines l join wh.issues i on i.id = l.issue_id where l.unit_id = ${u.id} and l.closed_at is null`;
      if (iss)
        throw new HttpError(409, "unit_issued", `${u.inv_no} \u0432\u044B\u0434\u0430\u043D\u0430 (\u0432\u044B\u0434\u0430\u0447\u0430 \u2116${iss.number}): \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u0440\u0438\u043C\u0438\u0442\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442`);
      if (type !== "transfer") {
        const [r] = await tx`select number from wh.repairs where unit_id = ${u.id} and status in ('open','in_work')`;
        if (r)
          throw new HttpError(409, "repair_open", `${u.inv_no}: \u043E\u0442\u043A\u0440\u044B\u0442\u0430 \u0437\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442 \u2116${r.number}, \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u0437\u0430\u043A\u0440\u043E\u0439\u0442\u0435 \u0438\u043B\u0438 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0435\u0451`);
      }
      if (ids.includes(u.id))
        throw new HttpError(400, "duplicate_unit", `${u.inv_no} \u0432\u044B\u0431\u0440\u0430\u043D\u0430 \u0434\u0432\u0430\u0436\u0434\u044B`);
      ids.push(u.id);
    }
    return ids;
  }
  return null;
}
async function findUnit(tx, tenantId, ref) {
  if (typeof ref !== "string" || !ref)
    return;
  const [u] = isUuid4(ref) ? await tx`select * from wh.units where tenant_id = ${tenantId} and id = ${ref}` : await tx`select * from wh.units where tenant_id = ${tenantId} and inv_no = ${ref}`;
  return u;
}
async function nextInvNo(tx, tenantId) {
  for (;; ) {
    const [c] = await tx`insert into core.counters (tenant_id, key, value) values (${tenantId}, 'inv_no', 1)
      on conflict (tenant_id, key) do update set value = core.counters.value + 1 returning value`;
    const no = "INV-" + String(c.value).padStart(6, "0");
    const [busy] = await tx`select 1 from wh.units where tenant_id = ${tenantId} and inv_no = ${no}`;
    if (!busy)
      return no;
  }
}
async function event2(tx, ctx, unitId, e) {
  await tx`insert into wh.unit_events (tenant_id, unit_id, kind, doc_id, from_condition, to_condition, from_warehouse, to_warehouse, reason, photo, user_id)
    values (${ctx.tenantId}, ${unitId}, ${e.kind}, ${e.doc_id ?? null}, ${e.from_condition ?? null}, ${e.to_condition ?? null},
            ${e.from_warehouse ?? null}, ${e.to_warehouse ?? null}, ${e.reason ?? null}, ${e.photo ?? null}, ${ctx.userId})`;
}
async function onPost(tx, ctx, d) {
  const lines = await tx`select l.id, l.qty_base, l.units, i.code from wh.doc_lines l join core.items i on i.id = l.item_id
    where l.doc_id = ${d.id} and i.track_units order by l.line_no`;
  for (const l of lines) {
    const n = wholeCount(l.qty_base, l.code);
    const spec = typeof l.units === "string" ? JSON.parse(l.units) : l.units;
    if (IN_TYPES.includes(d.type)) {
      const [m] = await tx`select coalesce(sum(cost), 0) as c from wh.moves where line_id = ${l.id} and reverses is null and warehouse_id = ${d.warehouse_to}`;
      const total = Number(m.c), base = Math.floor(total / n);
      const [item] = await tx`select item_id from wh.doc_lines where id = ${l.id}`;
      for (let k = 0;k < n; k++) {
        const s = (spec ?? [])[k] ?? {};
        const inv = s.inv_no ?? await nextInvNo(tx, ctx.tenantId);
        const [dup] = await tx`select 1 from wh.units where tenant_id = ${ctx.tenantId} and inv_no = ${inv}`;
        if (dup)
          throw new HttpError(409, "duplicate_unit", `\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 ${inv} \u0443\u0436\u0435 \u0437\u0430\u043D\u044F\u0442`);
        if (s.serial_no) {
          const [ds] = await tx`select inv_no from wh.units where tenant_id = ${ctx.tenantId} and item_id = ${item.item_id}
            and serial_no = ${s.serial_no} and condition <> 'voided'`;
          if (ds)
            throw new HttpError(409, "duplicate_unit", `\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 ${s.serial_no} \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0443 ${ds.inv_no}`);
        }
        const condition = s.condition ?? "new";
        const [u] = await tx`insert into wh.units (tenant_id, item_id, inv_no, serial_no, condition, warehouse_id, cost, created_doc_id)
          values (${ctx.tenantId}, ${item.item_id}, ${inv}, ${s.serial_no ?? null}, ${condition}, ${d.warehouse_to},
                  ${base + (k < total - base * n ? 1 : 0)}, ${d.id}) returning id`;
        await event2(tx, ctx, u.id, { kind: "created", doc_id: d.id, to_condition: condition, to_warehouse: d.warehouse_to });
      }
    } else if (OUT_TYPES.includes(d.type)) {
      if (!Array.isArray(spec) || spec.length !== n)
        throw new HttpError(400, "units_required", `${l.code}: \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 ${n} \u0448\u0442. \u043F\u043E \u043D\u043E\u043C\u0435\u0440\u0430\u043C`);
      let transit = null;
      if (d.type === "transfer") {
        const [t] = await tx`select id from wh.warehouses where tenant_id = ${ctx.tenantId} and company_id = ${d.company_id} and kind = 'transit'`;
        transit = t.id;
      }
      for (const id of spec) {
        const [u] = await tx`select * from wh.units where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
        if (!u || !ACTIVE.includes(u.condition))
          throw new HttpError(409, "unit_gone", `${u?.inv_no ?? id} \u0443\u0436\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u0430 \u0438\u043B\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430`);
        if (u.warehouse_id !== d.warehouse_from)
          throw new HttpError(409, "unit_elsewhere", `${u.inv_no} \u043D\u0435 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435-\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u0435`);
        if (d.type === "transfer") {
          await tx`update wh.units set warehouse_id = ${transit} where id = ${id}`;
          await event2(tx, ctx, id, { kind: "moved", doc_id: d.id, from_warehouse: u.warehouse_id, to_warehouse: transit });
        } else {
          const to = d.type === "write_off" ? "written_off" : "returned";
          await tx`update wh.units set condition = ${to}, warehouse_id = null where id = ${id}`;
          await event2(tx, ctx, id, { kind: to, doc_id: d.id, from_condition: u.condition, to_condition: to, from_warehouse: u.warehouse_id });
        }
      }
    }
  }
}
async function onCancel(tx, ctx, d) {
  const evs = await tx`select e.*, u.inv_no from wh.unit_events e join wh.units u on u.id = e.unit_id
    where e.doc_id = ${d.id} and e.kind <> 'cancelled' order by e.id for update of u`;
  for (const e of evs) {
    const [later] = await tx`select 1 from wh.unit_events where unit_id = ${e.unit_id} and id > ${e.id}`;
    if (later)
      throw new HttpError(409, "unit_used_later", `${e.inv_no} \u0443\u0436\u0435 \u0443\u0447\u0430\u0441\u0442\u0432\u043E\u0432\u0430\u043B\u0430 \u0432 \u0434\u0440\u0443\u0433\u0438\u0445 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u044F\u0445; \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0438\u0445`);
  }
  for (const e of evs) {
    if (e.kind === "created") {
      await tx`update wh.units set condition = 'voided', warehouse_id = null where id = ${e.unit_id}`;
      await event2(tx, ctx, e.unit_id, { kind: "cancelled", doc_id: d.id, from_condition: e.to_condition, to_condition: "voided", from_warehouse: e.to_warehouse });
    } else {
      const cond = e.from_condition ?? undefined;
      await tx`update wh.units set warehouse_id = ${e.from_warehouse}, condition = coalesce(${cond ?? null}, condition) where id = ${e.unit_id}`;
      await event2(tx, ctx, e.unit_id, {
        kind: "cancelled",
        doc_id: d.id,
        from_condition: e.to_condition,
        to_condition: e.from_condition,
        from_warehouse: e.to_warehouse,
        to_warehouse: e.from_warehouse
      });
    }
  }
}
async function onTransferReceive(tx, ctx, transfer, receiveDocId, received, shipped) {
  const evs = await tx`select e.unit_id, e.to_warehouse, u.item_id, u.inv_no from wh.unit_events e join wh.units u on u.id = e.unit_id
    where e.doc_id = ${transfer.id} and e.kind = 'moved'`;
  if (!evs.length)
    return;
  const items = new Set(evs.map((e) => e.item_id));
  for (const it of items) {
    const got = received.get(it) ?? 0;
    if (got !== shipped.get(it))
      throw new HttpError(409, "units_partial", "\u0422\u0435\u0445\u043D\u0438\u043A\u0443 \u0441 \u043D\u043E\u043C\u0435\u0440\u0430\u043C\u0438 \u043F\u0440\u0438\u043D\u0438\u043C\u0430\u044E\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043E\u043B\u043D\u043E\u0441\u0442\u044C\u044E; \u043D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0443 \u043E\u0444\u043E\u0440\u043C\u0438\u0442\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u0435\u043C \u043F\u043E\u0441\u043B\u0435 \u043F\u0440\u0438\u0451\u043C\u0430");
  }
  for (const e of evs) {
    await tx`update wh.units set warehouse_id = ${transfer.warehouse_to} where id = ${e.unit_id}`;
    await event2(tx, ctx, e.unit_id, { kind: "moved", doc_id: receiveDocId, from_warehouse: e.to_warehouse, to_warehouse: transfer.warehouse_to });
  }
}
async function listUnits(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id"), cond = q.get("condition"), item = q.get("item");
  if (wid && !isUuid4(wid))
    throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  if (cond && ![...ACTIVE, ...GONE, "active"].includes(cond))
    throw new HttpError(400, "bad_condition", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u043E\u0435 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435");
  let itemId = null;
  if (item) {
    const [it] = isUuid4(item) ? await sql`select id from core.items where tenant_id = ${ctx.tenantId} and id = ${item}` : await sql`select id from core.items where tenant_id = ${ctx.tenantId} and code = ${item}`;
    if (!it)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    itemId = it.id;
  }
  const term = (q.get("q") ?? "").trim().slice(0, 100);
  const like = "%" + term.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select u.id, u.inv_no, u.serial_no, u.condition, u.warehouse_id, w.name as warehouse, w.kind as warehouse_kind, u.cost, u.warranty_until,
      u.photo is not null as has_photo, u.item_id, i.code, i.name, u.note,
      (select max(e.at) from wh.unit_events e where e.unit_id = u.id) as last_event,
      (select concat_ws(', ', us.name, s.name) from wh.issue_lines l join wh.issues x on x.id = l.issue_id left join core.users us on us.id = x.user_id
         left join wh.sites s on s.id = x.site_id where l.unit_id = u.id and l.closed_at is null) as holder
    from wh.units u join core.items i on i.id = u.item_id left join wh.warehouses w on w.id = u.warehouse_id
    where u.tenant_id = ${ctx.tenantId} and u.condition <> 'voided'
      and (${itemId}::uuid is null or u.item_id = ${itemId}::uuid)
      and (${wid}::uuid is null or u.warehouse_id = ${wid}::uuid)
      and (${cond}::text is null or (${cond}::text = 'active' and u.condition = any(${ACTIVE})) or u.condition = ${cond}::text)
      and (${cond}::text is not null or u.condition = any(${ACTIVE}))
      and (${term} = '' or u.inv_no ilike ${like} or u.serial_no ilike ${like} or i.name ilike ${like} or i.code ilike ${like})
    order by i.name, u.inv_no limit 1000`;
  return rows.map((r) => ({
    ...r,
    cost: seeCost ? r.cost == null ? null : Number(r.cost) : undefined,
    warranty_until: r.warranty_until instanceof Date ? r.warranty_until.toISOString().slice(0, 10) : r.warranty_until,
    in_transit: r.warehouse_kind === "transit"
  }));
}
async function getUnit(sql, ctx, ref) {
  requireRole(ctx, "cashier");
  const u0 = await findUnit(sql, ctx.tenantId, ref);
  if (!u0 || u0.condition === "voided")
    throw new HttpError(404, "not_found", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [u] = await sql`select u.*, i.code, i.name, i.base_uom, i.meter_unit, w.name as warehouse, w.kind as warehouse_kind,
      (select r.id from wh.repairs r where r.unit_id = u.id and r.status in ('open','in_work')) as open_repair_id,
      (select r.number from wh.repairs r where r.unit_id = u.id and r.status in ('open','in_work')) as open_repair_number
    from wh.units u join core.items i on i.id = u.item_id left join wh.warehouses w on w.id = u.warehouse_id where u.id = ${u0.id}`;
  const events = await sql`
    select e.id, e.at, e.kind, e.doc_id, d.type as doc_type, d.number as doc_number, e.from_condition, e.to_condition,
      wf.name as from_warehouse, wt.name as to_warehouse, e.reason, e.photo is not null as has_photo, us.name as user_name
    from wh.unit_events e left join wh.docs d on d.id = e.doc_id left join wh.warehouses wf on wf.id = e.from_warehouse
      left join wh.warehouses wt on wt.id = e.to_warehouse left join core.users us on us.id = e.user_id
    where e.unit_id = ${u.id} order by e.id desc`;
  const seeCost = canSeeCost(ctx);
  return {
    id: u.id,
    inv_no: u.inv_no,
    serial_no: u.serial_no,
    condition: u.condition,
    item_id: u.item_id,
    code: u.code,
    name: u.name,
    warehouse_id: u.warehouse_id,
    warehouse: u.warehouse,
    in_transit: u.warehouse_kind === "transit",
    photo: u.photo,
    note: u.note,
    warranty_until: u.warranty_until instanceof Date ? u.warranty_until.toISOString().slice(0, 10) : u.warranty_until,
    attrs: typeof u.attrs === "string" ? JSON.parse(u.attrs) : u.attrs,
    created_at: u.created_at,
    meter: u.meter == null ? null : Number(u.meter),
    meter_unit: u.meter_unit,
    open_repair: u.open_repair_id ? { id: u.open_repair_id, number: Number(u.open_repair_number) } : null,
    holder: await holderOfUnit(sql, u.id),
    ...seeCost ? { cost: u.cost == null ? null : Number(u.cost) } : {},
    events: events.map((e) => ({
      id: String(e.id),
      at: e.at,
      kind: e.kind,
      doc_id: e.doc_id,
      doc_type: e.doc_type,
      doc_number: e.doc_number == null ? null : Number(e.doc_number),
      from_condition: e.from_condition,
      to_condition: e.to_condition,
      from_warehouse: e.from_warehouse,
      to_warehouse: e.to_warehouse,
      reason: e.reason,
      has_photo: e.has_photo,
      user: e.user_name
    }))
  };
}
async function eventPhoto(sql, ctx, unitRef, eventId) {
  requireRole(ctx, "cashier");
  const u = await findUnit(sql, ctx.tenantId, unitRef);
  if (!u || !/^\d{1,18}$/.test(eventId))
    throw new HttpError(404, "not_found", "\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E");
  const [e] = await sql`select photo from wh.unit_events where unit_id = ${u.id} and id = ${eventId}`;
  if (!e?.photo)
    throw new HttpError(404, "not_found", "\u0424\u043E\u0442\u043E \u043D\u0435\u0442");
  return { photo: e.photo };
}
function checkPhoto(p) {
  if (p === undefined || p === null)
    return null;
  if (typeof p !== "string" || p.length > 400000 || !PHOTO3.test(p))
    throw new HttpError(400, "bad_photo", "\u0424\u043E\u0442\u043E: JPEG, PNG \u0438\u043B\u0438 WebP \u0434\u043E 300 \u041A\u0411");
  return p;
}
async function changeCondition(sql, ctx, ref, b) {
  requireRole(ctx, "storekeeper");
  if (!ACTIVE.includes(b?.condition))
    throw new HttpError(400, "bad_condition", "\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435: \u043D\u043E\u0432\u043E\u0435, \u0431/\u0443, \u0442\u0440\u0435\u0431\u0443\u0435\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0430, \u0432 \u0440\u0435\u043C\u043E\u043D\u0442\u0435 \u0438\u043B\u0438 \u043D\u0435\u0440\u0430\u0431\u043E\u0447\u0435\u0435. \u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435 \u2014 \u0447\u0435\u0440\u0435\u0437 \xAB\u0421\u043F\u0438\u0441\u0430\u0442\u044C\xBB");
  if (typeof b.reason !== "string" || !b.reason.trim() || b.reason.length > 500)
    throw new HttpError(400, "no_reason", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043F\u0440\u0438\u0447\u0438\u043D\u0443");
  const photo = checkPhoto(b.photo);
  return inTx(sql, async (tx) => {
    const u0 = await findUnit(tx, ctx.tenantId, ref);
    if (!u0)
      throw new HttpError(404, "not_found", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    const [u] = await tx`select * from wh.units where id = ${u0.id} for update`;
    if (!ACTIVE.includes(u.condition))
      throw new HttpError(409, "unit_gone", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u0441\u043F\u0438\u0441\u0430\u043D\u0430 \u0438\u043B\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430");
    if (u.condition === b.condition)
      return { id: u.id, condition: u.condition, already: true };
    await tx`update wh.units set condition = ${b.condition} where id = ${u.id}`;
    await event2(tx, ctx, u.id, { kind: "condition", from_condition: u.condition, to_condition: b.condition, reason: b.reason.trim(), photo });
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "condition",
      objectType: "unit",
      objectId: u.id,
      before: { condition: u.condition },
      after: { condition: b.condition, reason: b.reason.trim() }
    });
    return { id: u.id, condition: b.condition };
  });
}
async function updateUnit(sql, ctx, ref, b) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const u0 = await findUnit(tx, ctx.tenantId, ref);
    if (!u0 || u0.condition === "voided")
      throw new HttpError(404, "not_found", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    const [u] = await tx`select * from wh.units where id = ${u0.id} for update`;
    const set = {};
    if (b?.serial_no !== undefined) {
      const s = b.serial_no === null || b.serial_no === "" ? null : String(b.serial_no).trim().slice(0, 100);
      if (s) {
        const [d] = await tx`select inv_no from wh.units where tenant_id = ${ctx.tenantId} and item_id = ${u.item_id} and serial_no = ${s}
                 and id <> ${u.id} and condition <> 'voided'`;
        if (d)
          throw new HttpError(409, "duplicate_unit", `\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 ${s} \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0443 ${d.inv_no}`);
      }
      set.serial_no = s;
    }
    if (b?.note !== undefined)
      set.note = b.note === null ? null : String(b.note).slice(0, 1000);
    if (b?.warranty_until !== undefined) {
      if (b.warranty_until !== null && !/^\d{4}-\d{2}-\d{2}$/.test(b.warranty_until))
        throw new HttpError(400, "bad_date", "\u0413\u0430\u0440\u0430\u043D\u0442\u0438\u044F \u0434\u043E: \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
      set.warranty_until = b.warranty_until;
    }
    if (b?.photo !== undefined)
      set.photo = checkPhoto(b.photo);
    if (b?.attrs !== undefined) {
      if (typeof b.attrs !== "object" || b.attrs === null || Array.isArray(b.attrs) || JSON.stringify(b.attrs).length > 4000 || !Object.values(b.attrs).every((v) => typeof v === "string" || typeof v === "number"))
        throw new HttpError(400, "bad_attrs", "\u0425\u0430\u0440\u0430\u043A\u0442\u0435\u0440\u0438\u0441\u0442\u0438\u043A\u0438: \u043F\u0430\u0440\u044B \xAB\u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u2014 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435\xBB");
      set.attrs = b.attrs;
    }
    if (!Object.keys(set).length)
      return { id: u.id };
    await tx`update wh.units set
      serial_no = ${"serial_no" in set ? set.serial_no : u.serial_no},
      note = ${"note" in set ? set.note : u.note},
      warranty_until = ${"warranty_until" in set ? set.warranty_until : u.warranty_until},
      photo = ${"photo" in set ? set.photo : u.photo},
      attrs = ${JSON.stringify("attrs" in set ? set.attrs : typeof u.attrs === "string" ? JSON.parse(u.attrs) : u.attrs)}::text::jsonb
      where id = ${u.id}`;
    const fields = Object.keys(set).map((k) => ({ serial_no: "\u0441\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440", note: "\u0437\u0430\u043C\u0435\u0442\u043A\u0430", warranty_until: "\u0433\u0430\u0440\u0430\u043D\u0442\u0438\u044F", photo: "\u0444\u043E\u0442\u043E", attrs: "\u0445\u0430\u0440\u0430\u043A\u0442\u0435\u0440\u0438\u0441\u0442\u0438\u043A\u0438" })[k]);
    await event2(tx, ctx, u.id, { kind: "edited", reason: "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u043E: " + fields.join(", ") });
    return { id: u.id };
  });
}
async function unitSummary(sql, itemId) {
  const rows = await sql`select w.name as warehouse, u.condition, count(*)::int as n from wh.units u left join wh.warehouses w on w.id = u.warehouse_id
    where u.item_id = ${itemId} and u.condition = any(${ACTIVE}) group by 1, 2 order by 1, 2`;
  return rows;
}
async function writeOffUnit(sql, ctx, ref, b) {
  requireRole(ctx, "manager");
  const docs = await Promise.resolve().then(() => (init_docs(), {}));
  return inTx(sql, async (tx) => {
    const u = await findUnit(tx, ctx.tenantId, ref);
    if (!u || u.condition === "voided")
      throw new HttpError(404, "not_found", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    if (!ACTIVE.includes(u.condition))
      throw new HttpError(409, "unit_gone", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u0443\u0436\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u0430 \u0438\u043B\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430");
    if (!u.warehouse_id)
      throw new HttpError(409, "unit_elsewhere", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435");
    const [w] = await tx`select kind from wh.warehouses where id = ${u.warehouse_id}`;
    if (w.kind === "transit")
      throw new HttpError(409, "unit_elsewhere", "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u0432 \u043F\u0443\u0442\u0438; \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u0440\u0438\u043C\u0438\u0442\u0435 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435");
    const d = await createDraft(tx, ctx, {
      type: "write_off",
      warehouse_from: u.warehouse_id,
      reason: b?.reason,
      order_ref: typeof b?.note === "string" ? b.note.slice(0, 100) : undefined,
      lines: [{ item: u.item_id, qty: 1, units: [u.id] }]
    });
    await postDoc(tx, ctx, d.id);
    return { id: u.id, doc_id: d.id, doc_number: d.number, condition: "written_off" };
  });
}
var isUuid4 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s), ACTIVE, GONE, IN_TYPES, OUT_TYPES, PHOTO3;
var init_units = __esm(() => {
  init_db();
  init_auth();
  init_qty();
  init_issues();
  ACTIVE = ["new", "used", "needs_repair", "in_repair", "broken"];
  GONE = ["written_off", "returned", "voided"];
  IN_TYPES = ["receipt", "opening", "surplus"];
  OUT_TYPES = ["write_off", "return_to_supplier", "transfer"];
  PHOTO3 = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
});

// src/wh/docs.ts
async function resolveItem(tx, tenantId, ref) {
  const rows = isUuid5(ref) ? await tx`select id, code, kind from core.items where tenant_id = ${tenantId} and id = ${ref}` : await tx`select id, code, kind from core.items where tenant_id = ${tenantId} and code = ${ref}`;
  return rows[0];
}
async function getWarehouse(tx, tenantId, id) {
  if (!isUuid5(id))
    return;
  const [w] = await tx`select id, company_id, kind from wh.warehouses where tenant_id = ${tenantId} and id = ${id}`;
  return w;
}
async function transitWarehouse(tx, tenantId, companyId) {
  await tx`insert into wh.warehouses (tenant_id, company_id, name, kind)
           values (${tenantId}, ${companyId}, '\u0412 \u043F\u0443\u0442\u0438', 'transit')
           on conflict do nothing`;
  const [w] = await tx`select id from wh.warehouses where tenant_id = ${tenantId} and company_id = ${companyId} and kind = 'transit'`;
  return w.id;
}
async function createDraft(sql, ctx, body) {
  requireRole(ctx, "storekeeper");
  if (!MANUAL_TYPES.includes(body?.type))
    throw new HttpError(400, "bad_type", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0442\u0438\u043F \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0430");
  if (!Array.isArray(body.lines) || body.lines.length === 0)
    throw new HttpError(400, "no_lines", "\u0412 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  const t = body.type;
  const needFrom = ["write_off", "transfer", "return_to_supplier"].includes(t);
  const needTo = ["receipt", "transfer", "surplus", "opening"].includes(t);
  return inTx(sql, async (tx) => {
    const from = needFrom ? await getWarehouse(tx, ctx.tenantId, body.warehouse_from) : undefined;
    const to = needTo ? await getWarehouse(tx, ctx.tenantId, body.warehouse_to) : undefined;
    if (needFrom && !from)
      throw new HttpError(400, "bad_warehouse", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u0441\u043A\u043B\u0430\u0434-\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044C");
    if (needTo && !to)
      throw new HttpError(400, "bad_warehouse", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u0441\u043A\u043B\u0430\u0434-\u043F\u043E\u043B\u0443\u0447\u0430\u0442\u0435\u043B\u044C");
    if (from?.kind === "transit" || to?.kind === "transit")
      throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \xAB\u0412 \u043F\u0443\u0442\u0438\xBB \u0441\u043B\u0443\u0436\u0435\u0431\u043D\u044B\u0439");
    if (t === "transfer" && from.id === to.id)
      throw new HttpError(400, "same_warehouse", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u0432 \u0442\u043E\u0442 \u0436\u0435 \u0441\u043A\u043B\u0430\u0434");
    if (t === "transfer" && from.company_id !== to.company_id)
      throw new HttpError(400, "cross_company", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u043C\u0435\u0436\u0434\u0443 \u044E\u0440\u043B\u0438\u0446\u0430\u043C\u0438 \u043E\u0444\u043E\u0440\u043C\u043B\u044F\u0435\u0442\u0441\u044F \u0432\u043D\u0443\u0442\u0440\u0435\u043D\u043D\u0435\u0439 \u043F\u0440\u043E\u0434\u0430\u0436\u0435\u0439 (\u044D\u0442\u0430\u043F 3)");
    let partnerId = null;
    if (t === "receipt" || t === "return_to_supplier") {
      if (!isUuid5(body.partner_id))
        throw new HttpError(400, "no_partner", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A");
      const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${body.partner_id}`;
      if (!p)
        throw new HttpError(400, "no_partner", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
      partnerId = p.id;
    }
    let reasonId = null;
    if (t === "write_off") {
      if (!body.reason)
        throw new HttpError(400, "no_reason", "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435 \u0431\u0435\u0437 \u043F\u0440\u0438\u0447\u0438\u043D\u044B \u043D\u0435 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442\u0441\u044F");
      const [r] = await tx`select id from wh.reasons where tenant_id = ${ctx.tenantId} and code = ${body.reason}`;
      if (!r)
        throw new HttpError(400, "no_reason", "\u041F\u0440\u0438\u0447\u0438\u043D\u0430 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
      reasonId = r.id;
    }
    const companyId = (from ?? to).company_id;
    const [doc] = await tx`
      insert into wh.docs (tenant_id, company_id, business_unit_id, type, doc_date, warehouse_from, warehouse_to,
                           partner_id, reason_id, order_ref, created_by)
      values (${ctx.tenantId}, ${companyId}, ${body.business_unit_id ?? null}, ${t},
              ${body.doc_date ? new Date(body.doc_date) : new Date}, ${from?.id ?? null}, ${to?.id ?? null},
              ${partnerId}, ${reasonId}, ${body.order_ref ?? null}, ${ctx.userId})
      returning id, number`;
    let n = 0;
    for (const l of body.lines) {
      const item = await resolveItem(tx, ctx.tenantId, l.item);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l.item}`);
      const qty = toMilli(l.qty);
      if (qty <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      let factor = 1000;
      if (l.pack_id) {
        const [p] = await tx`select factor from core.item_packs where tenant_id = ${ctx.tenantId} and id = ${l.pack_id} and item_id = ${item.id}`;
        if (!p)
          throw new HttpError(400, "bad_pack", "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
        factor = toMilli(p.factor);
      }
      const qtyBase = mulMilli(qty, factor);
      if (qtyBase <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0432 \u0431\u0430\u0437\u043E\u0432\u043E\u0439 \u0435\u0434\u0438\u043D\u0438\u0446\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 0,001");
      if (l.price !== undefined && (!Number.isInteger(l.price) || l.price < 0))
        throw new HttpError(400, "bad_price", "\u0426\u0435\u043D\u0430 \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432, \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      if (t === "receipt" && l.price === undefined)
        throw new HttpError(400, "no_price", "\u0412 \u043F\u0440\u0438\u0451\u043C\u043A\u0435 \u043D\u0443\u0436\u043D\u0430 \u0446\u0435\u043D\u0430 \u0437\u0430\u043A\u0443\u043F\u043A\u0438");
      const unitSpec = await checkDraftUnits(tx, ctx, t, item, fromMilli(qtyBase), from?.id ?? null, l.units);
      await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, pack_id, qty, qty_base, price, lot_no, expires_at, units)
               values (${doc.id}, ${ctx.tenantId}, ${++n}, ${item.id}, ${l.pack_id ?? null}, ${fromMilli(qty)},
                       ${fromMilli(qtyBase)}, ${l.price ?? null}, ${l.lot_no ?? null}, ${l.expires_at ?? null},
                       ${unitSpec === null ? null : JSON.stringify(unitSpec)}::text::jsonb)`;
    }
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "create",
      objectType: "doc",
      objectId: doc.id,
      after: body
    });
    return { id: doc.id, number: Number(doc.number), status: "draft" };
  });
}
async function lockDoc(tx, tenantId, id) {
  if (!isUuid5(id))
    throw new HttpError(404, "not_found", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [d] = await tx`select * from wh.docs where tenant_id = ${tenantId} and id = ${id} for update`;
  if (!d)
    throw new HttpError(404, "not_found", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return d;
}
async function checkPeriod(tx, ctx, companyId, date) {
  const [c] = await tx`select closed_until from core.companies where id = ${companyId}`;
  if (c?.closed_until && new Date(c.closed_until) >= date && ctx.role !== "owner")
    throw new HttpError(409, "period_closed", "\u041F\u0435\u0440\u0438\u043E\u0434 \u0437\u0430\u043A\u0440\u044B\u0442: \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u0437\u0430\u0434\u043D\u0438\u043C \u0447\u0438\u0441\u043B\u043E\u043C \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
}
async function postDoc(sql, ctx, id) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (!MANUAL_TYPES.includes(d.type))
      throw new HttpError(409, "wrong_type", "\u042D\u0442\u043E\u0442 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442\u0441\u044F \u0441\u0432\u043E\u0438\u043C \u043C\u0435\u0442\u043E\u0434\u043E\u043C");
    if (d.status === "posted")
      return { id, status: "posted", already: true };
    if (d.status !== "draft")
      throw new HttpError(409, "bad_status", `\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u0432 \u0441\u0442\u0430\u0442\u0443\u0441\u0435 ${d.status}`);
    if (d.type === "write_off")
      requireRole(ctx, "manager");
    await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
    const lines = await tx`select * from wh.doc_lines where doc_id = ${id} order by line_no`;
    const reqs = [];
    for (const l of lines) {
      const q = toMilli(l.qty_base);
      const lineCost = l.price === null ? undefined : mulDiv(Number(l.price), toMilli(l.qty), 1000);
      switch (d.type) {
        case "receipt": {
          const [b] = await tx`insert into wh.batches (tenant_id, item_id, partner_id, lot_no, received_at, expires_at, unit_cost)
            values (${ctx.tenantId}, ${l.item_id}, ${d.partner_id}, ${l.lot_no}, ${d.doc_date}, ${l.expires_at},
                    ${(lineCost / (q / 1000)).toFixed(4)}) returning id`;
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
            throw new HttpError(409, "return_exceeds_receipt", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0431\u043E\u043B\u044C\u0448\u0435, \u0447\u0435\u043C \u043F\u0440\u0438\u043D\u044F\u0442\u043E \u043E\u0442 \u044D\u0442\u043E\u0433\u043E \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430");
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: `partner:${d.partner_id}`, costFromBatch: true, lineId: l.id });
          break;
        }
        case "transfer":
          reqs.push({ warehouseId: d.warehouse_from, itemId: l.item_id, qty: -q, batch: "auto", lineId: l.id });
          break;
      }
    }
    let transit = null;
    if (d.type === "transfer") {
      transit = await transitWarehouse(tx, ctx.tenantId, d.company_id);
      await lockBalances(tx, ctx.tenantId, reqs.flatMap((r) => [[r.warehouseId, r.itemId], [transit, r.itemId]]));
    }
    const res = await applyMoves(tx, ctx.tenantId, id, d.doc_date, reqs);
    if (transit) {
      await applyMoves(tx, ctx.tenantId, id, d.doc_date, res.moves.map((m) => ({
        warehouseId: transit,
        itemId: m.itemId,
        qty: -m.qty,
        cost: -m.cost,
        batch: m.batchId,
        lineId: m.lineId
      })));
    }
    await onPost(tx, ctx, d);
    await tx`update wh.docs set status = 'posted', posted_at = now() where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "post", objectType: "doc", objectId: id });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: id, type: d.type });
    return { id, status: "posted" };
  });
}
async function cancelDoc(sql, ctx, id) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (d.status === "cancelled")
      return { id, status: "cancelled", already: true };
    if (d.type === "count_adjust")
      throw new HttpError(409, "wrong_type", "\u0418\u0442\u043E\u0433 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438 \u043D\u0435 \u043E\u0442\u043C\u0435\u043D\u044F\u0435\u0442\u0441\u044F; \u043F\u0440\u043E\u0432\u0435\u0434\u0438\u0442\u0435 \u043D\u043E\u0432\u0443\u044E \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044E");
    if (d.type === "transfer") {
      const [rcv] = await tx`select 1 from wh.docs where base_doc_id = ${id} and type = 'transfer_receive' and status = 'posted'`;
      if (rcv)
        throw new HttpError(409, "already_received", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u0443\u0436\u0435 \u043F\u0440\u0438\u043D\u044F\u0442\u043E, \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
    }
    if (d.type === "sale") {
      const [ret] = await tx`select 1 from wh.docs where base_doc_id = ${id} and type = 'sale_return' and status = 'posted'`;
      if (ret)
        throw new HttpError(409, "has_returns", "\u041F\u043E \u0447\u0435\u043A\u0443 \u0435\u0441\u0442\u044C \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u044B, \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0438\u0445");
    }
    if (d.status === "posted") {
      await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
      await onCancel(tx, ctx, d);
      await reverseDoc(tx, ctx.tenantId, id, d.doc_date);
    }
    await tx`update wh.docs set status = 'cancelled', cancelled_at = now() where id = ${id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "cancel",
      objectType: "doc",
      objectId: id,
      before: { status: d.status }
    });
    await emit(tx, ctx.tenantId, "wh.doc.cancelled", { doc_id: id, type: d.type });
    return { id, status: "cancelled" };
  });
}
async function receiveTransfer(sql, ctx, id, received) {
  requireRole(ctx, "cashier");
  return sql.begin(async (tx) => {
    const d = await lockDoc(tx, ctx.tenantId, id);
    if (d.type !== "transfer")
      throw new HttpError(409, "wrong_type", "\u042D\u0442\u043E \u043D\u0435 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435");
    if (d.status !== "posted")
      throw new HttpError(409, "bad_status", "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u043D\u0435 \u043F\u0440\u043E\u0432\u0435\u0434\u0435\u043D\u043E \u0438\u043B\u0438 \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u043E");
    const [prev] = await tx`select id from wh.docs where base_doc_id = ${id} and type = 'transfer_receive' and status = 'posted'`;
    if (prev)
      return { id: prev.id, already: true };
    const transit = await transitWarehouse(tx, ctx.tenantId, d.company_id);
    const got = new Map;
    for (const r of received ?? []) {
      const item = await resolveItem(tx, ctx.tenantId, r.item);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${r.item}`);
      const q = toMilli(r.qty);
      if (q < 0)
        throw new HttpError(400, "bad_quantity", "\u041E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E");
      got.set(item.id, (got.get(item.id) ?? 0) + q);
    }
    const inTransit = await tx`select item_id, batch_id, qty, cost, line_id from wh.moves
                               where doc_id = ${id} and warehouse_id = ${transit} and qty > 0 and reverses is null order by id`;
    const sent = new Map;
    for (const m of inTransit)
      sent.set(m.item_id, (sent.get(m.item_id) ?? 0) + toMilli(m.qty));
    for (const [item, q] of got) {
      if (!sent.has(item))
        throw new HttpError(400, "not_in_transfer", "\u042D\u0442\u043E\u0433\u043E \u0442\u043E\u0432\u0430\u0440\u0430 \u043D\u0435\u0442 \u0432 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0438");
      if (q > sent.get(item))
        throw new HttpError(409, "received_more", "\u041F\u0440\u0438\u043D\u044F\u0442\u043E \u0431\u043E\u043B\u044C\u0448\u0435, \u0447\u0435\u043C \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043E");
    }
    const [rd] = await tx`insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, warehouse_to,
                                                base_doc_id, created_by, posted_at)
                          values (${ctx.tenantId}, ${d.company_id}, 'transfer_receive', now(), 'posted', ${transit},
                                  ${d.warehouse_to}, ${id}, ${ctx.userId}, now()) returning id, doc_date`;
    const reqs = [];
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
        reqs.push({ warehouseId: transit, itemId: m.item_id, qty: -(q - take), cost: c - takeCost, batch: m.batch_id });
        shortage += c - takeCost;
      }
    }
    await applyMoves(tx, ctx.tenantId, rd.id, rd.doc_date, reqs);
    await onTransferReceive(tx, ctx, d, rd.id, got, sent);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "receive",
      objectType: "doc",
      objectId: rd.id,
      after: { transfer_id: id, shortage_cost: shortage }
    });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: rd.id, type: "transfer_receive", shortage_cost: shortage });
    return { id: rd.id, shortage_cost: shortage };
  });
}
var MANUAL_TYPES, isUuid5 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
var init_docs = __esm(() => {
  init_db();
  init_auth();
  init_qty();
  init_ledger();
  init_units();
  MANUAL_TYPES = ["receipt", "write_off", "transfer", "return_to_supplier", "surplus", "opening"];
});

// src/server.ts
init_db();

// src/migrate.ts
init_db();

// migrations/001_core.sql
var _001_core_default = `-- \u042F\u0434\u0440\u043E QR ERP: \u043E\u0431\u0449\u0438\u0435 \u0441\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438 \u0434\u043B\u044F \u0432\u0441\u0435\u0445 \u043C\u043E\u0434\u0443\u043B\u0435\u0439.
-- \u041F\u0440\u0430\u0432\u0438\u043B\u0430 (\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \xABQR ERP: \u0430\u0440\u0445\u0438\u0442\u0435\u043A\u0442\u0443\u0440\u0430 \u0438 \u043C\u043E\u0434\u0443\u043B\u0438\xBB): UUID, tenant_id + company_id
-- \u043D\u0430 \u0434\u0435\u043B\u043E\u0432\u044B\u0445 \u0441\u0442\u0440\u043E\u043A\u0430\u0445, \u0441\u0443\u043C\u043C\u044B \u0446\u0435\u043B\u044B\u043C \u0447\u0438\u0441\u043B\u043E\u043C \u0432 \u0433\u044F\u043F\u0438\u043A\u0430\u0445, \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u0430 numeric(18,3).

create extension if not exists pgcrypto;
create schema if not exists core;

create table core.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table core.companies (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  voen text,
  -- \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B \u0441 \u0434\u0430\u0442\u043E\u0439 \u043D\u0435 \u043F\u043E\u0437\u0436\u0435 \u044D\u0442\u043E\u0439 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446
  closed_until timestamptz,
  unique (tenant_id, id)
);

create table core.business_units (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  unique (tenant_id, id)
);

create table core.locations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  company_id uuid not null,
  code text not null,
  name text not null,
  unique (tenant_id, code),
  unique (tenant_id, id),
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id)
);

create table core.users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  role text not null check (role in ('owner','manager','storekeeper','cashier','device')),
  unique (tenant_id, id)
);

create table core.api_tokens (
  token_hash text primary key,
  tenant_id uuid not null references core.tenants(id),
  user_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references core.users(tenant_id, id)
);

create table core.partners (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  name text not null,
  voen text,
  kind text not null default 'supplier' check (kind in ('supplier','customer','both')),
  unique (tenant_id, id)
);

create table core.items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  code text not null,
  name text not null,
  kind text not null check (kind in ('goods','ingredient','semi','dish','service','consumable','tare','kit')),
  base_uom text not null,
  unique (tenant_id, code),
  unique (tenant_id, id)
);

create table core.item_packs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null,
  name text not null,
  factor numeric(18,3) not null check (factor > 0),
  unique (tenant_id, id),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

create table core.barcodes (
  tenant_id uuid not null,
  code text not null,
  item_id uuid not null,
  pack_id uuid,
  kind text not null default 'ean' check (kind in ('ean','internal','weight')),
  primary key (tenant_id, code),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

-- \u041F\u0440\u0435\u0444\u0438\u043A\u0441\u044B \u0432\u0435\u0441\u043E\u0432\u044B\u0445 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u043E\u0432 (EAN-13 \u0432\u0438\u0434\u0430 PP CCCCC WWWWW K)
create table core.settings (
  tenant_id uuid not null references core.tenants(id),
  key text not null,
  value jsonb not null,
  primary key (tenant_id, key)
);

create table core.audit_log (
  id bigserial primary key,
  tenant_id uuid not null,
  module text not null,
  user_id uuid,
  action text not null,
  object_type text not null,
  object_id uuid,
  before jsonb,
  after jsonb,
  at timestamptz not null default now()
);
create index on core.audit_log (tenant_id, object_id);

create table core.webhooks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references core.tenants(id),
  url text not null,
  secret text not null,
  events text[] not null
);

create table core.outbox (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  module text not null,
  event text not null check (event ~ '^[a-z]+\\.[a-z_]+\\.[a-z_]+$'),
  payload jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

create table core.outbox_deliveries (
  outbox_id uuid not null references core.outbox(id),
  webhook_id uuid not null references core.webhooks(id),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  delivered_at timestamptz,
  last_error text,
  primary key (outbox_id, webhook_id)
);
create index on core.outbox_deliveries (next_attempt_at) where delivered_at is null;

-- \u0416\u0443\u0440\u043D\u0430\u043B \u0430\u0443\u0434\u0438\u0442\u0430 \u0442\u043E\u043B\u044C\u043A\u043E \u0434\u043E\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F
create function core.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger audit_log_append_only before update or delete on core.audit_log
  for each row execute function core.forbid_change();
`;

// migrations/002_wh.sql
var _002_wh_default = `-- \u041C\u043E\u0434\u0443\u043B\u044C \u0441\u043A\u043B\u0430\u0434\u0430. \u041E\u0441\u0442\u0430\u0442\u043E\u043A = \u0441\u0443\u043C\u043C\u0430 wh.moves; wh.balances \u0438 wh.batch_stock \u2014
-- \u0443\u0441\u043A\u043E\u0440\u0438\u0442\u0435\u043B\u0438, \u043A\u043E\u0442\u043E\u0440\u044B\u0435 \u043C\u0435\u043D\u044F\u044E\u0442\u0441\u044F \u0432 \u0442\u043E\u0439 \u0436\u0435 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438, \u0447\u0442\u043E \u0438 \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u044F.
create schema if not exists wh;

create table wh.warehouses (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  location_id uuid,
  name text not null,
  kind text not null check (kind in ('store','bar','kitchen','central','van','employee','transit')),
  -- \u0441\u043A\u043B\u0430\u0434, \u0441 \u043A\u043E\u0442\u043E\u0440\u043E\u0433\u043E \u0441\u043F\u0438\u0441\u044B\u0432\u0430\u044E\u0442\u0441\u044F \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u044D\u0442\u043E\u0439 \u0442\u043E\u0447\u043A\u0438
  sales_default boolean not null default false,
  unique (tenant_id, id),
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id),
  foreign key (tenant_id, location_id) references core.locations(tenant_id, id)
);
create unique index on wh.warehouses (location_id) where sales_default;
create unique index on wh.warehouses (tenant_id, company_id) where kind = 'transit';

create table wh.item_settings (
  item_id uuid primary key references core.items(id),
  tenant_id uuid not null,
  is_alcohol boolean not null default false,
  abv numeric(5,2),
  track_batches boolean not null default false,
  track_expiry boolean not null default false
);

create table wh.recipes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null,
  valid_from timestamptz not null,
  yield_qty numeric(18,3) not null check (yield_qty > 0),
  unique (item_id, valid_from),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

create table wh.recipe_lines (
  recipe_id uuid not null references wh.recipes(id) on delete cascade,
  component_item_id uuid not null references core.items(id),
  qty_net numeric(18,3) not null check (qty_net > 0),
  qty_gross numeric(18,3) not null check (qty_gross >= qty_net),
  primary key (recipe_id, component_item_id)
);

create table wh.reasons (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  code text not null,
  name text not null,
  unique (tenant_id, code)
);

create table wh.docs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  business_unit_id uuid,
  type text not null check (type in ('receipt','write_off','transfer','transfer_receive','return_to_supplier',
                                     'surplus','opening','sale','sale_return','count_adjust')),
  number bigserial,
  doc_date timestamptz not null,
  status text not null default 'draft' check (status in ('draft','posted','cancelled','held')),
  warehouse_from uuid,
  warehouse_to uuid,
  partner_id uuid,
  reason_id uuid references wh.reasons(id),
  order_ref text,
  base_doc_id uuid references wh.docs(id),
  source text not null default 'manual' check (source in ('manual','pos','wolt','bolt','api')),
  external_id text,
  payload_hash text,
  payload jsonb,              -- \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0439 \u0447\u0435\u043A \u043A\u0430\u0441\u0441\u044B, \u0434\u043B\u044F \u043E\u0442\u043B\u043E\u0436\u0435\u043D\u043D\u044B\u0445 \u0438 \u0440\u0430\u0437\u0431\u043E\u0440\u0430
  created_by uuid,
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  cancelled_at timestamptz,
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id),
  foreign key (tenant_id, warehouse_from) references wh.warehouses(tenant_id, id),
  foreign key (tenant_id, warehouse_to) references wh.warehouses(tenant_id, id),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id),
  check (warehouse_from is null or warehouse_to is null or warehouse_from <> warehouse_to)
);
create unique index docs_external on wh.docs (tenant_id, source, external_id) where external_id is not null;

create table wh.doc_lines (
  id uuid primary key default gen_random_uuid(),
  doc_id uuid not null references wh.docs(id),
  tenant_id uuid not null,
  line_no int not null,
  item_id uuid not null,
  pack_id uuid,
  qty numeric(18,3) not null check (qty > 0),
  qty_base numeric(18,3) not null check (qty_base > 0),
  price bigint,              -- \u0433\u044F\u043F\u0438\u043A\u0438 \u0437\u0430 \u0435\u0434\u0438\u043D\u0438\u0446\u0443 \u0441\u0442\u0440\u043E\u043A\u0438
  lot_no text,
  expires_at date,
  received_qty numeric(18,3), -- \u0434\u043B\u044F \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0439
  return_to_stock boolean,    -- \u0434\u043B\u044F \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u043E\u0432 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F
  unique (doc_id, line_no),
  foreign key (tenant_id, item_id) references core.items(tenant_id, id)
);

create table wh.batches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null references core.items(id),
  partner_id uuid,
  lot_no text,
  received_at timestamptz not null,
  expires_at date,
  unit_cost numeric(18,4)
);

create table wh.moves (
  id bigserial primary key,
  tenant_id uuid not null,
  doc_id uuid not null references wh.docs(id),
  line_id uuid references wh.doc_lines(id),
  item_id uuid not null,
  warehouse_id uuid not null,
  batch_id uuid references wh.batches(id),
  qty numeric(18,3) not null check (qty <> 0),
  cost bigint not null,       -- \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u0438 \u043E\u0441\u0442\u0430\u0442\u043A\u0430, \u0433\u044F\u043F\u0438\u043A\u0438
  moved_at timestamptz not null,
  reverses bigint references wh.moves(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (tenant_id, warehouse_id) references wh.warehouses(tenant_id, id)
);
create index on wh.moves (warehouse_id, item_id, moved_at);
create index on wh.moves (doc_id);
create trigger moves_append_only before update or delete on wh.moves
  for each row execute function core.forbid_change();

create table wh.balances (
  tenant_id uuid not null,
  warehouse_id uuid not null,
  item_id uuid not null,
  qty numeric(18,3) not null default 0,
  cost bigint not null default 0,
  last_unit_cost numeric(18,4),
  primary key (warehouse_id, item_id)
);

create table wh.batch_stock (
  tenant_id uuid not null,
  warehouse_id uuid not null,
  batch_id uuid not null references wh.batches(id),
  item_id uuid not null,
  qty numeric(18,3) not null default 0,
  primary key (warehouse_id, batch_id)
);

create table wh.stock_rules (
  tenant_id uuid not null,
  warehouse_id uuid not null,
  item_id uuid not null,
  min_qty numeric(18,3),
  max_qty numeric(18,3),
  primary key (warehouse_id, item_id)
);

create table wh.counts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  warehouse_id uuid not null,
  status text not null default 'open' check (status in ('open','completed','cancelled')),
  blind boolean not null default false,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  result_doc_id uuid references wh.docs(id),
  foreign key (tenant_id, warehouse_id) references wh.warehouses(tenant_id, id)
);
create unique index one_open_count on wh.counts (warehouse_id) where status = 'open';

create table wh.count_lines (
  count_id uuid not null references wh.counts(id),
  item_id uuid not null,
  counted_qty numeric(18,3) not null check (counted_qty >= 0),
  counted_at timestamptz not null,
  primary key (count_id, item_id)
);

-- \u0421\u0442\u0440\u043E\u043A\u0438 \u043F\u0440\u043E\u0434\u0430\u0436 \u0441 \u043D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u043C \u0442\u043E\u0432\u0430\u0440\u043E\u043C: \u0447\u0435\u043A \u043D\u0435 \u0442\u0435\u0440\u044F\u0435\u0442\u0441\u044F, \u0441\u0442\u0440\u043E\u043A\u0430 \u0436\u0434\u0451\u0442 \u0440\u0430\u0437\u0431\u043E\u0440\u0430
create table wh.unmatched_sale_lines (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  doc_id uuid not null references wh.docs(id),
  product_code text not null,
  qty numeric(18,3) not null,
  problem text not null,
  created_at timestamptz not null default now()
);
`;

// migrations/003_reports.sql
var _003_reports_default = `-- \u0421\u0443\u043C\u043C\u0430 \u0441\u0442\u0440\u043E\u043A\u0438 \u0447\u0435\u043A\u0430 (\u0433\u044F\u043F\u0438\u043A\u0438, \u043F\u043E\u0441\u043B\u0435 \u0441\u043A\u0438\u0434\u043E\u043A) \u2014 \u0434\u043B\u044F \u043E\u0442\u0447\u0451\u0442\u0430 \u043E \u043C\u0430\u0440\u0436\u0435. \u0423 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430 \u2014 \u0434\u043E\u043B\u044F \u0441\u0443\u043C\u043C\u044B \u043F\u0440\u043E\u0434\u0430\u043D\u043D\u043E\u0439 \u0441\u0442\u0440\u043E\u043A\u0438.
alter table wh.doc_lines add column amount bigint check (amount >= 0);
create index on wh.docs (tenant_id, type, doc_date);
create index on wh.moves (line_id);
`;

// migrations/004_purchasing.sql
var _004_purchasing_default = `-- \u0426\u0435\u043D\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u0438 \u0444\u043E\u0442\u043E \u0442\u043E\u0432\u0430\u0440\u0430, \u0437\u0430\u043A\u0430\u0437\u044B \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430\u043C, \u043E\u043F\u043B\u0430\u0442\u044B \u043A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u0430\u043C
alter table core.items add column sale_price bigint check (sale_price >= 0);
alter table core.items add column photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,'));

create table wh.purchase_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  number bigserial,
  partner_id uuid not null,
  warehouse_id uuid not null,
  status text not null default 'open' check (status in ('open','closed','cancelled')),
  expected_at date,
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id),
  foreign key (tenant_id, warehouse_id) references wh.warehouses(tenant_id, id)
);
create index on wh.purchase_orders (tenant_id, status);
create table wh.purchase_order_lines (
  order_id uuid not null references wh.purchase_orders(id),
  line_no int not null,
  item_id uuid not null references core.items(id),
  qty numeric(18,3) not null check (qty > 0),
  price bigint not null check (price >= 0),
  primary key (order_id, line_no)
);
alter table wh.docs add column purchase_order_id uuid references wh.purchase_orders(id);
create index on wh.docs (purchase_order_id) where purchase_order_id is not null;

create table core.payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  company_id uuid not null,
  partner_id uuid not null,
  direction text not null default 'out' check (direction in ('out','in')),
  amount bigint not null check (amount > 0),
  paid_at timestamptz not null,
  method text not null default 'bank' check (method in ('bank','cash','card')),
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id),
  foreign key (tenant_id, company_id) references core.companies(tenant_id, id)
);
create index on core.payments (tenant_id, partner_id);
`;

// migrations/005_units.sql
var _005_units_default = `-- \u0423\u0447\u0451\u0442 \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C: \u0443 \u043A\u0430\u0436\u0434\u043E\u0439 \u0435\u0434\u0438\u043D\u0438\u0446\u044B \u0442\u0435\u0445\u043D\u0438\u043A\u0438, \u043C\u0435\u0431\u0435\u043B\u0438, \u0438\u043D\u0441\u0442\u0440\u0443\u043C\u0435\u043D\u0442\u0430 \u0441\u0432\u043E\u0439 \u043D\u043E\u043C\u0435\u0440, \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u0438 \u0438\u0441\u0442\u043E\u0440\u0438\u044F
alter table core.items add column track_units boolean not null default false;
alter table wh.doc_lines add column units jsonb;

create table core.counters (
  tenant_id uuid not null,
  key text not null,
  value bigint not null,
  primary key (tenant_id, key)
);

create table wh.units (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null references core.items(id),
  inv_no text not null,
  serial_no text,
  condition text not null default 'new'
    check (condition in ('new','used','needs_repair','in_repair','broken','written_off','returned','voided')),
  warehouse_id uuid references wh.warehouses(id),
  cost bigint check (cost >= 0),
  photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,')),
  note text,
  warranty_until date,
  attrs jsonb not null default '{}',
  created_doc_id uuid references wh.docs(id),
  created_at timestamptz not null default now(),
  unique (tenant_id, inv_no)
);
create unique index units_serial on wh.units (tenant_id, item_id, serial_no) where serial_no is not null and condition <> 'voided';
create index on wh.units (tenant_id, item_id, warehouse_id);

create table wh.unit_events (
  id bigserial primary key,
  tenant_id uuid not null,
  unit_id uuid not null references wh.units(id),
  at timestamptz not null default clock_timestamp(),
  kind text not null check (kind in ('created','moved','condition','written_off','returned','cancelled','edited')),
  doc_id uuid references wh.docs(id),
  from_condition text,
  to_condition text,
  from_warehouse uuid,
  to_warehouse uuid,
  reason text,
  photo text,
  user_id uuid
);
create index on wh.unit_events (unit_id, id);
create index on wh.unit_events (doc_id) where doc_id is not null;
create trigger unit_events_append_only before update or delete on wh.unit_events for each row execute function core.forbid_change();
`;

// migrations/006_repairs.sql
var _006_repairs_default = `-- \u0420\u0435\u043C\u043E\u043D\u0442 \u0438 \u043F\u043B\u0430\u043D\u043E\u0432\u043E\u0435 \u043E\u0431\u0441\u043B\u0443\u0436\u0438\u0432\u0430\u043D\u0438\u0435 (\u0422\u041E) \u0442\u0435\u0445\u043D\u0438\u043A\u0438: \u0437\u0430\u044F\u0432\u043A\u0438, \u043C\u0430\u0441\u0442\u0435\u0440 \u0438\u043B\u0438 \u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A, \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u0438 \u0441\u043E \u0441\u043A\u043B\u0430\u0434\u0430, \u0440\u0430\u0441\u0445\u043E\u0434\u044B, \u0433\u0440\u0430\u0444\u0438\u043A\u0438 \u0422\u041E
alter table wh.unit_events drop constraint unit_events_kind_check;
alter table wh.unit_events add constraint unit_events_kind_check
  check (kind in ('created','moved','condition','written_off','returned','cancelled','edited','repair','meter'));
alter table wh.unit_events add column repair_id uuid;
alter table wh.units add column meter numeric(14,1) check (meter >= 0);
alter table core.items add column meter_unit text check (meter_unit in ('h','km','cycles'));

create table wh.maint_plans (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  item_id uuid not null references core.items(id),
  name text not null check (length(name) between 1 and 200),
  every_days int check (every_days between 1 and 3650),
  every_meter numeric(14,1) check (every_meter > 0),
  warn_days int not null default 7 check (warn_days between 0 and 365),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  check (every_days is not null or every_meter is not null)
);
create index on wh.maint_plans (tenant_id, item_id);

create table wh.repairs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  number bigint not null,
  unit_id uuid not null references wh.units(id),
  kind text not null default 'repair' check (kind in ('repair','maintenance')),
  plan_id uuid references wh.maint_plans(id),
  status text not null default 'open' check (status in ('open','in_work','done','cancelled')),
  problem text not null check (length(problem) between 1 and 2000),
  photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,')),
  performer text check (performer in ('own','contractor')),
  master_id uuid references core.users(id),
  partner_id uuid,
  due_on date,
  under_warranty boolean not null default false,
  prev_condition text,
  started_at timestamptz,
  finished_at timestamptz,
  labor_cost bigint not null default 0 check (labor_cost >= 0),
  result text,
  result_condition text,
  meter numeric(14,1) check (meter >= 0),
  cancel_reason text,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (tenant_id, number),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id)
);
create unique index repairs_one_open on wh.repairs (unit_id) where status in ('open','in_work');
create index on wh.repairs (tenant_id, status, created_at);
create index on wh.repairs (tenant_id, partner_id) where partner_id is not null;
create index on wh.repairs (plan_id, unit_id, finished_at) where status = 'done';

create table wh.repair_parts (
  repair_id uuid not null references wh.repairs(id),
  doc_id uuid not null references wh.docs(id),
  primary key (repair_id, doc_id)
);
create index on wh.repair_parts (doc_id);
`;

// migrations/007_issues.sql
var _007_issues_default = `-- \u0412\u044B\u0434\u0430\u0447\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0438 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430\u043C \u0438 \u043D\u0430 \u043E\u0431\u044A\u0435\u043A\u0442\u044B \u0441 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u043E\u043C. \u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043E\u0441\u0442\u0430\u0451\u0442\u0441\u044F \u043D\u0430 \u043E\u0441\u0442\u0430\u0442\u043A\u0435 \u0441\u0432\u043E\u0435\u0433\u043E \u0441\u043A\u043B\u0430\u0434\u0430, \u0443 \u043D\u0435\u0451 \u043F\u043E\u044F\u0432\u043B\u044F\u0435\u0442\u0441\u044F \u0434\u0435\u0440\u0436\u0430\u0442\u0435\u043B\u044C.
alter table wh.unit_events drop constraint unit_events_kind_check;
alter table wh.unit_events add constraint unit_events_kind_check
  check (kind in ('created','moved','condition','written_off','returned','cancelled','edited','repair','meter','issued','back','lost'));
alter table wh.unit_events add column issue_id uuid;

create table wh.sites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  name text not null check (length(name) between 1 and 200),
  address text,
  partner_id uuid,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, partner_id) references core.partners(tenant_id, id)
);
create unique index sites_name on wh.sites (tenant_id, lower(name));

create table wh.issues (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  number bigint not null,
  user_id uuid references core.users(id),
  site_id uuid references wh.sites(id),
  due_back date,
  note text,
  from_issue_id uuid references wh.issues(id),
  status text not null default 'open' check (status in ('open','closed')),
  issued_by uuid,
  issued_at timestamptz not null default now(),
  ack_at timestamptz,
  closed_at timestamptz,
  unique (tenant_id, number),
  check (user_id is not null or site_id is not null)
);
create index on wh.issues (tenant_id, status, issued_at);
create index on wh.issues (tenant_id, user_id) where user_id is not null;
create index on wh.issues (tenant_id, site_id) where site_id is not null;

create table wh.issue_lines (
  id bigserial primary key,
  issue_id uuid not null references wh.issues(id),
  unit_id uuid not null references wh.units(id),
  warehouse_id uuid references wh.warehouses(id),
  closed_at timestamptz,
  close_kind text check (close_kind in ('returned','transferred','lost')),
  return_condition text,
  return_note text,
  return_photo text check (return_photo is null or (length(return_photo) <= 400000 and return_photo ~ '^data:image/(jpeg|png|webp);base64,')),
  closed_by uuid,
  repair_id uuid references wh.repairs(id),
  unique (issue_id, unit_id),
  check ((closed_at is null) = (close_kind is null))
);
create unique index issue_lines_one_open on wh.issue_lines (unit_id) where closed_at is null;
`;

// src/migrate.ts
var MIGRATIONS = [
  ["001_core.sql", _001_core_default],
  ["002_wh.sql", _002_wh_default],
  ["003_reports.sql", _003_reports_default],
  ["004_purchasing.sql", _004_purchasing_default],
  ["005_units.sql", _005_units_default],
  ["006_repairs.sql", _006_repairs_default],
  ["007_issues.sql", _007_issues_default]
];
async function migrate(sql) {
  await sql.unsafe(`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await sql`select name from public.schema_migrations`).map((r) => r.name));
  for (const [f, text] of MIGRATIONS) {
    if (done.has(f))
      continue;
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into public.schema_migrations (name) values (${f})`;
    });
  }
}
if (false) {}

// src/http.ts
init_auth();

// src/core/admin.ts
init_db();
init_auth();
init_qty();
var KINDS = ["goods", "ingredient", "semi", "dish", "service", "consumable", "tare", "kit"];
var WH_KINDS = ["store", "bar", "kitchen", "central", "van", "employee"];
var isUuid = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
var str = (v, name, max = 200) => {
  if (typeof v !== "string" || !v.trim() || v.length > max)
    throw new HttpError(400, "bad_field", `\u041F\u043E\u043B\u0435 ${name} \u043E\u0431\u044F\u0437\u0430\u0442\u0435\u043B\u044C\u043D\u043E`);
  return v.trim();
};
async function own(tx, table, tenantId, id, what) {
  if (!isUuid(id))
    throw new HttpError(400, "bad_ref", `\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E: ${what}`);
  const rows = await tx.unsafe(`select id from ${table} where tenant_id = $1 and id = $2`, [tenantId, id]);
  if (!rows.length)
    throw new HttpError(400, "bad_ref", `\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E: ${what}`);
}
async function insertTenant(tx, name, ownerName, givenToken) {
  if (givenToken !== undefined && givenToken.length < 32)
    throw new Error("bootstrap token too short");
  const [t] = await tx`insert into core.tenants (name) values (${name}) returning id`;
  const [u] = await tx`insert into core.users (tenant_id, name, role) values (${t.id}, ${ownerName}, 'owner') returning id`;
  const token = givenToken ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  await tx`insert into core.api_tokens (token_hash, tenant_id, user_id) values (${await hashToken(token)}, ${t.id}, ${u.id})`;
  return { tenantId: t.id, userId: u.id, token };
}
async function bootstrapIfEmpty(sql, name, ownerName, token) {
  if (token.length < 32)
    throw new Error("bootstrap token too short");
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(4242001)`;
    const [{ n }] = await tx`select count(*)::int as n from core.tenants`;
    if (n > 0)
      return false;
    await insertTenant(tx, name, ownerName, token);
    return true;
  });
}
async function createUser(sql, ctx, b) {
  requireRole(ctx, "owner");
  if (!["owner", "manager", "storekeeper", "cashier", "device"].includes(b?.role))
    throw new HttpError(400, "bad_role", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u0440\u043E\u043B\u044C");
  return sql.begin(async (tx) => {
    const [u] = await tx`insert into core.users (tenant_id, name, role) values (${ctx.tenantId}, ${str(b.name, "name")}, ${b.role}) returning id`;
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await tx`insert into core.api_tokens (token_hash, tenant_id, user_id) values (${await hashToken(token)}, ${ctx.tenantId}, ${u.id})`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "user", objectId: u.id, after: { role: b.role } });
    return { id: u.id, token };
  });
}
async function createCompany(sql, ctx, b) {
  requireRole(ctx, "owner");
  const [c] = await sql`insert into core.companies (tenant_id, name, voen) values (${ctx.tenantId}, ${str(b?.name, "name")}, ${b.voen ?? null}) returning id`;
  return { id: c.id };
}
async function closePeriod(sql, ctx, id, b) {
  requireRole(ctx, "owner");
  const until = b?.closed_until === null ? null : new Date(b?.closed_until);
  if (until && Number.isNaN(until.getTime()))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, id, "\u044E\u0440\u043B\u0438\u0446\u043E");
    await tx`update core.companies set closed_until = ${until} where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "close_period", objectType: "company", objectId: id, after: b });
    return { id, closed_until: until };
  });
}
async function createLocation(sql, ctx, b) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, b?.company_id, "\u044E\u0440\u043B\u0438\u0446\u043E");
    const [l] = await tx`insert into core.locations (tenant_id, company_id, code, name)
                         values (${ctx.tenantId}, ${b.company_id}, ${str(b.code, "code", 50)}, ${str(b.name, "name")})
                         on conflict (tenant_id, code) do nothing returning id`;
    if (!l)
      throw new HttpError(409, "duplicate", "\u0422\u043E\u0447\u043A\u0430 \u0441 \u0442\u0430\u043A\u0438\u043C \u043A\u043E\u0434\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    return { id: l.id };
  });
}
async function createWarehouse(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (!WH_KINDS.includes(b?.kind))
    throw new HttpError(400, "bad_kind", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \u0441\u043A\u043B\u0430\u0434\u0430");
  return sql.begin(async (tx) => {
    await own(tx, "core.companies", ctx.tenantId, b.company_id, "\u044E\u0440\u043B\u0438\u0446\u043E");
    if (b.location_id) {
      const [l] = await tx`select company_id from core.locations where tenant_id = ${ctx.tenantId} and id = ${b.location_id}`;
      if (!l)
        throw new HttpError(400, "bad_ref", "\u0422\u043E\u0447\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
      if (l.company_id !== b.company_id)
        throw new HttpError(400, "company_mismatch", "\u0422\u043E\u0447\u043A\u0430 \u043F\u0440\u0438\u043D\u0430\u0434\u043B\u0435\u0436\u0438\u0442 \u0434\u0440\u0443\u0433\u043E\u043C\u0443 \u044E\u0440\u043B\u0438\u0446\u0443");
    }
    if (b.sales_default && !b.location_id)
      throw new HttpError(400, "bad_field", "\u0421\u043A\u043B\u0430\u0434 \u043F\u0440\u043E\u0434\u0430\u0436 \u0434\u043E\u043B\u0436\u0435\u043D \u0431\u044B\u0442\u044C \u043F\u0440\u0438\u0432\u044F\u0437\u0430\u043D \u043A \u0442\u043E\u0447\u043A\u0435");
    const [w] = await tx`insert into wh.warehouses (tenant_id, company_id, location_id, name, kind, sales_default)
                         values (${ctx.tenantId}, ${b.company_id}, ${b.location_id ?? null}, ${str(b.name, "name")}, ${b.kind}, ${!!b.sales_default})
                         returning id`;
    return { id: w.id };
  });
}
async function createPartner(sql, ctx, b) {
  requireRole(ctx, "manager");
  const kind = b?.kind ?? "supplier";
  if (!["supplier", "customer", "both"].includes(kind))
    throw new HttpError(400, "bad_kind", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \u043A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u0430");
  const [p] = await sql`insert into core.partners (tenant_id, name, voen, kind) values (${ctx.tenantId}, ${str(b.name, "name")}, ${b.voen ?? null}, ${kind}) returning id`;
  return { id: p.id };
}
async function createItem(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (!KINDS.includes(b?.kind))
    throw new HttpError(400, "bad_kind", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \u0442\u043E\u0432\u0430\u0440\u0430");
  return inTx(sql, async (tx) => {
    if (b.track_units && (b.track_batches || b.track_expiry))
      throw new HttpError(400, "bad_field", "\u0422\u043E\u0432\u0430\u0440 \u0441 \u0443\u0447\u0451\u0442\u043E\u043C \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C \u043D\u0435 \u0432\u0435\u0434\u0451\u0442\u0441\u044F \u043F\u0430\u0440\u0442\u0438\u044F\u043C\u0438 \u0441\u043E \u0441\u0440\u043E\u043A\u043E\u043C \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438");
    const [i] = await tx`insert into core.items (tenant_id, code, name, kind, base_uom, track_units)
                         values (${ctx.tenantId}, ${str(b.code, "code", 64)}, ${str(b.name, "name")}, ${b.kind}, ${str(b.base_uom, "base_uom", 16)}, ${!!b.track_units})
                         on conflict (tenant_id, code) do nothing returning id`;
    if (!i)
      throw new HttpError(409, "duplicate", "\u0422\u043E\u0432\u0430\u0440 \u0441 \u0442\u0430\u043A\u0438\u043C \u043A\u043E\u0434\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    await tx`insert into wh.item_settings (item_id, tenant_id, is_alcohol, abv, track_batches, track_expiry)
             values (${i.id}, ${ctx.tenantId}, ${!!b.is_alcohol}, ${b.abv ?? null}, ${!!b.track_batches}, ${!!b.track_expiry})`;
    for (const p of b.packs ?? []) {
      const f = toMilli(p.factor);
      if (f <= 0)
        throw new HttpError(400, "bad_factor", "\u041A\u043E\u044D\u0444\u0444\u0438\u0446\u0438\u0435\u043D\u0442 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438 \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      const [pk] = await tx`insert into core.item_packs (tenant_id, item_id, name, factor)
                            values (${ctx.tenantId}, ${i.id}, ${str(p.name, "pack.name")}, ${fromMilli(f)}) returning id`;
      if (p.barcode)
        await addBarcode(tx, ctx.tenantId, i.id, pk.id, p.barcode, "ean");
    }
    for (const code of b.barcodes ?? [])
      await addBarcode(tx, ctx.tenantId, i.id, null, code, "ean");
    if (b.weight_code)
      await addBarcode(tx, ctx.tenantId, i.id, null, b.weight_code, "weight");
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "item", objectId: i.id, after: b });
    const packs = await tx`select id, name, factor from core.item_packs where item_id = ${i.id} order by name`;
    return { id: i.id, packs };
  });
}
async function addBarcode(tx, tenantId, itemId, packId, code, kind) {
  const c = str(code, "barcode", 32);
  const [r] = await tx`insert into core.barcodes (tenant_id, code, item_id, pack_id, kind) values (${tenantId}, ${c}, ${itemId}, ${packId}, ${kind})
                       on conflict do nothing returning code`;
  if (!r)
    throw new HttpError(409, "duplicate_barcode", `\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434 ${c} \u0443\u0436\u0435 \u0437\u0430\u043D\u044F\u0442`);
}
async function createReason(sql, ctx, b) {
  requireRole(ctx, "manager");
  const [r] = await sql`insert into wh.reasons (tenant_id, code, name) values (${ctx.tenantId}, ${str(b?.code, "code", 50)}, ${str(b.name, "name")})
                        on conflict (tenant_id, code) do update set name = excluded.name returning id`;
  return { id: r.id };
}
async function putStockRule(sql, ctx, b) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    await own(tx, "wh.warehouses", ctx.tenantId, b?.warehouse_id, "\u0441\u043A\u043B\u0430\u0434");
    await own(tx, "core.items", ctx.tenantId, b.item_id, "\u0442\u043E\u0432\u0430\u0440");
    const min = b.min_qty == null ? null : fromMilli(toMilli(b.min_qty));
    const max = b.max_qty == null ? null : fromMilli(toMilli(b.max_qty));
    await tx`insert into wh.stock_rules (tenant_id, warehouse_id, item_id, min_qty, max_qty)
             values (${ctx.tenantId}, ${b.warehouse_id}, ${b.item_id}, ${min}, ${max})
             on conflict (warehouse_id, item_id) do update set min_qty = excluded.min_qty, max_qty = excluded.max_qty`;
    return { ok: true };
  });
}
async function putSetting(sql, ctx, key, value) {
  requireRole(ctx, "manager");
  if (key !== "weight_barcode_prefixes")
    throw new HttpError(400, "bad_key", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u043D\u0430\u0441\u0442\u0440\u043E\u0439\u043A\u0430");
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && /^2\d$/.test(v)))
    throw new HttpError(400, "bad_value", "\u041F\u0440\u0435\u0444\u0438\u043A\u0441\u044B \u0432\u0435\u0441\u043E\u0432\u044B\u0445 \u043A\u043E\u0434\u043E\u0432: \u0441\u0442\u0440\u043E\u043A\u0438 \u043E\u0442 20 \u0434\u043E 29");
  await sql`insert into core.settings (tenant_id, key, value) values (${ctx.tenantId}, ${key}, ${JSON.stringify(value)}::text::jsonb)
            on conflict (tenant_id, key) do update set value = excluded.value`;
  return { ok: true };
}
async function createWebhook(sql, ctx, b) {
  requireRole(ctx, "owner");
  let u;
  try {
    u = new URL(b?.url);
  } catch {
    throw new HttpError(400, "bad_url", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0430\u0434\u0440\u0435\u0441");
  }
  if (u.protocol !== "https:" && !(process.env.ALLOW_HTTP_WEBHOOKS === "1" && u.protocol === "http:"))
    throw new HttpError(400, "bad_url", "\u0422\u043E\u043B\u044C\u043A\u043E https");
  if (!Array.isArray(b.events) || !b.events.length || !b.events.every((e) => typeof e === "string"))
    throw new HttpError(400, "bad_events", "\u041D\u0443\u0436\u0435\u043D \u0441\u043F\u0438\u0441\u043E\u043A \u0441\u043E\u0431\u044B\u0442\u0438\u0439");
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const [w] = await sql`insert into core.webhooks (tenant_id, url, secret, events) values (${ctx.tenantId}, ${u.toString()}, ${secret}, ${b.events}) returning id`;
  return { id: w.id, secret };
}

// src/http.ts
init_qty();
init_docs();

// src/wh/sales.ts
init_auth();
init_qty();
init_ledger();
init_docs();
var STOCKED = new Set(["goods", "ingredient", "semi", "consumable", "tare"]);
var SOURCES = new Set(["pos", "wolt", "bolt", "api"]);
var MAX_DEPTH = 8;
async function stableHash(v) {
  const s = JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Buffer.from(buf).toString("hex");
}
async function explode(tx, tenantId, itemId, kind, qty, at, depth = 0, path = []) {
  if (depth > MAX_DEPTH || path.includes(itemId))
    return { problem: "recipe_cycle" };
  const [r] = await tx`select id, yield_qty from wh.recipes
                       where tenant_id = ${tenantId} and item_id = ${itemId} and valid_from <= ${at}
                       order by valid_from desc limit 1`;
  const parts = new Map;
  if (!r) {
    if (STOCKED.has(kind)) {
      parts.set(itemId, qty);
      return { parts };
    }
    if (kind === "service")
      return { parts };
    return { problem: "no_recipe" };
  }
  const yieldQ = toMilli(r.yield_qty);
  const lines = await tx`select l.component_item_id, l.qty_gross, i.kind from wh.recipe_lines l
                         join core.items i on i.id = l.component_item_id where l.recipe_id = ${r.id}
                         order by l.component_item_id`;
  for (const l of lines) {
    const need = mulDiv(qty, toMilli(l.qty_gross), yieldQ);
    if (need === 0)
      continue;
    if (l.kind === "dish" || l.kind === "kit") {
      const sub = await explode(tx, tenantId, l.component_item_id, l.kind, need, at, depth + 1, [...path, itemId]);
      if ("problem" in sub)
        return sub;
      for (const [k, v] of sub.parts)
        parts.set(k, (parts.get(k) ?? 0) + v);
    } else {
      parts.set(l.component_item_id, (parts.get(l.component_item_id) ?? 0) + need);
    }
  }
  return { parts };
}
function validateSale(b) {
  if (!b || !SOURCES.has(b.source))
    throw new HttpError(400, "bad_source", "source: pos, wolt, bolt \u0438\u043B\u0438 api");
  if (typeof b.external_id !== "string" || !b.external_id.trim() || b.external_id.length > 100)
    throw new HttpError(400, "bad_external_id", "\u041D\u0443\u0436\u0435\u043D \u043D\u043E\u043C\u0435\u0440 \u0447\u0435\u043A\u0430 \u0438\u043B\u0438 \u0437\u0430\u043A\u0430\u0437\u0430 (external_id)");
  if (typeof b.location_id !== "string")
    throw new HttpError(400, "bad_location", "\u041D\u0443\u0436\u043D\u0430 \u0442\u043E\u0447\u043A\u0430 (location_id)");
  if (!Array.isArray(b.lines) || !b.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0447\u0435\u043A\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  if (b.lines.length > 500)
    throw new HttpError(400, "too_many_lines", "\u0411\u043E\u043B\u044C\u0448\u0435 500 \u0441\u0442\u0440\u043E\u043A \u0432 \u0447\u0435\u043A\u0435");
  if (b.sold_at && Number.isNaN(Date.parse(b.sold_at)))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0432\u0440\u0435\u043C\u044F \u043F\u0440\u043E\u0434\u0430\u0436\u0438");
  for (const l of b.lines) {
    if (typeof l?.product_id !== "string")
      throw new HttpError(400, "bad_line", "\u0412 \u0441\u0442\u0440\u043E\u043A\u0435 \u043D\u0435\u0442 \u0442\u043E\u0432\u0430\u0440\u0430");
    if (toMilli(l.qty) <= 0)
      throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
    if (l.amount !== undefined && l.amount !== null && (!Number.isSafeInteger(l.amount) || l.amount < 0))
      throw new HttpError(400, "bad_amount", "\u0421\u0443\u043C\u043C\u0430 \u0441\u0442\u0440\u043E\u043A\u0438 \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432, \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  }
}
async function findSale(tx, tenantId, source, externalId) {
  const [d] = await tx`select * from wh.docs where tenant_id = ${tenantId} and type = 'sale'
                       and source = ${source} and external_id = ${externalId}`;
  return d;
}
async function recordSale(sql, ctx, body) {
  requireRole(ctx, "device");
  validateSale(body);
  const hash = await stableHash({ l: body.location_id, s: body.sold_at ?? null, lines: body.lines });
  return sql.begin(async (tx) => {
    const [loc] = await tx`select l.id, l.company_id, w.id as warehouse_id from core.locations l
                           left join wh.warehouses w on w.location_id = l.id and w.sales_default
                           where l.tenant_id = ${ctx.tenantId} and (l.code = ${body.location_id} or l.id::text = ${body.location_id})`;
    if (!loc)
      throw new HttpError(400, "bad_location", "\u0422\u043E\u0447\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    if (!loc.warehouse_id)
      throw new HttpError(422, "no_sales_warehouse", "\u0423 \u0442\u043E\u0447\u043A\u0438 \u043D\u0435 \u0432\u044B\u0431\u0440\u0430\u043D \u0441\u043A\u043B\u0430\u0434 \u0434\u043B\u044F \u043F\u0440\u043E\u0434\u0430\u0436");
    const soldAt = body.sold_at ? new Date(body.sold_at) : new Date;
    const [ins] = await tx`
      insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, source, external_id, payload_hash, created_by)
      values (${ctx.tenantId}, ${loc.company_id}, 'sale', ${soldAt}, 'draft', ${loc.warehouse_id}, ${body.source},
              ${body.external_id}, ${hash}, ${ctx.userId})
      on conflict (tenant_id, source, external_id) where external_id is not null do nothing
      returning id`;
    if (!ins) {
      const prev = await findSale(tx, ctx.tenantId, body.source, body.external_id);
      if (!prev || prev.payload_hash !== hash)
        throw new HttpError(409, "external_id_conflict", "\u0427\u0435\u043A \u0441 \u044D\u0442\u0438\u043C \u043D\u043E\u043C\u0435\u0440\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C, \u043D\u043E \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0430\u043C\u0438");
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
async function postSaleLines(tx, ctx, docId, warehouseId, soldAt, body) {
  const reqs = [];
  const unmatched = [];
  let n = 0;
  for (const l of body.lines) {
    const qty = toMilli(l.qty);
    const item = await resolveItem(tx, ctx.tenantId, l.product_id);
    if (!item) {
      unmatched.push({ code: l.product_id, qty, problem: "unknown_product" });
      continue;
    }
    const [line] = await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, qty, qty_base, amount)
                              values (${docId}, ${ctx.tenantId}, ${++n}, ${item.id}, ${fromMilli(qty)}, ${fromMilli(qty)}, ${l.amount ?? null})
                              returning id`;
    const parts = new Map;
    const pieces = [{ item, qty }];
    for (const m of l.modifiers ?? []) {
      const mi = await resolveItem(tx, ctx.tenantId, m);
      if (!mi) {
        unmatched.push({ code: m, qty, problem: "unknown_modifier" });
        continue;
      }
      pieces.push({ item: mi, qty });
    }
    for (const p of pieces) {
      const r = await explode(tx, ctx.tenantId, p.item.id, p.item.kind, p.qty, soldAt);
      if ("problem" in r) {
        unmatched.push({ code: p.item.code, qty: p.qty, problem: r.problem });
        continue;
      }
      for (const [k, v] of r.parts)
        parts.set(k, (parts.get(k) ?? 0) + v);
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
async function postHeldSale(sql, ctx, source, externalId) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const d0 = await findSale(tx, ctx.tenantId, source, externalId);
    if (!d0)
      throw new HttpError(404, "not_found", "\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [d] = await tx`select * from wh.docs where id = ${d0.id} for update`;
    if (d.status === "posted")
      return { id: d.id, status: "posted", already: true };
    if (d.status !== "held")
      throw new HttpError(409, "bad_status", "\u0427\u0435\u043A \u043D\u0435 \u043E\u0442\u043B\u043E\u0436\u0435\u043D");
    await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
    const unmatched = await postSaleLines(tx, ctx, d.id, d.warehouse_from, new Date(d.doc_date), d.payload);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "post_held", objectType: "doc", objectId: d.id });
    return { id: d.id, status: "posted", unmatched };
  });
}
async function cancelSale(sql, ctx, source, externalId) {
  requireRole(ctx, "cashier");
  return sql.begin(async (tx) => {
    const d0 = await findSale(tx, ctx.tenantId, source, externalId);
    if (!d0)
      throw new HttpError(404, "not_found", "\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [d] = await tx`select * from wh.docs where id = ${d0.id} for update`;
    if (d.status === "cancelled")
      return { id: d.id, status: "cancelled", already: true };
    const [ret] = await tx`select 1 from wh.docs where base_doc_id = ${d.id} and type = 'sale_return' and status = 'posted'`;
    if (ret)
      throw new HttpError(409, "has_returns", "\u041F\u043E \u0447\u0435\u043A\u0443 \u0435\u0441\u0442\u044C \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u044B, \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0438\u0445");
    if (d.status === "posted") {
      await checkPeriod(tx, ctx, d.company_id, new Date(d.doc_date));
      await reverseDoc(tx, ctx.tenantId, d.id, d.doc_date);
    }
    await tx`update wh.docs set status = 'cancelled', cancelled_at = now() where id = ${d.id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "cancel_sale",
      objectType: "doc",
      objectId: d.id,
      before: { status: d.status }
    });
    await emit(tx, ctx.tenantId, "wh.doc.cancelled", { doc_id: d.id, type: "sale", external_id: externalId });
    return { id: d.id, status: "cancelled" };
  });
}
async function returnSale(sql, ctx, source, saleExternalId, body) {
  requireRole(ctx, "cashier");
  if (typeof body?.external_id !== "string" || !body.external_id)
    throw new HttpError(400, "bad_external_id", "\u041D\u0443\u0436\u0435\u043D \u043D\u043E\u043C\u0435\u0440 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430");
  if (!Array.isArray(body.lines) || !body.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  const hash = await stableHash({ sale: saleExternalId, lines: body.lines });
  return sql.begin(async (tx) => {
    const s0 = await findSale(tx, ctx.tenantId, source, saleExternalId);
    if (!s0)
      throw new HttpError(404, "not_found", "\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [sale] = await tx`select * from wh.docs where id = ${s0.id} for update`;
    if (sale.status !== "posted")
      throw new HttpError(409, "bad_status", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0432\u043E\u0437\u043C\u043E\u0436\u0435\u043D \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043E \u043F\u0440\u043E\u0432\u0435\u0434\u0451\u043D\u043D\u043E\u043C\u0443 \u0447\u0435\u043A\u0443");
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
      if (prev.payload_hash !== hash)
        throw new HttpError(409, "external_id_conflict", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0441 \u044D\u0442\u0438\u043C \u043D\u043E\u043C\u0435\u0440\u043E\u043C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0430\u043C\u0438");
      return { id: prev.id, idempotent: true };
    }
    const reqs = [];
    let n = 0;
    for (const rl of body.lines) {
      const item = await resolveItem(tx, ctx.tenantId, rl.product_id);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${rl.product_id}`);
      let want = toMilli(rl.qty);
      if (want <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      const saleLines = await tx`select id, qty, amount from wh.doc_lines where doc_id = ${sale.id} and item_id = ${item.id} order by line_no`;
      const [already] = await tx`
        select coalesce(sum(l.qty), 0) as q from wh.doc_lines l join wh.docs d on d.id = l.doc_id
        where d.base_doc_id = ${sale.id} and d.type = 'sale_return' and d.status = 'posted' and l.item_id = ${item.id}`;
      const sold = saleLines.reduce((a, l) => a + toMilli(l.qty), 0);
      if (want > sold - toMilli(already.q))
        throw new HttpError(409, "return_exceeds_sale", "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u0431\u043E\u043B\u044C\u0448\u0435 \u043F\u0440\u043E\u0434\u0430\u043D\u043D\u043E\u0433\u043E");
      const [rline] = await tx`insert into wh.doc_lines (doc_id, tenant_id, line_no, item_id, qty, qty_base, return_to_stock)
                               values (${ins.id}, ${ctx.tenantId}, ${++n}, ${item.id}, ${fromMilli(want)}, ${fromMilli(want)},
                                       ${rl.to_stock !== false}) returning id`;
      let skip = toMilli(already.q);
      let amount = 0;
      for (const sl of saleLines) {
        if (want <= 0)
          break;
        const lq = toMilli(sl.qty);
        const before = Math.min(lq, skip);
        skip = Math.max(0, skip - lq);
        const take = Math.min(lq - before, want);
        if (take <= 0)
          continue;
        want -= take;
        if (sl.amount === null)
          amount = null;
        else if (amount !== null)
          amount += mulDiv(Number(sl.amount), before + take, lq) - mulDiv(Number(sl.amount), before, lq);
        const ms = await tx`select item_id, warehouse_id, batch_id, qty, cost from wh.moves
                            where doc_id = ${sale.id} and line_id = ${sl.id} and reverses is null order by id`;
        for (const m of ms) {
          const oq = -toMilli(m.qty), oc = -Number(m.cost);
          const back = mulDiv(oq, before + take, lq) - mulDiv(oq, before, lq);
          const cost = mulDiv(oc, before + take, lq) - mulDiv(oc, before, lq);
          if (back === 0)
            continue;
          reqs.push({ warehouseId: m.warehouse_id, itemId: m.item_id, qty: back, cost, batch: m.batch_id, lineId: rline.id });
          if (rl.to_stock === false)
            reqs.push({ warehouseId: m.warehouse_id, itemId: m.item_id, qty: -back, cost, batch: m.batch_id, lineId: rline.id });
        }
      }
      if (amount !== null)
        await tx`update wh.doc_lines set amount = ${amount} where id = ${rline.id}`;
    }
    await applyMoves(tx, ctx.tenantId, ins.id, ins.doc_date, reqs);
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "return",
      objectType: "doc",
      objectId: ins.id,
      after: body
    });
    await emit(tx, ctx.tenantId, "wh.doc.posted", { doc_id: ins.id, type: "sale_return", sale_id: sale.id });
    return { id: ins.id, status: "posted" };
  });
}

// src/wh/counts.ts
init_auth();
init_qty();
init_ledger();
init_docs();
var isUuid6 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
async function startCount(sql, ctx, body) {
  requireRole(ctx, "storekeeper");
  return sql.begin(async (tx) => {
    const w = await getWarehouse(tx, ctx.tenantId, body?.warehouse_id);
    if (!w || w.kind === "transit")
      throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [c] = await tx`insert into wh.counts (tenant_id, warehouse_id, blind) values (${ctx.tenantId}, ${w.id}, ${!!body.blind})
                         on conflict do nothing returning id`;
    if (!c)
      throw new HttpError(409, "count_open", "\u041D\u0430 \u044D\u0442\u043E\u043C \u0441\u043A\u043B\u0430\u0434\u0435 \u0443\u0436\u0435 \u0438\u0434\u0451\u0442 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F");
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "start", objectType: "count", objectId: c.id });
    return { id: c.id, status: "open" };
  });
}
async function lockCount(tx, tenantId, id) {
  if (!isUuid6(id))
    throw new HttpError(404, "not_found", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const [c] = await tx`select * from wh.counts where tenant_id = ${tenantId} and id = ${id} for update`;
  if (!c)
    throw new HttpError(404, "not_found", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return c;
}
async function putCountLines(sql, ctx, id, lines) {
  requireRole(ctx, "cashier");
  if (!Array.isArray(lines) || !lines.length)
    throw new HttpError(400, "no_lines", "\u041D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A \u043F\u043E\u0434\u0441\u0447\u0451\u0442\u0430");
  return sql.begin(async (tx) => {
    const c = await lockCount(tx, ctx.tenantId, id);
    if (c.status !== "open")
      throw new HttpError(409, "bad_status", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    for (const l of lines) {
      const item = await resolveItem(tx, ctx.tenantId, l.item);
      if (!item)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l.item}`);
      const q = toMilli(l.counted_qty);
      if (q < 0)
        throw new HttpError(400, "bad_quantity", "\u041F\u043E\u0434\u0441\u0447\u0451\u0442 \u043D\u0435 \u043C\u043E\u0436\u0435\u0442 \u0431\u044B\u0442\u044C \u043E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u044B\u043C");
      const at = l.counted_at ? new Date(l.counted_at) : new Date;
      if (Number.isNaN(at.getTime()))
        throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0432\u0440\u0435\u043C\u044F \u043F\u043E\u0434\u0441\u0447\u0451\u0442\u0430");
      await tx`insert into wh.count_lines (count_id, item_id, counted_qty, counted_at)
               values (${id}, ${item.id}, ${fromMilli(q)}, ${at})
               on conflict (count_id, item_id) do update set counted_qty = excluded.counted_qty, counted_at = excluded.counted_at`;
    }
    return { id, lines: lines.length };
  });
}
async function bookQty(tx, warehouseId, itemId, at) {
  const [r] = await tx`select coalesce(sum(qty), 0) as q from wh.moves
                       where warehouse_id = ${warehouseId} and item_id = ${itemId} and moved_at <= ${at}`;
  return toMilli(r.q);
}
async function getCount(sql, ctx, id) {
  requireRole(ctx, "cashier");
  const c = await sql.begin((tx) => lockCount(tx, ctx.tenantId, id));
  const lines = await sql`select l.item_id, i.code, l.counted_qty, l.counted_at from wh.count_lines l
                          join core.items i on i.id = l.item_id where l.count_id = ${id} order by i.code`;
  const showBook = !c.blind || canSeeCost(ctx);
  const out = [];
  for (const l of lines) {
    const row = { item_id: l.item_id, code: l.code, counted_qty: l.counted_qty };
    if (showBook)
      row.book_qty = fromMilli(await bookQty(sql, c.warehouse_id, l.item_id, new Date(l.counted_at)));
    out.push(row);
  }
  return { id, status: c.status, blind: c.blind, lines: out };
}
async function completeCount(sql, ctx, id) {
  requireRole(ctx, "manager");
  return sql.begin(async (tx) => {
    const c = await lockCount(tx, ctx.tenantId, id);
    if (c.status === "completed")
      return { id, status: "completed", already: true, doc_id: c.result_doc_id };
    if (c.status !== "open")
      throw new HttpError(409, "bad_status", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430");
    const [w] = await tx`select company_id from wh.warehouses where id = ${c.warehouse_id}`;
    const lines = await tx`select item_id, counted_qty, counted_at from wh.count_lines where count_id = ${id} order by item_id`;
    const [doc] = await tx`insert into wh.docs (tenant_id, company_id, type, doc_date, status, warehouse_from, warehouse_to, created_by, posted_at)
                           values (${ctx.tenantId}, ${w.company_id}, 'count_adjust', now(), 'posted', ${c.warehouse_id},
                                   ${null}, ${ctx.userId}, now()) returning id`;
    let surplus = 0, shortage = 0;
    for (const l of lines) {
      const at = new Date(l.counted_at);
      const diff = toMilli(l.counted_qty) - await bookQty(tx, c.warehouse_id, l.item_id, at);
      if (diff === 0)
        continue;
      const req = { warehouseId: c.warehouse_id, itemId: l.item_id, qty: diff, batch: diff < 0 ? "auto" : null };
      const r = await applyMoves(tx, ctx.tenantId, doc.id, at, [req]);
      for (const m of r.moves)
        m.cost >= 0 ? surplus += m.cost : shortage -= m.cost;
    }
    await tx`update wh.counts set status = 'completed', completed_at = now(), result_doc_id = ${doc.id} where id = ${id}`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "complete",
      objectType: "count",
      objectId: id,
      after: { surplus_cost: surplus, shortage_cost: shortage }
    });
    await emit(tx, ctx.tenantId, "wh.count.completed", { count_id: id, doc_id: doc.id, surplus_cost: surplus, shortage_cost: shortage });
    return { id, status: "completed", doc_id: doc.id, surplus_cost: surplus, shortage_cost: shortage };
  });
}

// src/wh/catalog.ts
init_db();
init_auth();
init_qty();
init_docs();
async function reaches(tx, tenantId, start, target) {
  const seen = new Set;
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === target)
      return true;
    if (seen.has(cur))
      continue;
    seen.add(cur);
    const next = await tx`select distinct l.component_item_id from wh.recipes r join wh.recipe_lines l on l.recipe_id = r.id
                          where r.tenant_id = ${tenantId} and r.item_id = ${cur}`;
    for (const n of next)
      stack.push(n.component_item_id);
  }
  return false;
}
async function putRecipe(sql, ctx, itemRef, body) {
  requireRole(ctx, "manager");
  const yieldQ = toMilli(body?.yield_qty ?? 0);
  if (yieldQ <= 0)
    throw new HttpError(400, "bad_yield", "\u0412\u044B\u0445\u043E\u0434 \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u044B \u0434\u043E\u043B\u0436\u0435\u043D \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  const from = new Date(body.valid_from);
  if (Number.isNaN(from.getTime()))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430 \u043D\u0430\u0447\u0430\u043B\u0430");
  if (!Array.isArray(body.lines) || !body.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u0435 \u043D\u0435\u0442 \u0441\u043E\u0441\u0442\u0430\u0432\u0430");
  return inTx(sql, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${"recipes:" + ctx.tenantId}))`;
    const item = await resolveItem(tx, ctx.tenantId, itemRef);
    if (!item)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const comps = [];
    for (const l of body.lines) {
      const c = await resolveItem(tx, ctx.tenantId, l.item);
      if (!c)
        throw new HttpError(400, "unknown_item", `\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l.item}`);
      if (c.id === item.id)
        throw new HttpError(400, "recipe_cycle", "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u0430 \u043D\u0435 \u043C\u043E\u0436\u0435\u0442 \u0441\u043E\u0434\u0435\u0440\u0436\u0430\u0442\u044C \u0441\u0430\u043C\u0443 \u0441\u0435\u0431\u044F");
      if (await reaches(tx, ctx.tenantId, c.id, item.id))
        throw new HttpError(400, "recipe_cycle", `\u0426\u0438\u043A\u043B: ${c.code} \u0443\u0436\u0435 \u0441\u043E\u0434\u0435\u0440\u0436\u0438\u0442 ${item.code}`);
      const net = toMilli(l.qty_net), gross = toMilli(l.qty_gross ?? l.qty_net);
      if (net <= 0 || gross < net)
        throw new HttpError(400, "bad_quantity", "\u041D\u0435\u0442\u0442\u043E > 0 \u0438 \u0431\u0440\u0443\u0442\u0442\u043E \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0435\u0442\u0442\u043E");
      if (comps.some((x) => x.id === c.id))
        throw new HttpError(400, "duplicate_component", `\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442 \u0434\u0432\u0430\u0436\u0434\u044B: ${c.code}`);
      comps.push({ id: c.id, net, gross });
    }
    const [r] = await tx`insert into wh.recipes (tenant_id, item_id, valid_from, yield_qty)
                         values (${ctx.tenantId}, ${item.id}, ${from}, ${fromMilli(yieldQ)})
                         on conflict (item_id, valid_from) do update set yield_qty = excluded.yield_qty returning id`;
    await tx`delete from wh.recipe_lines where recipe_id = ${r.id}`;
    for (const c of comps)
      await tx`insert into wh.recipe_lines (recipe_id, component_item_id, qty_net, qty_gross)
               values (${r.id}, ${c.id}, ${fromMilli(c.net)}, ${fromMilli(c.gross)})`;
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "wh",
      action: "put_recipe",
      objectType: "item",
      objectId: item.id,
      after: body
    });
    return { recipe_id: r.id };
  });
}
async function getStock(sql, ctx, q) {
  requireRole(ctx, "device");
  const wid = q.get("warehouse_id");
  const at = q.get("at");
  const showCost = canSeeCost(ctx);
  if (wid && !await getWarehouse(sql, ctx.tenantId, wid))
    throw new HttpError(404, "not_found", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  let itemId = null;
  if (q.get("item")) {
    const it = await resolveItem(sql, ctx.tenantId, q.get("item"));
    if (!it)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    itemId = it.id;
  }
  if (at) {
    const t = new Date(at);
    if (Number.isNaN(t.getTime()))
      throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430");
    const rows = await sql`
      select m.warehouse_id, m.item_id, i.code, sum(m.qty) as qty, sum(m.cost) as cost
      from wh.moves m join core.items i on i.id = m.item_id
      where m.tenant_id = ${ctx.tenantId} and m.moved_at <= ${t}
        and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid) and (${itemId}::uuid is null or m.item_id = ${itemId}::uuid)
      group by 1, 2, 3 order by 3`;
    return rows.map((r) => ({
      warehouse_id: r.warehouse_id,
      item_id: r.item_id,
      code: r.code,
      qty: r.qty,
      ...showCost ? { cost: Number(r.cost) } : {}
    }));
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
  return rows.map((r) => ({
    warehouse_id: r.warehouse_id,
    item_id: r.item_id,
    code: r.code,
    qty: r.qty,
    ...showCost ? { cost: Number(r.cost) } : {},
    ...r.sale_price === null ? {} : { retail: mulDiv(Number(r.sale_price), toMilli(r.qty), 1000) }
  }));
}
function ean13ok(code) {
  if (!/^\d{13}$/.test(code))
    return false;
  const d = code.split("").map(Number);
  const sum = d.slice(0, 12).reduce((a, x, i) => a + x * (i % 2 ? 3 : 1), 0);
  return (10 - sum % 10) % 10 === d[12];
}
async function lookupBarcode(sql, ctx, code) {
  requireRole(ctx, "device");
  const [exact] = await sql`select b.item_id, i.code, b.pack_id, b.kind from core.barcodes b join core.items i on i.id = b.item_id
                            where b.tenant_id = ${ctx.tenantId} and b.code = ${code}`;
  if (exact)
    return { item_id: exact.item_id, code: exact.code, pack_id: exact.pack_id, qty: null };
  const [s] = await sql`select value from core.settings where tenant_id = ${ctx.tenantId} and key = 'weight_barcode_prefixes'`;
  const prefixes = s?.value ?? [];
  if (ean13ok(code) && prefixes.includes(code.slice(0, 2))) {
    const [w] = await sql`select b.item_id, i.code from core.barcodes b join core.items i on i.id = b.item_id
                          where b.tenant_id = ${ctx.tenantId} and b.kind = 'weight' and b.code = ${code.slice(0, 7)}`;
    if (w)
      return { item_id: w.item_id, code: w.code, pack_id: null, qty: fromMilli(Number(code.slice(7, 12))) };
  }
  throw new HttpError(404, "not_found", "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
}
async function turnover(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const w = await getWarehouse(sql, ctx.tenantId, q.get("warehouse_id"));
  if (!w)
    throw new HttpError(400, "bad_warehouse", "\u041D\u0443\u0436\u0435\u043D \u0441\u043A\u043B\u0430\u0434");
  const from = new Date(q.get("from") ?? ""), to = new Date(q.get("to") ?? "");
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to)
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043F\u0435\u0440\u0438\u043E\u0434");
  const rows = await sql`
    select i.code,
      coalesce(sum(m.qty) filter (where m.moved_at < ${from}), 0) as opening,
      coalesce(sum(m.qty) filter (where m.moved_at >= ${from} and m.moved_at <= ${to} and m.qty > 0), 0) as qty_in,
      coalesce(-sum(m.qty) filter (where m.moved_at >= ${from} and m.moved_at <= ${to} and m.qty < 0), 0) as qty_out,
      coalesce(sum(m.qty) filter (where m.moved_at <= ${to}), 0) as closing
    from wh.moves m join core.items i on i.id = m.item_id
    where m.warehouse_id = ${w.id} group by i.code order by i.code`;
  return rows.map((r) => ({ code: r.code, opening: r.opening, in: r.qty_in, out: r.qty_out, closing: r.closing }));
}

// src/wh/reports.ts
init_auth();
init_qty();
init_docs();
var TZ3 = process.env.ERP_TZ ?? "Asia/Baku";
function date(q, key, required) {
  const v = q.get(key);
  if (!v) {
    if (required)
      throw new HttpError(400, "bad_date", `\u041D\u0443\u0436\u043D\u0430 \u0434\u0430\u0442\u0430 ${key}`);
    return null;
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime()))
    throw new HttpError(400, "bad_date", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430 ${key}`);
  return d;
}
function period(q) {
  const from = date(q, "from", true), to = date(q, "to", true);
  if (from > to)
    throw new HttpError(400, "bad_date", "\u041D\u0430\u0447\u0430\u043B\u043E \u043F\u0435\u0440\u0438\u043E\u0434\u0430 \u043F\u043E\u0437\u0436\u0435 \u043A\u043E\u043D\u0446\u0430");
  return { from, to };
}
async function optWarehouse(sql, ctx, q, required = false) {
  const id = q.get("warehouse_id");
  if (!id) {
    if (required)
      throw new HttpError(400, "bad_warehouse", "\u041D\u0443\u0436\u0435\u043D \u0441\u043A\u043B\u0430\u0434");
    return null;
  }
  const w = await getWarehouse(sql, ctx.tenantId, id);
  if (!w)
    throw new HttpError(404, "not_found", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return w.id;
}
var pct = (a, b) => b === 0 ? null : Math.round(a / b * 1000) / 10;
async function itemCard(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const item = q.get("item") ? await resolveItem(sql, ctx.tenantId, q.get("item")) : null;
  if (!item)
    throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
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
  return rows.map((r) => ({
    moved_at: r.moved_at,
    doc_type: r.type,
    doc_number: Number(r.number),
    external_id: r.external_id,
    warehouse: r.warehouse,
    qty: r.qty,
    cost: Number(r.cost),
    balance: r.balance
  }));
}
async function planFact(sql, ctx, q) {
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
  return rows.map((r) => {
    const plan = toMilli(r.plan_qty), wo = toMilli(r.write_off_qty), diff = toMilli(r.count_diff_qty);
    return {
      code: r.code,
      name: r.name,
      unit: r.base_uom,
      plan_qty: fromMilli(plan),
      write_off_qty: fromMilli(wo),
      count_diff_qty: fromMilli(diff),
      actual_qty: fromMilli(plan + wo - diff),
      diff_pct: pct(diff, plan),
      count_diff_cost: Number(r.count_diff_cost)
    };
  }).filter((r) => r.plan_qty !== "0.000" || r.count_diff_qty !== "0.000" || r.write_off_qty !== "0.000");
}
async function margin(sql, ctx, q) {
  requireRole(ctx, "manager");
  const { from, to } = period(q);
  const group = q.get("group") ?? "item";
  if (!["item", "location", "channel"].includes(group))
    throw new HttpError(400, "bad_group", "group: item, location \u0438\u043B\u0438 channel");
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
  return rows.map((r) => {
    const revenue = Number(r.revenue ?? 0), cost = Number(r.cost);
    return {
      key: r.key,
      name: r.title,
      qty: r.qty,
      revenue,
      cost,
      margin: revenue - cost,
      margin_pct: pct(revenue - cost, revenue),
      markup_pct: pct(revenue - cost, cost),
      lines_without_price: Number(r.no_price)
    };
  });
}
async function writeOffs(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const { from, to } = period(q);
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select coalesce(r.name, '\u2014') as reason, w.name as warehouse, coalesce(u.name, '\u2014') as user_name,
           count(distinct d.id) as docs, -sum(m.cost) as cost
    from wh.docs d join wh.moves m on m.doc_id = d.id join wh.warehouses w on w.id = d.warehouse_from
    left join wh.reasons r on r.id = d.reason_id left join core.users u on u.id = d.created_by
    where d.tenant_id = ${ctx.tenantId} and d.type = 'write_off' and d.status = 'posted'
      and d.doc_date >= ${from} and d.doc_date <= ${to} and (${wh}::uuid is null or d.warehouse_from = ${wh}::uuid)
    group by 1, 2, 3 order by 5 desc`;
  return rows.map((r) => ({ reason: r.reason, warehouse: r.warehouse, user: r.user_name, docs: Number(r.docs), cost: Number(r.cost) }));
}
async function countResults(sql, ctx, q) {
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
  return rows.map((r) => ({
    count_id: r.id,
    warehouse: r.warehouse,
    blind: r.blind,
    started_at: r.started_at,
    completed_at: r.completed_at,
    counted_items: Number(r.counted_items),
    shortage_items: Number(r.shortage_items),
    shortage_cost: Number(r.shortage_cost),
    surplus_items: Number(r.surplus_items),
    surplus_cost: Number(r.surplus_cost),
    net_cost: Number(r.surplus_cost) - Number(r.shortage_cost)
  }));
}
async function belowMin(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wh = await optWarehouse(sql, ctx, q);
  const rows = await sql`
    select w.name as warehouse, i.code, i.name, i.base_uom, coalesce(b.qty, 0) as qty, sr.min_qty, sr.max_qty
    from wh.stock_rules sr join wh.warehouses w on w.id = sr.warehouse_id join core.items i on i.id = sr.item_id
    left join wh.balances b on b.warehouse_id = sr.warehouse_id and b.item_id = sr.item_id
    where sr.tenant_id = ${ctx.tenantId} and sr.min_qty is not null and coalesce(b.qty, 0) < sr.min_qty
      and (${wh}::uuid is null or sr.warehouse_id = ${wh}::uuid)
    order by w.name, i.code`;
  return rows.map((r) => {
    const qty = toMilli(r.qty), target = toMilli(r.max_qty ?? r.min_qty);
    return {
      warehouse: r.warehouse,
      code: r.code,
      name: r.name,
      unit: r.base_uom,
      qty: r.qty,
      min_qty: r.min_qty,
      max_qty: r.max_qty,
      to_order: fromMilli(Math.max(0, target - qty))
    };
  });
}
async function expiring(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const days = Number(q.get("days") ?? 3);
  if (!Number.isInteger(days) || days < 0 || days > 365)
    throw new HttpError(400, "bad_days", "days: \u043E\u0442 0 \u0434\u043E 365");
  const wh = await optWarehouse(sql, ctx, q);
  const seeCost = canSeeCost(ctx);
  const rows = await sql`
    select w.name as warehouse, i.code, i.name, b.lot_no, b.expires_at, s.qty, b.unit_cost,
           (b.expires_at - (now() at time zone ${TZ3})::date) as days_left
    from wh.batch_stock s join wh.batches b on b.id = s.batch_id join core.items i on i.id = s.item_id
    join wh.warehouses w on w.id = s.warehouse_id
    where s.tenant_id = ${ctx.tenantId} and s.qty > 0 and b.expires_at is not null
      and b.expires_at <= (now() at time zone ${TZ3})::date + ${days}::int
      and (${wh}::uuid is null or s.warehouse_id = ${wh}::uuid)
    order by b.expires_at, w.name, i.code`;
  return rows.map((r) => ({
    warehouse: r.warehouse,
    code: r.code,
    name: r.name,
    lot_no: r.lot_no,
    expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString().slice(0, 10) : String(r.expires_at).slice(0, 10),
    days_left: Number(r.days_left),
    qty: r.qty,
    ...seeCost ? { cost: r.unit_cost == null ? null : Math.round(Number(r.unit_cost) * toMilli(r.qty) / 1000) } : {}
  }));
}
var REPORTS = {
  "item-card": itemCard,
  "plan-fact": planFact,
  margin,
  "write-offs": writeOffs,
  "count-results": countResults,
  "below-min": belowMin,
  expiring
};
var TITLES = {
  moved_at: "\u0414\u0430\u0442\u0430",
  doc_type: "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442",
  doc_number: "\u041D\u043E\u043C\u0435\u0440",
  external_id: "\u0427\u0435\u043A",
  warehouse: "\u0421\u043A\u043B\u0430\u0434",
  qty: "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E",
  cost: "\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C, \u20BC",
  balance: "\u041E\u0441\u0442\u0430\u0442\u043E\u043A",
  code: "\u041A\u043E\u0434",
  name: "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435",
  unit: "\u0415\u0434.",
  plan_qty: "\u041F\u043E \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u0430\u043C",
  write_off_qty: "\u0421\u043F\u0438\u0441\u0430\u043D\u043E",
  count_diff_qty: "\u0420\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u0435 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438",
  actual_qty: "\u0424\u0430\u043A\u0442",
  diff_pct: "\u0420\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u0435, %",
  count_diff_cost: "\u0420\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u0435, \u20BC",
  key: "\u041A\u043E\u0434",
  revenue: "\u0412\u044B\u0440\u0443\u0447\u043A\u0430, \u20BC",
  margin: "\u041C\u0430\u0440\u0436\u0430, \u20BC",
  margin_pct: "\u041C\u0430\u0440\u0436\u0430, %",
  markup_pct: "\u041D\u0430\u0446\u0435\u043D\u043A\u0430, %",
  lines_without_price: "\u0421\u0442\u0440\u043E\u043A \u0431\u0435\u0437 \u0446\u0435\u043D\u044B",
  reason: "\u041F\u0440\u0438\u0447\u0438\u043D\u0430",
  user: "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A",
  docs: "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u043E\u0432",
  count_id: "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F",
  blind: "\u0421\u043B\u0435\u043F\u0430\u044F",
  started_at: "\u041D\u0430\u0447\u0430\u043B\u043E",
  completed_at: "\u041A\u043E\u043D\u0435\u0446",
  counted_items: "\u041F\u043E\u0437\u0438\u0446\u0438\u0439",
  shortage_items: "\u041F\u043E\u0437\u0438\u0446\u0438\u0439 \u0441 \u043D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0435\u0439",
  shortage_cost: "\u041D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0430, \u20BC",
  surplus_items: "\u041F\u043E\u0437\u0438\u0446\u0438\u0439 \u0441 \u0438\u0437\u043B\u0438\u0448\u043A\u043E\u043C",
  surplus_cost: "\u0418\u0437\u043B\u0438\u0448\u0435\u043A, \u20BC",
  net_cost: "\u0418\u0442\u043E\u0433, \u20BC",
  min_qty: "\u041C\u0438\u043D\u0438\u043C\u0443\u043C",
  max_qty: "\u041C\u0430\u043A\u0441\u0438\u043C\u0443\u043C",
  to_order: "\u0417\u0430\u043A\u0430\u0437\u0430\u0442\u044C",
  lot_no: "\u041F\u0430\u0440\u0442\u0438\u044F",
  expires_at: "\u0413\u043E\u0434\u0435\u043D \u0434\u043E",
  days_left: "\u0414\u043D\u0435\u0439 \u043E\u0441\u0442\u0430\u043B\u043E\u0441\u044C",
  opening: "\u041D\u0430\u0447\u0430\u043B\u043E",
  in: "\u041F\u0440\u0438\u0445\u043E\u0434",
  out: "\u0420\u0430\u0441\u0445\u043E\u0434",
  closing: "\u041A\u043E\u043D\u0435\u0446",
  doc_status: "\u0421\u0442\u0430\u0442\u0443\u0441",
  reversal: "\u041E\u0442\u043C\u0435\u043D\u0430",
  route: "\u041C\u0430\u0440\u0448\u0440\u0443\u0442",
  partner: "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A",
  source: "\u041A\u0430\u0441\u0441\u0430",
  retail: "\u0420\u043E\u0437\u043D\u0438\u0447\u043D\u0430\u044F \u0441\u0443\u043C\u043C\u0430, \u20BC",
  sale_price: "\u0426\u0435\u043D\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0438, \u20BC"
};
var MONEY = new Set(["cost", "count_diff_cost", "revenue", "margin", "shortage_cost", "surplus_cost", "net_cost", "retail", "sale_price"]);

// src/core/importer.ts
init_auth();
init_qty();

// src/core/xlsx.ts
init_qty();
var dec = new TextDecoder;
var enc = new TextEncoder;
function unzip(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22;i >= Math.max(0, buf.length - 65557); i--)
    if (dv.getUint32(i, true) === 101010256) {
      eocd = i;
      break;
    }
  if (eocd < 0)
    throw new HttpError(400, "bad_file", "\u0424\u0430\u0439\u043B \u043D\u0435 \u043F\u043E\u0445\u043E\u0436 \u043D\u0430 Excel (.xlsx)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map;
  for (let n = 0;n < count; n++) {
    if (dv.getUint32(p, true) !== 33639248)
      throw new HttpError(400, "bad_file", "\u041F\u043E\u0432\u0440\u0435\u0436\u0434\u0451\u043D\u043D\u044B\u0439 \u0444\u0430\u0439\u043B Excel");
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = buf.subarray(start, start + size);
    if (method === 0)
      out.set(name, data);
    else if (method === 8)
      out.set(name, Bun.inflateSync(data));
    else
      throw new HttpError(400, "bad_file", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u043E\u0435 \u0441\u0436\u0430\u0442\u0438\u0435 \u0432 \u0444\u0430\u0439\u043B\u0435 Excel");
  }
  return out;
}
var unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e.toLowerCase()]);
var texts = (xml) => [...xml.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((m) => unescapeXml(m[1])).join("");
var colIndex = (ref) => {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, ""))
    n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
};
function readXlsx(buf) {
  const files = unzip(buf);
  const text = (name) => {
    const f = files.get(name);
    return f ? dec.decode(f) : null;
  };
  const wb = text("xl/workbook.xml");
  if (!wb)
    throw new HttpError(400, "bad_file", "\u0412 \u0444\u0430\u0439\u043B\u0435 \u043D\u0435\u0442 \u043A\u043D\u0438\u0433\u0438 Excel");
  const rels = new Map;
  for (const m of (text("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1], target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target)
      rels.set(id, target.startsWith("/") ? target.slice(1) : "xl/" + target);
  }
  const shared = [...(text("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const sheets = new Map;
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescapeXml(m[0].match(/\bname="([^"]*)"/)?.[1] ?? "");
    const rid = m[0].match(/\br:id="([^"]+)"/)?.[1] ?? m[0].match(/\bid="([^"]+)"/)?.[1];
    const xml = rid && rels.get(rid) ? text(rels.get(rid)) : null;
    if (!xml)
      continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rn = Number(r[1].match(/\br="(\d+)"/)?.[1] ?? rows.length + 1) - 1;
      const row = [];
      let next = 0;
      for (const c of (r[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = c[1].match(/\br="([A-Z]+\d+)"/)?.[1];
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        const t = c[1].match(/\bt="(\w+)"/)?.[1];
        const body = c[2] ?? "";
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val = "";
        if (t === "s")
          val = shared[Number(v)] ?? "";
        else if (t === "inlineStr")
          val = texts(body);
        else if (t === "b")
          val = v === "1" ? "TRUE" : "FALSE";
        else if (v !== undefined)
          val = unescapeXml(v);
        while (row.length < col)
          row.push("");
        row[col] = val.trim();
      }
      rows[rn] = row;
    }
    for (let i = 0;i < rows.length; i++)
      rows[i] ??= [];
    sheets.set(name, rows);
  }
  return sheets;
}
function readCsv(text) {
  text = text.replace(/^\uFEFF/, "");
  const first = text.split(/\r?\n/, 1)[0];
  const sep = [";", "\t", ","].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0;i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"')
        q = false;
      else
        cell += ch;
    } else if (ch === '"')
      q = true;
    else if (ch === sep) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === `
` || ch === "\r") {
      if (ch === "\r" && text[i + 1] === `
`)
        i++;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else
      cell += ch;
  }
  if (cell || row.length) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows;
}
var esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
var colName = (i) => {
  let s = "";
  for (i++;i > 0; i = Math.floor((i - 1) / 26))
    s = String.fromCharCode(65 + (i - 1) % 26) + s;
  return s;
};
function zipStored(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nb = enc.encode(name), crc = Bun.hash.crc32(data) >>> 0;
    const h = new Uint8Array(30 + nb.length), dv = new DataView(h.buffer);
    dv.setUint32(0, 67324752, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 2048, true);
    dv.setUint16(12, 22561, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, data.length, true);
    dv.setUint32(22, data.length, true);
    dv.setUint16(26, nb.length, true);
    h.set(nb, 30);
    const c = new Uint8Array(46 + nb.length), cv = new DataView(c.buffer);
    cv.setUint32(0, 33639248, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 2048, true);
    cv.setUint16(14, 22561, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nb.length, true);
    cv.setUint32(42, offset, true);
    c.set(nb, 46);
    parts.push(h, data);
    central.push(c);
    offset += h.length + data.length;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const e = new Uint8Array(22), ev = new DataView(e.buffer);
  ev.setUint32(0, 101010256, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, e], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}
function writeXlsx(sheets) {
  const cell = (v, r, c) => {
    if (v === null || v === undefined || v === "")
      return "";
    const ref = colName(c) + (r + 1);
    if (typeof v === "number" && Number.isFinite(v))
      return `<c r="${ref}"><v>${v}</v></c>`;
    const s = v instanceof Date ? v.toISOString().replace("T", " ").slice(0, 19) : String(v);
    if (/^-?\d{1,15}(\.\d+)?$/.test(s) && !/^0\d/.test(s))
      return `<c r="${ref}"><v>${s}</v></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(s)}</t></is></c>`;
  };
  const files = [];
  const x = (s) => enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
${s}`);
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rns = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const pr = "http://schemas.openxmlformats.org/package/2006/relationships";
  const od = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  files.push(["[Content_Types].xml", x(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`)]);
  files.push(["_rels/.rels", x(`<Relationships xmlns="${pr}"><Relationship Id="rId1" Type="${od}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)]);
  files.push(["xl/workbook.xml", x(`<workbook ${ns} ${rns}><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`)]);
  files.push(["xl/_rels/workbook.xml.rels", x(`<Relationships xmlns="${pr}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${od}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`)]);
  sheets.forEach((s, i) => files.push([`xl/worksheets/sheet${i + 1}.xml`, x(`<worksheet ${ns}><sheetData>${s.rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join("")}</row>`).join("")}</sheetData></worksheet>`)]));
  return zipStored(files);
}
function writeCsv(rows) {
  const q = (v) => {
    const s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\uFEFF" + rows.map((r) => r.map(q).join(";")).join(`\r
`) + `\r
`;
}

// src/core/importer.ts
init_docs();
var norm = (s) => s.toLowerCase().replace(/\u0451/g, "\u0435").replace(/[.\s_-]+/g, " ").trim();
var SHEETS = {
  items: ["\u0442\u043E\u0432\u0430\u0440\u044B", "items", "\u043D\u043E\u043C\u0435\u043D\u043A\u043B\u0430\u0442\u0443\u0440\u0430"],
  recipes: ["\u0442\u0435\u0445 \u043A\u0430\u0440\u0442\u044B", "\u0442\u0435\u0445\u043A\u0430\u0440\u0442\u044B", "recipes", "\u0440\u0435\u0446\u0435\u043F\u0442\u044B"],
  stock: ["\u043E\u0441\u0442\u0430\u0442\u043A\u0438", "\u043D\u0430\u0447\u0430\u043B\u044C\u043D\u044B\u0435 \u043E\u0441\u0442\u0430\u0442\u043A\u0438", "stock", "opening"]
};
var COLS = {
  items: {
    code: ["\u043A\u043E\u0434", "code", "\u0430\u0440\u0442\u0438\u043A\u0443\u043B"],
    name: ["\u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", "\u043D\u0430\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u043D\u0438\u0435", "name"],
    kind: ["\u0432\u0438\u0434", "\u0442\u0438\u043F", "kind"],
    unit: ["\u0435\u0434", "\u0435\u0434 \u0438\u0437\u043C", "\u0435\u0434\u0438\u043D\u0438\u0446\u0430", "unit"],
    pack_name: ["\u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0430", "pack"],
    pack_factor: ["\u0432 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0435", "\u043A\u043E\u044D\u0444\u0444\u0438\u0446\u0438\u0435\u043D\u0442", "factor"],
    barcode: ["\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434", "\u0448\u0442\u0440\u0438\u0445 \u043A\u043E\u0434", "barcode"],
    pack_barcode: ["\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438", "pack barcode"],
    alcohol: ["\u0430\u043B\u043A\u043E\u0433\u043E\u043B\u044C", "alcohol"],
    weight_code: ["\u0432\u0435\u0441\u043E\u0432\u043E\u0439 \u043A\u043E\u0434", "weight code"],
    expiry: ["\u0441\u0440\u043E\u043A \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438", "\u0441\u0440\u043E\u043A\u0438", "expiry"]
  },
  recipes: {
    dish: ["\u0431\u043B\u044E\u0434\u043E", "\u0442\u043E\u0432\u0430\u0440", "dish"],
    component: ["\u043A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442", "\u0438\u043D\u0433\u0440\u0435\u0434\u0438\u0435\u043D\u0442", "component"],
    net: ["\u043D\u0435\u0442\u0442\u043E", "net"],
    gross: ["\u0431\u0440\u0443\u0442\u0442\u043E", "gross"],
    yield: ["\u0432\u044B\u0445\u043E\u0434", "yield"],
    valid_from: ["\u0434\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 \u0441", "valid from"]
  },
  stock: { code: ["\u043A\u043E\u0434", "code", "\u0430\u0440\u0442\u0438\u043A\u0443\u043B"], qty: ["\u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E", "\u043E\u0441\u0442\u0430\u0442\u043E\u043A", "qty"], price: ["\u0446\u0435\u043D\u0430", "\u0441\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C", "price"] }
};
var REQUIRED = { items: ["code", "name", "kind", "unit"], recipes: ["dish", "component", "net"], stock: ["code", "qty"] };
var KIND_RU = {
  \u{442}\u{43e}\u{432}\u{430}\u{440}: "goods",
  \u{438}\u{43d}\u{433}\u{440}\u{435}\u{434}\u{438}\u{435}\u{43d}\u{442}: "ingredient",
  \u{43f}\u{43e}\u{43b}\u{443}\u{444}\u{430}\u{431}\u{440}\u{438}\u{43a}\u{430}\u{442}: "semi",
  \u{431}\u{43b}\u{44e}\u{434}\u{43e}: "dish",
  \u{443}\u{441}\u{43b}\u{443}\u{433}\u{430}: "service",
  \u{440}\u{430}\u{441}\u{445}\u{43e}\u{434}\u{43d}\u{438}\u{43a}: "consumable",
  \u{442}\u{430}\u{440}\u{430}: "tare",
  \u{43d}\u{430}\u{431}\u{43e}\u{440}: "kit",
  \u{441}\u{435}\u{442}: "kit",
  \u{43a}\u{43e}\u{43c}\u{431}\u{43e}: "kit"
};
var yes = (s) => ["\u0434\u0430", "yes", "1", "true", "+", "y", "\u0434"].includes(norm(s));
function qty(s) {
  const v = s.replace(",", ".").replace(/\s/g, "");
  if (/^-?\d+(\.\d{1,3})?$/.test(v))
    return v;
  const n = Number(v);
  if (Number.isFinite(n) && Math.abs(n * 1000 - Math.round(n * 1000)) < 0.000001)
    return n.toFixed(3);
  throw new HttpError(400, "bad_quantity", `\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E: ${s}`);
}
function money(s) {
  const v = s.replace(",", ".").replace(/[\s\u20BC]|AZN|man/gi, "");
  const n = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v) || !Number.isFinite(n) || Math.abs(n * 100 - Math.round(n * 100)) > 0.000001)
    throw new HttpError(400, "bad_price", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0446\u0435\u043D\u0430: ${s}`);
  return Math.round(n * 100);
}
function day3(s) {
  if (/^\d+(\.\d+)?$/.test(s))
    return new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000).toISOString();
  const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  const d = new Date(m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00Z` : s);
  if (Number.isNaN(d.getTime()))
    throw new HttpError(400, "bad_date", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430: ${s}`);
  return d.toISOString();
}
function table(kind, sheetName, rows, errors) {
  const h = rows.findIndex((r) => r?.some((c) => c));
  if (h < 0)
    return [];
  const map = new Map;
  rows[h].forEach((title, i) => {
    const t = norm(title ?? "");
    for (const [key, names] of Object.entries(COLS[kind]))
      if (names.includes(t))
        map.set(i, key);
  });
  const missing = REQUIRED[kind].filter((k) => ![...map.values()].includes(k));
  if (missing.length) {
    errors.push({ sheet: sheetName, row: h + 1, message: `\u041D\u0435\u0442 \u043A\u043E\u043B\u043E\u043D\u043E\u043A: ${missing.map((k) => COLS[kind][k][0]).join(", ")}` });
    return [];
  }
  const out = [];
  for (let r = h + 1;r < rows.length; r++) {
    if (!rows[r]?.some((c) => c))
      continue;
    const v = {};
    for (const [i, key] of map)
      v[key] = rows[r][i] ?? "";
    out.push({ row: r + 1, v });
  }
  if (out.length > 5000)
    throw new HttpError(400, "too_many_rows", `\u041D\u0430 \u043B\u0438\u0441\u0442\u0435 \xAB${sheetName}\xBB \u0431\u043E\u043B\u044C\u0448\u0435 5000 \u0441\u0442\u0440\u043E\u043A`);
  return out;
}

class Rollback {
  result;
  constructor(result) {
    this.result = result;
  }
}
async function importFile(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (typeof b?.file !== "string" || !b.file)
    throw new HttpError(400, "no_file", "\u041D\u0443\u0436\u0435\u043D \u0444\u0430\u0439\u043B (file, base64)");
  const buf = Buffer.from(b.file, "base64");
  const errors = [];
  const recs = {};
  if (buf[0] === 80 && buf[1] === 75) {
    for (const [name, rows] of readXlsx(new Uint8Array(buf))) {
      const kind = Object.keys(SHEETS).find((k) => SHEETS[k].includes(norm(name)));
      if (kind)
        recs[kind] = { name, rows: table(kind, name, rows, errors) };
    }
  } else {
    if (!b.sheet || !SHEETS[b.sheet])
      throw new HttpError(400, "bad_sheet", "\u0414\u043B\u044F CSV \u0443\u043A\u0430\u0436\u0438\u0442\u0435 sheet: items, recipes \u0438\u043B\u0438 stock");
    recs[b.sheet] = { name: b.sheet, rows: table(b.sheet, b.sheet, readCsv(buf.toString("utf8")), errors) };
  }
  if (!recs.items && !recs.recipes && !recs.stock)
    throw new HttpError(400, "no_sheets", "\u0412 \u0444\u0430\u0439\u043B\u0435 \u043D\u0435\u0442 \u043B\u0438\u0441\u0442\u043E\u0432 \xAB\u0422\u043E\u0432\u0430\u0440\u044B\xBB, \xAB\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B\xBB \u0438\u043B\u0438 \xAB\u041E\u0441\u0442\u0430\u0442\u043A\u0438\xBB");
  const docDate = b.doc_date ? day3(b.doc_date) : new Date().toISOString();
  const run = async (tx) => {
    const summary = { items_created: 0, items_skipped: 0, recipes: 0, stock_lines: 0, opening_doc_id: null };
    const err = (sheet, row, e) => errors.push({ sheet, row, message: e instanceof HttpError ? e.message : String(e?.message ?? e) });
    const seen = new Set;
    for (const { row, v } of recs.items?.rows ?? []) {
      const sheet = recs.items.name;
      try {
        const code = v.code;
        if (!code)
          throw new HttpError(400, "bad_field", "\u041F\u0443\u0441\u0442\u043E\u0439 \u043A\u043E\u0434");
        if (seen.has(code))
          throw new HttpError(400, "duplicate", `\u041A\u043E\u0434 ${code} \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u0435\u0442\u0441\u044F \u0432 \u0444\u0430\u0439\u043B\u0435`);
        seen.add(code);
        const kind = KIND_RU[norm(v.kind)] ?? norm(v.kind);
        const [ex] = await tx`select kind, base_uom from core.items where tenant_id = ${ctx.tenantId} and code = ${code}`;
        if (ex) {
          if (ex.kind !== kind || ex.base_uom !== v.unit)
            throw new HttpError(409, "conflict", `\u0422\u043E\u0432\u0430\u0440 ${code} \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0441 \u0434\u0440\u0443\u0433\u0438\u043C \u0432\u0438\u0434\u043E\u043C \u0438\u043B\u0438 \u0435\u0434\u0438\u043D\u0438\u0446\u0435\u0439 (${ex.kind}, ${ex.base_uom})`);
          summary.items_skipped++;
          continue;
        }
        const packs = v.pack_name || v.pack_factor ? [{ name: v.pack_name || "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430", factor: qty(v.pack_factor ?? ""), barcode: v.pack_barcode || undefined }] : [];
        await createItem(tx, ctx, {
          code,
          name: v.name,
          kind,
          base_uom: v.unit,
          packs,
          barcodes: v.barcode ? [v.barcode] : [],
          is_alcohol: yes(v.alcohol ?? ""),
          weight_code: v.weight_code || undefined,
          track_batches: yes(v.expiry ?? ""),
          track_expiry: yes(v.expiry ?? "")
        });
        summary.items_created++;
      } catch (e) {
        err(sheet, row, e);
      }
    }
    const dishes = new Map;
    for (const r of recs.recipes?.rows ?? [])
      dishes.set(r.v.dish, [...dishes.get(r.v.dish) ?? [], r]);
    for (const [dish, rows] of dishes) {
      const sheet = recs.recipes.name;
      try {
        if (!dish)
          throw new HttpError(400, "bad_field", "\u041F\u0443\u0441\u0442\u043E\u0435 \u0431\u043B\u044E\u0434\u043E");
        const item = await resolveItem(tx, ctx.tenantId, dish);
        if (!item)
          throw new HttpError(400, "unknown_item", `\u0411\u043B\u044E\u0434\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E: ${dish}`);
        const [has] = await tx`select 1 from wh.recipes where item_id = ${item.id}`;
        const from = rows.find((r) => r.v.valid_from)?.v.valid_from;
        await putRecipe(tx, ctx, dish, {
          valid_from: from ? day3(from) : has ? new Date().toISOString() : "2000-01-01T00:00:00Z",
          yield_qty: qty(rows.find((r) => r.v.yield)?.v.yield ?? "1"),
          lines: rows.map((r) => ({ item: r.v.component, qty_net: qty(r.v.net), qty_gross: r.v.gross ? qty(r.v.gross) : undefined }))
        });
        summary.recipes++;
      } catch (e) {
        err(sheet, rows[0].row, e);
      }
    }
    const stock = recs.stock?.rows ?? [];
    if (stock.length) {
      const sheet = recs.stock.name;
      const wh = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
      if (!wh || wh.kind === "transit")
        errors.push({ sheet, row: 1, message: "\u0414\u043B\u044F \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432 \u043D\u0443\u0436\u0435\u043D \u0441\u043A\u043B\u0430\u0434 (warehouse_id)" });
      else {
        const [prev] = await tx`select number from wh.docs where warehouse_to = ${wh.id} and type = 'opening' and status = 'posted' limit 1`;
        if (prev && !b.add_to_existing)
          errors.push({ sheet, row: 1, message: `\u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u043D\u0430 \u044D\u0442\u043E\u0442 \u0441\u043A\u043B\u0430\u0434 \u0443\u0436\u0435 \u0432\u0432\u043E\u0434\u0438\u043B\u0438\u0441\u044C (\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u2116${prev.number}). \u041F\u043E\u0432\u0442\u043E\u0440\u043D\u044B\u0439 \u0432\u0432\u043E\u0434 \u0434\u043E\u0431\u0430\u0432\u0438\u0442 \u0438\u0445 \u0435\u0449\u0451 \u0440\u0430\u0437` });
        const lines = [];
        for (const { row, v } of stock) {
          try {
            if (!await resolveItem(tx, ctx.tenantId, v.code))
              throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${v.code}`);
            const q = qty(v.qty);
            if (toMilli(q) <= 0)
              throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
            lines.push({ item: v.code, qty: fromMilli(toMilli(q)), price: v.price ? money(v.price) : undefined });
          } catch (e) {
            err(sheet, row, e);
          }
        }
        if (!errors.length && lines.length) {
          try {
            const d = await createDraft(tx, ctx, { type: "opening", warehouse_to: wh.id, doc_date: docDate, lines });
            await postDoc(tx, ctx, d.id);
            summary.stock_lines = lines.length;
            summary.opening_doc_id = d.id;
          } catch (e) {
            err(sheet, 1, e);
          }
        }
      }
    }
    if (errors.length)
      throw new Rollback({ ok: false, errors: errors.slice(0, 200), error_count: errors.length });
    if (b.dry_run)
      throw new Rollback({ ok: true, dry_run: true, summary });
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "core",
      action: "import",
      objectType: "file",
      after: { file_name: b.file_name ?? null, ...summary }
    });
    return { ok: true, summary };
  };
  if (errors.length)
    throw Object.assign(new HttpError(422, "import_errors", `\u041E\u0448\u0438\u0431\u043E\u043A: ${errors.length}, \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E`), { details: errors });
  try {
    return await sql.begin((tx) => run(tx));
  } catch (e) {
    if (e instanceof Rollback) {
      const r = e.result;
      if (!r.ok)
        throw Object.assign(new HttpError(422, "import_errors", `\u041E\u0448\u0438\u0431\u043E\u043A: ${r.error_count}, \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E`), { details: r.errors });
      return r;
    }
    throw e;
  }
}
function importTemplate() {
  return writeXlsx([
    { name: "\u0422\u043E\u0432\u0430\u0440\u044B", rows: [
      ["\u041A\u043E\u0434", "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", "\u0412\u0438\u0434", "\u0415\u0434.", "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430", "\u0412 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0435", "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434", "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438", "\u0410\u043B\u043A\u043E\u0433\u043E\u043B\u044C", "\u0412\u0435\u0441\u043E\u0432\u043E\u0439 \u043A\u043E\u0434", "\u0421\u0440\u043E\u043A \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438"],
      ["beer-keg", "\u041F\u0438\u0432\u043E \u0440\u0430\u0437\u043B\u0438\u0432\u043D\u043E\u0435", "\u0442\u043E\u0432\u0430\u0440", "l", "\u041A\u0435\u0433 30 \u043B", "30", "", "", "\u0434\u0430", "", "\u0434\u0430"],
      ["fish", "\u0420\u044B\u0431\u0430 \u0432\u044F\u043B\u0435\u043D\u0430\u044F", "\u0438\u043D\u0433\u0440\u0435\u0434\u0438\u0435\u043D\u0442", "kg", "", "", "", "", "", "2100042", "\u0434\u0430"],
      ["beer-05", "\u041F\u0438\u0432\u043E 0,5", "\u0431\u043B\u044E\u0434\u043E", "pcs", "", "", "", "", "", "", ""]
    ] },
    { name: "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B", rows: [
      ["\u0411\u043B\u044E\u0434\u043E", "\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442", "\u041D\u0435\u0442\u0442\u043E", "\u0411\u0440\u0443\u0442\u0442\u043E", "\u0412\u044B\u0445\u043E\u0434", "\u0414\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 \u0441"],
      ["beer-05", "beer-keg", "0.5", "0.52", "1", ""]
    ] },
    { name: "\u041E\u0441\u0442\u0430\u0442\u043A\u0438", rows: [
      ["\u041A\u043E\u0434", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E", "\u0426\u0435\u043D\u0430"],
      ["beer-keg", "60", "3.00"],
      ["fish", "4.5", "18.00"]
    ] }
  ]);
}

// src/core/lists.ts
init_auth();
init_qty();
var isUuid7 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
var limitOf = (q, def = 100, max = 500) => {
  const n = Number(q.get("limit") ?? def);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new HttpError(400, "bad_limit", `limit: \u043E\u0442 1 \u0434\u043E ${max}`);
  return n;
};
async function me(sql, ctx) {
  const [u] = await sql`select u.name, t.name as tenant from core.users u join core.tenants t on t.id = u.tenant_id
    where u.id = ${ctx.userId}`;
  return { user_id: ctx.userId, name: u.name, role: ctx.role, tenant: u.tenant, can_see_cost: canSeeCost(ctx) };
}
async function companies(sql, ctx) {
  requireRole(ctx, "cashier");
  return sql`select id, name, voen, closed_until from core.companies where tenant_id = ${ctx.tenantId} order by name`;
}
async function locations(sql, ctx) {
  requireRole(ctx, "cashier");
  return sql`select l.id, l.code, l.name, l.company_id, c.name as company from core.locations l
    join core.companies c on c.id = l.company_id where l.tenant_id = ${ctx.tenantId} order by l.name`;
}
async function partners(sql, ctx) {
  requireRole(ctx, "storekeeper");
  return sql`select id, name, voen, kind from core.partners where tenant_id = ${ctx.tenantId} order by name`;
}
async function staff(sql, ctx) {
  requireRole(ctx, "storekeeper");
  return sql`select id, name from core.users where tenant_id = ${ctx.tenantId} and role <> 'device' order by name`;
}
async function users(sql, ctx) {
  requireRole(ctx, "owner");
  return sql`select id, name, role from core.users where tenant_id = ${ctx.tenantId} order by name`;
}
async function warehouses(sql, ctx) {
  requireRole(ctx, "cashier");
  return sql`select w.id, w.name, w.kind, w.sales_default, w.company_id, c.name as company, w.location_id, l.name as location
    from wh.warehouses w join core.companies c on c.id = w.company_id left join core.locations l on l.id = w.location_id
    where w.tenant_id = ${ctx.tenantId} and w.kind <> 'transit' order by w.name`;
}
async function reasons(sql, ctx) {
  requireRole(ctx, "cashier");
  return sql`select id, code, name from wh.reasons where tenant_id = ${ctx.tenantId} order by name`;
}
async function items(sql, ctx, q) {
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
  return rows.map((r) => ({
    ...r,
    sale_price: r.sale_price === null ? null : Number(r.sale_price),
    packs: typeof r.packs === "string" ? JSON.parse(r.packs) : r.packs,
    barcodes: typeof r.barcodes === "string" ? JSON.parse(r.barcodes) : r.barcodes
  }));
}
async function recipe(sql, ctx, itemId) {
  requireRole(ctx, "cashier");
  if (!isUuid7(itemId))
    throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [r] = await sql`select r.id, r.valid_from, r.yield_qty from wh.recipes r
    where r.tenant_id = ${ctx.tenantId} and r.item_id = ${itemId} and r.valid_from <= now()
    order by r.valid_from desc limit 1`;
  if (!r)
    return null;
  const lines = await sql`select i.code, i.name, i.base_uom, l.qty_net, l.qty_gross from wh.recipe_lines l
    join core.items i on i.id = l.component_item_id where l.recipe_id = ${r.id} order by i.name`;
  return { valid_from: r.valid_from, yield_qty: r.yield_qty, lines };
}
var DOC_TYPES = [
  "receipt",
  "write_off",
  "transfer",
  "transfer_receive",
  "return_to_supplier",
  "surplus",
  "opening",
  "sale",
  "sale_return",
  "count_adjust"
];
async function docList(sql, ctx, q, onlyId = null) {
  requireRole(ctx, "cashier");
  const type = q.get("type"), status = q.get("status"), wh = q.get("warehouse_id");
  if (type && !DOC_TYPES.includes(type))
    throw new HttpError(400, "bad_type", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0442\u0438\u043F \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0430");
  if (status && !["draft", "posted", "cancelled", "held"].includes(status))
    throw new HttpError(400, "bad_status", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0441\u0442\u0430\u0442\u0443\u0441");
  if (wh && !isUuid7(wh))
    throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const before = q.get("before") ? Number(q.get("before")) : null;
  if (before !== null && !Number.isSafeInteger(before))
    throw new HttpError(400, "bad_cursor", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043A\u0443\u0440\u0441\u043E\u0440");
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
  return rows.map((d) => {
    const { total, ...rest } = d;
    return {
      ...rest,
      number: Number(d.number),
      lines: Number(d.lines),
      ...seeCost ? { total: total == null ? null : Number(total) } : {}
    };
  });
}
async function docGet(sql, ctx, id) {
  requireRole(ctx, "cashier");
  if (!isUuid7(id))
    throw new HttpError(404, "not_found", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [d] = await docList(sql, ctx, new URLSearchParams({ limit: "1" }), id);
  if (!d)
    throw new HttpError(404, "not_found", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const seeCost = canSeeCost(ctx);
  const lines = await sql`
    select l.line_no, l.item_id, i.code, i.name, i.base_uom, l.qty, l.qty_base, p.name as pack, l.price, l.amount,
      l.lot_no, l.expires_at, l.return_to_stock,
      (select coalesce(sum(m.cost), 0) from wh.moves m where m.line_id = l.id and m.reverses is null) as cost
    from wh.doc_lines l join core.items i on i.id = l.item_id left join core.item_packs p on p.id = l.pack_id
    where l.doc_id = ${id} order by l.line_no`;
  const ev = await sql`select distinct u.item_id, u.inv_no from wh.unit_events e join wh.units u on u.id = e.unit_id
    where e.doc_id = ${id} and e.kind <> 'cancelled' order by u.inv_no`;
  const invs = new Map;
  for (const e of ev)
    invs.set(e.item_id, [...invs.get(e.item_id) ?? [], e.inv_no]);
  return { ...d, lines: lines.map((l) => {
    const { price, amount, cost, ...rest } = l;
    const expires_at = l.expires_at instanceof Date ? l.expires_at.toISOString().slice(0, 10) : l.expires_at;
    return { ...rest, expires_at, units: invs.get(l.item_id) ?? null, ...seeCost ? {
      price: price == null ? null : Number(price),
      sum: price == null ? null : mulDiv(Number(price), toMilli(l.qty), 1000),
      amount: amount == null ? null : Number(amount),
      cost: Number(cost)
    } : {} };
  }) };
}
async function countList(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const status = q.get("status");
  if (status && !["open", "completed", "cancelled"].includes(status))
    throw new HttpError(400, "bad_status", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0441\u0442\u0430\u0442\u0443\u0441");
  const rows = await sql`select c.id, c.status, c.blind, c.started_at, c.completed_at, c.warehouse_id, w.name as warehouse,
      (select count(*) from wh.count_lines l where l.count_id = c.id) as counted_items
    from wh.counts c join wh.warehouses w on w.id = c.warehouse_id
    where c.tenant_id = ${ctx.tenantId} and (${status}::text is null or c.status = ${status}::text)
    order by c.started_at desc limit ${limitOf(q, 50, 200)}`;
  return rows.map((r) => ({ ...r, counted_items: Number(r.counted_items) }));
}
async function stockRules(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wh = q.get("warehouse_id");
  if (wh && !isUuid7(wh))
    throw new HttpError(400, "bad_warehouse", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return sql`select r.warehouse_id, w.name as warehouse, r.item_id, i.code, i.name, r.min_qty, r.max_qty
    from wh.stock_rules r join wh.warehouses w on w.id = r.warehouse_id join core.items i on i.id = r.item_id
    where r.tenant_id = ${ctx.tenantId} and (${wh}::uuid is null or r.warehouse_id = ${wh}::uuid) order by w.name, i.name`;
}

// src/wh/purchasing.ts
init_db();
init_auth();
init_qty();
init_docs();
init_units();
init_repairs();
init_issues();
var isUuid8 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
var TZ4 = process.env.ERP_TZ ?? "Asia/Baku";
var money2 = (v, what) => {
  if (!Number.isSafeInteger(v) || v < 0)
    throw new HttpError(400, "bad_price", `${what}: \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432, \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F`);
  return v;
};
var dateOnly = (v) => v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : String(v).slice(0, 10);
async function updateItem(sql, ctx, id, b) {
  requireRole(ctx, "manager");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return inTx(sql, async (tx) => {
    const [before] = await tx`select id, name, sale_price, photo is not null as has_photo from core.items
      where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!before)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    if (b?.name !== undefined) {
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 200)
        throw new HttpError(400, "bad_field", "\u041F\u043E\u043B\u0435 name \u043E\u0431\u044F\u0437\u0430\u0442\u0435\u043B\u044C\u043D\u043E");
      await tx`update core.items set name = ${b.name.trim()} where id = ${id}`;
    }
    if (b?.sale_price !== undefined) {
      const p = b.sale_price === null ? null : money2(b.sale_price, "\u0426\u0435\u043D\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0438");
      await tx`update core.items set sale_price = ${p} where id = ${id}`;
    }
    if (b?.track_units !== undefined) {
      if (typeof b.track_units !== "boolean")
        throw new HttpError(400, "bad_field", "track_units: \u0434\u0430 \u0438\u043B\u0438 \u043D\u0435\u0442");
      const [st] = await tx`select coalesce(sum(abs(qty)), 0) as q from wh.balances where item_id = ${id}`;
      const [un] = await tx`select count(*)::int as n from wh.units where item_id = ${id} and condition <> 'voided'`;
      const [cur] = await tx`select track_units from core.items where id = ${id}`;
      if (cur.track_units !== b.track_units && (Number(st.q) !== 0 || un.n > 0))
        throw new HttpError(409, "has_stock", "\u0423\u0447\u0451\u0442 \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C \u0432\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F \u0438 \u0432\u044B\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E \u0443 \u0442\u043E\u0432\u0430\u0440\u0430 \u0431\u0435\u0437 \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432");
      await tx`update core.items set track_units = ${b.track_units} where id = ${id}`;
    }
    if (b?.photo !== undefined) {
      if (b.photo !== null && (typeof b.photo !== "string" || b.photo.length > 400000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.photo)))
        throw new HttpError(400, "bad_photo", "\u0424\u043E\u0442\u043E: JPEG, PNG \u0438\u043B\u0438 WebP \u0434\u043E 300 \u041A\u0411");
      await tx`update core.items set photo = ${b.photo} where id = ${id}`;
    }
    await audit(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      module: "core",
      action: "update",
      objectType: "item",
      objectId: id,
      before: { name: before.name, sale_price: before.sale_price === null ? null : Number(before.sale_price), photo: before.has_photo },
      after: { name: b?.name, sale_price: b?.sale_price, photo: b?.photo === undefined ? undefined : b.photo !== null }
    });
    return { id };
  });
}
async function itemDetail(sql, ctx, id) {
  requireRole(ctx, "cashier");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [it] = await sql`
    select i.id, i.code, i.name, i.kind, i.base_uom, i.sale_price, i.photo, i.track_units,
      coalesce(s.is_alcohol, false) as is_alcohol, coalesce(s.track_expiry, false) as track_expiry,
      coalesce((select json_agg(json_build_object('id', p.id, 'name', p.name, 'factor', p.factor::text) order by p.name)
        from core.item_packs p where p.item_id = i.id), '[]') as packs,
      coalesce((select json_agg(b.code order by b.code) from core.barcodes b where b.item_id = i.id), '[]') as barcodes
    from core.items i left join wh.item_settings s on s.item_id = i.id
    where i.tenant_id = ${ctx.tenantId} and i.id = ${id}`;
  if (!it)
    throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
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
  const parse = (v) => typeof v === "string" ? JSON.parse(v) : v;
  const lastUnit = last ? mulDiv(Number(last.price), toMilli(last.qty), toMilli(last.qty_base)) : null;
  const avgCost = seeCost ? (() => {
    const q = stock.reduce((a, r) => a + (r.qty ? Math.max(0, toMilli(r.qty)) : 0), 0);
    const c = stock.reduce((a, r) => a + (r.qty && toMilli(r.qty) > 0 ? Number(r.cost) : 0), 0);
    return q > 0 ? mulDiv(c, 1000, q) : lastUnit;
  })() : undefined;
  return {
    id: it.id,
    code: it.code,
    name: it.name,
    kind: it.kind,
    base_uom: it.base_uom,
    is_alcohol: it.is_alcohol,
    track_expiry: it.track_expiry,
    track_units: it.track_units,
    units: it.track_units ? await unitSummary(sql, it.id) : undefined,
    sale_price: it.sale_price === null ? null : Number(it.sale_price),
    photo: it.photo,
    packs: parse(it.packs),
    barcodes: parse(it.barcodes),
    sold_30d: sold.qty,
    stock: stock.map((r) => ({
      warehouse_id: r.warehouse_id,
      warehouse: r.warehouse,
      qty: r.qty ?? "0.000",
      min_qty: r.min_qty,
      max_qty: r.max_qty,
      ...seeCost ? { cost: r.cost === null ? 0 : Number(r.cost) } : {}
    })),
    ...seeCost ? {
      avg_cost: avgCost,
      last_purchase: last ? { unit_price: lastUnit, date: last.doc_date, partner: last.partner } : null,
      markup_pct: it.sale_price !== null && avgCost ? Math.round((Number(it.sale_price) - avgCost) / avgCost * 1000) / 10 : null
    } : {}
  };
}
async function dashboard(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id");
  if (wid && !await getWarehouse(sql, ctx.tenantId, wid))
    throw new HttpError(404, "not_found", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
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
           and bt.expires_at <= (now() at time zone ${TZ4})::date + 3 and (${wid}::uuid is null or s.warehouse_id = ${wid}::uuid)) as expiring,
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
  const days = await sql`
    with d as (select generate_series((now() at time zone ${TZ4})::date - 13, (now() at time zone ${TZ4})::date, interval '1 day')::date as day)
    select d.day,
      coalesce((select sum(m.cost) from wh.moves m join wh.docs x on x.id = m.doc_id
        where m.tenant_id = ${ctx.tenantId} and x.type = 'receipt' and m.reverses is null and x.status = 'posted'
          and (m.moved_at at time zone ${TZ4})::date = d.day and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)), 0) as received,
      coalesce((select -sum(m.cost) from wh.moves m join wh.docs x on x.id = m.doc_id
        where m.tenant_id = ${ctx.tenantId} and x.type in ('sale','sale_return') and x.status = 'posted'
          and (m.moved_at at time zone ${TZ4})::date = d.day and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)), 0) as sold_cost,
      coalesce((select -sum(m.cost) from wh.moves m join wh.docs x on x.id = m.doc_id
        where m.tenant_id = ${ctx.tenantId} and x.type = 'write_off' and x.status = 'posted'
          and (m.moved_at at time zone ${TZ4})::date = d.day and (${wid}::uuid is null or m.warehouse_id = ${wid}::uuid)), 0) as written_off,
      coalesce((select sum(case when x.type = 'sale' then l.amount else -l.amount end) from wh.doc_lines l join wh.docs x on x.id = l.doc_id
        where x.tenant_id = ${ctx.tenantId} and x.type in ('sale','sale_return') and x.status = 'posted'
          and (x.doc_date at time zone ${TZ4})::date = d.day
          and (${wid}::uuid is null or coalesce(x.warehouse_from, x.warehouse_to) = ${wid}::uuid)), 0) as revenue,
      (select count(*) from wh.docs x where x.tenant_id = ${ctx.tenantId} and x.type = 'sale' and x.status = 'posted'
          and (x.doc_date at time zone ${TZ4})::date = d.day and (${wid}::uuid is null or x.warehouse_from = ${wid}::uuid)) as checks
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
  const n = (v) => Number(v);
  return {
    tiles: {
      items_in_stock: n(t.items_in_stock),
      negative: n(t.negative),
      below_min: n(t.below_min),
      expiring: n(t.expiring),
      drafts: n(t.drafts),
      held_sales: n(t.held_sales),
      in_transit: n(t.in_transit),
      open_counts: n(t.open_counts),
      open_orders: n(t.open_orders),
      unmatched_7d: n(t.unmatched_7d),
      stock_retail: n(t.stock_retail),
      ...seeCost ? { stock_cost: n(t.stock_cost) } : {},
      ...seeMoney ? { supplier_debt: n(debt.d) } : {},
      ...await dashboardCounts(sql, ctx, wid),
      ...await dashboardCounts2(sql, ctx)
    },
    days: days.map((d) => ({
      day: dateOnly(d.day),
      checks: n(d.checks),
      ...seeCost ? { received: n(d.received), sold_cost: n(d.sold_cost), written_off: n(d.written_off) } : {},
      ...seeMoney ? { revenue: n(d.revenue) } : {}
    })),
    top: top.map((r) => ({ id: r.id, code: r.code, name: r.name, unit: r.base_uom, qty: r.qty, ...seeMoney ? { revenue: n(r.revenue ?? 0) } : {} }))
  };
}
async function createOrder(sql, ctx, b) {
  requireRole(ctx, "storekeeper");
  if (!Array.isArray(b?.lines) || !b.lines.length)
    throw new HttpError(400, "no_lines", "\u0412 \u0437\u0430\u043A\u0430\u0437\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  if (b.lines.length > 500)
    throw new HttpError(400, "too_many_lines", "\u0411\u043E\u043B\u044C\u0448\u0435 500 \u0441\u0442\u0440\u043E\u043A \u0432 \u0437\u0430\u043A\u0430\u0437\u0435");
  if (b.expected_at != null && !/^\d{4}-\d{2}-\d{2}$/.test(b.expected_at))
    throw new HttpError(400, "bad_date", "\u0414\u0430\u0442\u0430 \u043F\u043E\u0441\u0442\u0430\u0432\u043A\u0438: \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
  return inTx(sql, async (tx) => {
    const w = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
    if (!w || w.kind === "transit")
      throw new HttpError(400, "bad_warehouse", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u0441\u043A\u043B\u0430\u0434");
    if (!isUuid8(b.partner_id))
      throw new HttpError(400, "no_partner", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A");
    const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
    if (!p)
      throw new HttpError(400, "no_partner", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const [o] = await tx`insert into wh.purchase_orders (tenant_id, company_id, partner_id, warehouse_id, expected_at, note, created_by)
      values (${ctx.tenantId}, ${w.company_id}, ${p.id}, ${w.id}, ${b.expected_at ?? null}, ${typeof b.note === "string" ? b.note.slice(0, 500) : null}, ${ctx.userId})
      returning id, number`;
    const seen = new Set;
    let n = 0;
    for (const l of b.lines) {
      const it = await resolveItem(tx, ctx.tenantId, l?.item);
      if (!it)
        throw new HttpError(400, "unknown_item", `\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D: ${l?.item}`);
      if (seen.has(it.id))
        throw new HttpError(400, "duplicate_item", `\u0422\u043E\u0432\u0430\u0440 \u0434\u0432\u0430\u0436\u0434\u044B \u0432 \u0437\u0430\u043A\u0430\u0437\u0435: ${it.code}`);
      seen.add(it.id);
      const qty = toMilli(l.qty);
      if (qty <= 0)
        throw new HttpError(400, "bad_quantity", "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
      await tx`insert into wh.purchase_order_lines (order_id, line_no, item_id, qty, price)
        values (${o.id}, ${++n}, ${it.id}, ${fromMilli(qty)}, ${money2(l.price, "\u0426\u0435\u043D\u0430")})`;
    }
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "purchase_order", objectId: o.id, after: b });
    await emit(tx, ctx.tenantId, "wh.order.created", { order_id: o.id, number: Number(o.number) });
    return { id: o.id, number: Number(o.number), status: "open" };
  });
}
async function orderLines(tx, orderId) {
  return tx`
    select l.line_no, l.item_id, i.code, i.name, i.base_uom, l.qty, l.price,
      coalesce((select sum(dl.qty_base) from wh.doc_lines dl join wh.docs d on d.id = dl.doc_id
        where d.purchase_order_id = ${orderId} and d.status = 'posted' and dl.item_id = l.item_id), 0) as received
    from wh.purchase_order_lines l join core.items i on i.id = l.item_id
    where l.order_id = ${orderId} order by l.line_no`;
}
function orderState(status, lines) {
  if (status !== "open")
    return status;
  const got = lines.reduce((a, l) => a + Math.min(toMilli(l.received), toMilli(l.qty)), 0);
  const need = lines.reduce((a, l) => a + toMilli(l.qty), 0);
  return got === 0 ? "ordered" : got >= need ? "received" : "partial";
}
async function listOrders(sql, ctx, q) {
  requireRole(ctx, "storekeeper");
  const status = q.get("status");
  if (status && !["open", "closed", "cancelled"].includes(status))
    throw new HttpError(400, "bad_status", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0441\u0442\u0430\u0442\u0443\u0441");
  const pid = q.get("partner_id");
  if (pid && !isUuid8(pid))
    throw new HttpError(400, "bad_ref", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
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
    out.push({
      ...r,
      number: Number(r.number),
      expected_at: dateOnly(r.expected_at),
      total: Number(r.total ?? 0),
      lines: Number(r.lines),
      state: orderState(r.status, lines)
    });
  }
  return out;
}
async function getOrder(sql, ctx, id) {
  requireRole(ctx, "storekeeper");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [o] = await sql`select o.*, p.name as partner, w.name as warehouse, u.name as created_by_name
    from wh.purchase_orders o join core.partners p on p.id = o.partner_id join wh.warehouses w on w.id = o.warehouse_id
    left join core.users u on u.id = o.created_by where o.tenant_id = ${ctx.tenantId} and o.id = ${id}`;
  if (!o)
    throw new HttpError(404, "not_found", "\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const lines = await orderLines(sql, id);
  const receipts = await sql`select id, number, doc_date, status from wh.docs where purchase_order_id = ${id} order by number`;
  return {
    id: o.id,
    number: Number(o.number),
    status: o.status,
    state: orderState(o.status, lines),
    partner: o.partner,
    partner_id: o.partner_id,
    warehouse: o.warehouse,
    warehouse_id: o.warehouse_id,
    expected_at: dateOnly(o.expected_at),
    note: o.note,
    created_at: o.created_at,
    created_by: o.created_by_name,
    total: lines.reduce((a, l) => a + mulDiv(Number(l.price), toMilli(l.qty), 1000), 0),
    lines: lines.map((l) => ({
      item_id: l.item_id,
      code: l.code,
      name: l.name,
      unit: l.base_uom,
      qty: l.qty,
      price: Number(l.price),
      sum: mulDiv(Number(l.price), toMilli(l.qty), 1000),
      received: fromMilli(toMilli(l.received)),
      remaining: fromMilli(Math.max(0, toMilli(l.qty) - toMilli(l.received)))
    })),
    receipts: receipts.map((r) => ({ id: r.id, number: Number(r.number), doc_date: r.doc_date, status: r.status }))
  };
}
async function receiveOrder(sql, ctx, id, b) {
  requireRole(ctx, "storekeeper");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return inTx(sql, async (tx) => {
    const [o] = await tx`select * from wh.purchase_orders where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!o)
      throw new HttpError(404, "not_found", "\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    if (o.status !== "open")
      throw new HttpError(409, "bad_status", "\u0417\u0430\u043A\u0430\u0437 \u0437\u0430\u043A\u0440\u044B\u0442 \u0438\u043B\u0438 \u043E\u0442\u043C\u0435\u043D\u0451\u043D");
    const lines = await orderLines(tx, id);
    let take;
    if (Array.isArray(b?.lines) && b.lines.length) {
      take = [];
      for (const l of b.lines) {
        const it = await resolveItem(tx, ctx.tenantId, l?.item);
        const ol = it && lines.find((x) => x.item_id === it.id);
        if (!ol)
          throw new HttpError(400, "not_in_order", `\u042D\u0442\u043E\u0433\u043E \u0442\u043E\u0432\u0430\u0440\u0430 \u043D\u0435\u0442 \u0432 \u0437\u0430\u043A\u0430\u0437\u0435: ${l?.item}`);
        const qty = toMilli(l.qty);
        if (qty < 0)
          throw new HttpError(400, "bad_quantity", "\u041E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E");
        if (qty === 0)
          continue;
        take.push({
          item: ol.item_id,
          qty: fromMilli(qty),
          price: l.price === undefined ? Number(ol.price) : money2(l.price, "\u0426\u0435\u043D\u0430"),
          lot_no: l.lot_no || undefined,
          expires_at: l.expires_at || undefined
        });
      }
    } else {
      take = lines.map((l) => ({ item: l.item_id, qty: fromMilli(toMilli(l.qty) - toMilli(l.received)), price: Number(l.price) })).filter((l) => toMilli(l.qty) > 0);
    }
    if (!take.length)
      throw new HttpError(400, "nothing_to_receive", "\u041D\u0435\u0447\u0435\u0433\u043E \u043F\u0440\u0438\u043D\u0438\u043C\u0430\u0442\u044C: \u0432\u0441\u0451 \u0443\u0436\u0435 \u043F\u0440\u0438\u0448\u043B\u043E");
    const d = await createDraft(tx, ctx, {
      type: "receipt",
      warehouse_to: o.warehouse_id,
      partner_id: o.partner_id,
      order_ref: typeof b?.order_ref === "string" ? b.order_ref.slice(0, 100) : undefined,
      doc_date: b?.doc_date,
      lines: take
    });
    await tx`update wh.docs set purchase_order_id = ${id} where id = ${d.id}`;
    await postDoc(tx, ctx, d.id);
    const after = await orderLines(tx, id);
    return { doc_id: d.id, doc_number: d.number, state: orderState("open", after) };
  });
}
async function setOrderStatus(sql, ctx, id, to) {
  requireRole(ctx, "manager");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return inTx(sql, async (tx) => {
    const [o] = await tx`select status from wh.purchase_orders where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!o)
      throw new HttpError(404, "not_found", "\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    if (o.status === to)
      return { id, status: to, already: true };
    if (o.status !== "open")
      throw new HttpError(409, "bad_status", "\u0417\u0430\u043A\u0430\u0437 \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442 \u0438\u043B\u0438 \u043E\u0442\u043C\u0435\u043D\u0451\u043D");
    if (to === "cancelled") {
      const [r] = await tx`select 1 from wh.docs where purchase_order_id = ${id} and status = 'posted'`;
      if (r)
        throw new HttpError(409, "has_receipts", "\u041F\u043E \u0437\u0430\u043A\u0430\u0437\u0443 \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u043F\u0440\u0438\u0451\u043C\u043A\u0430; \u0435\u0433\u043E \u043C\u043E\u0436\u043D\u043E \u0442\u043E\u043B\u044C\u043A\u043E \u0437\u0430\u043A\u0440\u044B\u0442\u044C");
    }
    await tx`update wh.purchase_orders set status = ${to} where id = ${id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: to, objectType: "purchase_order", objectId: id });
    return { id, status: to };
  });
}
function partnerTotals(sql, tenantId) {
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
async function partnerBalances(sql, ctx) {
  requireRole(ctx, "manager");
  const rows = await sql`select x.*,
      (select max(d.doc_date) from wh.docs d where d.partner_id = x.id and d.status = 'posted') as last_doc,
      (select count(*) from wh.purchase_orders o where o.partner_id = x.id and o.status = 'open') as open_orders
    from (${partnerTotals(sql, ctx.tenantId)}) x order by x.debt desc, x.name`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    voen: r.voen,
    kind: r.kind,
    purchased: Number(r.purchased),
    returned: Number(r.returned),
    services: Number(r.services),
    paid: Number(r.paid),
    debt: Number(r.debt),
    last_doc: r.last_doc,
    open_orders: Number(r.open_orders)
  }));
}
async function partnerLedger(sql, ctx, id) {
  requireRole(ctx, "manager");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u041A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const [p] = await sql`select x.* from (${partnerTotals(sql, ctx.tenantId)}) x where x.id = ${id}`;
  if (!p)
    throw new HttpError(404, "not_found", "\u041A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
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
    entries: rows.map((r) => {
      bal += Number(r.amount ?? 0);
      return { kind: r.kind, id: r.id, number: r.number == null ? null : Number(r.number), at: r.at, note: r.note, amount: Number(r.amount ?? 0), balance: bal };
    })
  };
}
async function createPayment(sql, ctx, b) {
  requireRole(ctx, "manager");
  if (!Number.isSafeInteger(b?.amount) || b.amount <= 0)
    throw new HttpError(400, "bad_amount", "\u0421\u0443\u043C\u043C\u0430 \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0433\u044F\u043F\u0438\u043A\u043E\u0432 \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
  const direction = b.direction ?? "out", method = b.method ?? "bank";
  if (!["out", "in"].includes(direction))
    throw new HttpError(400, "bad_field", "direction: out \u0438\u043B\u0438 in");
  if (!["bank", "cash", "card"].includes(method))
    throw new HttpError(400, "bad_field", "method: bank, cash \u0438\u043B\u0438 card");
  const paidAt = b.paid_at ? new Date(b.paid_at) : new Date;
  if (Number.isNaN(paidAt.getTime()))
    throw new HttpError(400, "bad_date", "\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430 \u043E\u043F\u043B\u0430\u0442\u044B");
  return inTx(sql, async (tx) => {
    if (!isUuid8(b.partner_id))
      throw new HttpError(400, "no_partner", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u043A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442");
    const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
    if (!p)
      throw new HttpError(400, "no_partner", "\u041A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    let companyId = b.company_id;
    if (!companyId) {
      const cs = await tx`select id from core.companies where tenant_id = ${ctx.tenantId}`;
      if (cs.length !== 1)
        throw new HttpError(400, "no_company", "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u044E\u0440\u043B\u0438\u0446\u043E, \u0441 \u043A\u043E\u0442\u043E\u0440\u043E\u0433\u043E \u043F\u043B\u0430\u0442\u0438\u0442\u0435");
      companyId = cs[0].id;
    } else if (!isUuid8(companyId) || !(await tx`select 1 from core.companies where tenant_id = ${ctx.tenantId} and id = ${companyId}`).length)
      throw new HttpError(400, "no_company", "\u042E\u0440\u043B\u0438\u0446\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E");
    const [y] = await tx`insert into core.payments (tenant_id, company_id, partner_id, direction, amount, paid_at, method, note, created_by)
      values (${ctx.tenantId}, ${companyId}, ${p.id}, ${direction}, ${b.amount}, ${paidAt}, ${method},
              ${typeof b.note === "string" ? b.note.slice(0, 300) : null}, ${ctx.userId}) returning id`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "create", objectType: "payment", objectId: y.id, after: b });
    await emit(tx, ctx.tenantId, "core.payment.created", { payment_id: y.id, partner_id: p.id, amount: b.amount, direction });
    return { id: y.id };
  });
}
async function cancelPayment(sql, ctx, id) {
  requireRole(ctx, "manager");
  if (!isUuid8(id))
    throw new HttpError(404, "not_found", "\u041E\u043F\u043B\u0430\u0442\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return inTx(sql, async (tx) => {
    const [y] = await tx`update core.payments set cancelled_at = now() where tenant_id = ${ctx.tenantId} and id = ${id} and cancelled_at is null returning id`;
    if (!y) {
      const [e] = await tx`select 1 from core.payments where tenant_id = ${ctx.tenantId} and id = ${id}`;
      if (!e)
        throw new HttpError(404, "not_found", "\u041E\u043F\u043B\u0430\u0442\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
      return { id, already: true };
    }
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "cancel", objectType: "payment", objectId: id });
    return { id, cancelled: true };
  });
}

// src/wh/journal.ts
init_auth();
init_qty();
init_docs();
var isUuid9 = (s) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
var DOC_TYPES2 = [
  "receipt",
  "write_off",
  "transfer",
  "transfer_receive",
  "return_to_supplier",
  "surplus",
  "opening",
  "sale",
  "sale_return",
  "count_adjust"
];
function when(q, k) {
  const v = q.get(k);
  if (!v)
    return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime()))
    throw new HttpError(400, "bad_date", `\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430 ${k}`);
  return d;
}
function cursor(q) {
  const v = q.get("before");
  if (v == null)
    return null;
  if (!/^\d{1,18}$/.test(v))
    throw new HttpError(400, "bad_cursor", "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043A\u0443\u0440\u0441\u043E\u0440");
  return v;
}
function limit(q, def, max) {
  const n = Number(q.get("limit") ?? def);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new HttpError(400, "bad_limit", `limit: \u043E\u0442 1 \u0434\u043E ${max}`);
  return n;
}
async function moves(sql, ctx, q) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id");
  if (wid && !await getWarehouse(sql, ctx.tenantId, wid))
    throw new HttpError(404, "not_found", "\u0421\u043A\u043B\u0430\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  let itemId = null;
  if (q.get("item")) {
    const it = await resolveItem(sql, ctx.tenantId, q.get("item"));
    if (!it)
      throw new HttpError(404, "not_found", "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    itemId = it.id;
  }
  const type = q.get("type");
  if (type && !DOC_TYPES2.includes(type))
    throw new HttpError(400, "bad_type", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0442\u0438\u043F \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0430");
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
  return rows.map((r) => ({
    move_id: String(r.id),
    moved_at: r.moved_at,
    doc_type: r.type,
    doc_number: Number(r.number),
    doc_id: r.doc_id,
    doc_status: r.status,
    reversal: r.reversal,
    warehouse: r.warehouse,
    item_id: r.item_id,
    code: r.code,
    name: r.name,
    unit: r.base_uom,
    qty: r.qty,
    ...seeCost ? { cost: Number(r.cost) } : {},
    route: r.type === "transfer" || r.type === "transfer_receive" ? [r.wh_from, r.wh_to].filter(Boolean).join(" \u2192 ").replace("\u0412 \u043F\u0443\u0442\u0438", "\u0432 \u043F\u0443\u0442\u0438") : null,
    partner: r.partner,
    reason: r.reason,
    user: r.user_name,
    source: r.source === "manual" ? null : r.source,
    external_id: r.external_id,
    lot_no: r.lot_no
  }));
}
var OBJECTS = ["doc", "item", "count", "user", "company", "purchase_order", "payment", "file"];
async function actions(sql, ctx, q) {
  requireRole(ctx, "manager");
  const uid = q.get("user_id"), ot = q.get("object_type");
  if (uid && !isUuid9(uid))
    throw new HttpError(400, "bad_ref", "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  if (ot && !OBJECTS.includes(ot))
    throw new HttpError(400, "bad_type", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0442\u0438\u043F \u043E\u0431\u044A\u0435\u043A\u0442\u0430");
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
  return rows.map((r) => ({
    id: String(r.id),
    at: r.at,
    user: r.user_name,
    role: r.role,
    action: r.action,
    object_type: r.object_type,
    object_id: r.object_id,
    doc_type: r.doc_type ?? r.a_type,
    doc_number: r.doc_number == null ? null : Number(r.doc_number),
    order_number: r.order_number == null ? null : Number(r.order_number),
    item: r.item_name ?? (r.object_type === "item" ? r.a_name : null),
    partner: r.partner,
    name: r.object_type === "user" ? r.obj_user ?? r.a_name : null,
    new_role: r.a_role,
    file_name: r.a_file,
    amount: r.a_amount == null ? null : Number(r.a_amount),
    before_status: r.b_status
  }));
}

// src/http.ts
init_units();
init_repairs();
init_issues();

// src/ui/app.html
var app_default = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>\u0421\u043A\u043B\u0430\u0434 QR ERP</title>
<style>
:root{--side:#16202e;--sidetext:#dbe2ec;--bg:#f4f6f9;--card:#fff;--text:#1d2129;--muted:#6b7280;--line:#e5e7eb;--accent:#1f6feb;--accent2:#e8f0fe;--ok:#15803d;--okbg:#e7f6ec;--bad:#b42318;--badbg:#fdecea;--warn:#a15c07;--warnbg:#fff4e0;--r:10px}
@media (prefers-color-scheme:dark){:root{--side:#0b0f14;--bg:#111418;--card:#1a1e24;--text:#e6e8eb;--muted:#9aa3ae;--line:#2b313a;--accent:#5b9bff;--accent2:#1d2a40;--ok:#4ade80;--okbg:#14301f;--bad:#ff8a80;--badbg:#3a1a18;--warn:#fbbf24;--warnbg:#3a2a0c}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
.shell{display:grid;grid-template-columns:232px 1fr;min-height:100vh}
aside{background:var(--side);color:var(--sidetext);position:sticky;top:0;height:100vh;overflow-y:auto;display:flex;flex-direction:column;padding:14px 10px}
aside .brand{font-weight:700;font-size:16px;padding:6px 10px 2px;color:#fff}
aside .tenant{font-size:12px;opacity:.7;padding:0 10px 14px}
aside nav{display:flex;flex-direction:column;gap:2px}
aside nav .grp{font-size:11px;text-transform:uppercase;letter-spacing:.06em;opacity:.5;padding:14px 10px 4px}
aside nav button{display:flex;align-items:center;gap:10px;border:0;background:none;color:inherit;padding:9px 10px;border-radius:8px;font:inherit;font-size:14px;text-align:left;cursor:pointer;width:100%}
aside nav button svg{width:18px;height:18px;flex:none;opacity:.85}
aside nav button:hover{background:rgba(255,255,255,.07)}
aside nav button.on{background:var(--accent);color:#fff}
aside nav button .cnt{margin-left:auto;background:rgba(255,255,255,.18);border-radius:999px;font-size:11px;padding:1px 7px}
aside .me{margin-top:auto;padding:12px 10px 0;border-top:1px solid rgba(255,255,255,.1);font-size:13px}
aside .me a{color:inherit;opacity:.75}
.top{display:none}
main{padding:20px 22px 80px;max-width:1240px;width:100%;margin:0 auto}
.ph{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.ph h1{margin:0}.ph .sp{flex:1}
@media (max-width:900px){
  .shell{display:block}
  aside{position:fixed;left:0;top:0;bottom:0;width:260px;z-index:30;transform:translateX(-100%);transition:transform .2s}
  aside.open{transform:none;box-shadow:0 0 0 100vmax rgba(0,0,0,.35)}
  .top{display:flex;position:sticky;top:0;z-index:10;align-items:center;gap:10px;background:var(--card);border-bottom:1px solid var(--line);padding:10px 12px}
  .top button{border:0;background:none;font-size:22px;line-height:1;color:var(--text);padding:4px 6px;cursor:pointer}
  .top b{font-size:15px}
  main{padding:14px 12px 80px}
}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;margin-bottom:12px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:12px 14px;cursor:default}
.tile.link{cursor:pointer}.tile.link:hover{border-color:var(--accent)}
.tile .l{font-size:12px;color:var(--muted)}.tile .v{font-size:22px;font-weight:650;margin-top:2px;font-variant-numeric:tabular-nums}
.tile.warn .v{color:var(--warn)}.tile.bad .v{color:var(--bad)}.tile.ok .v{color:var(--ok)}
.grid2{display:grid;grid-template-columns:2fr 1fr;gap:12px}
@media (max-width:900px){.grid2{grid-template-columns:1fr}}
.chart svg{width:100%;height:220px;display:block}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-top:6px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px}
.icard{background:var(--card);border:1px solid var(--line);border-radius:var(--r);overflow:hidden;cursor:pointer;display:flex;flex-direction:column}
.icard:hover{border-color:var(--accent)}
.icard .ph2{aspect-ratio:4/3;background:var(--bg);display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:32px;font-weight:600;overflow:hidden}
.icard .ph2 img{width:100%;height:100%;object-fit:cover}
.icard .b2{padding:10px 12px}.icard .nm{font-weight:550;line-height:1.3}
.icard .pr{display:flex;justify-content:space-between;margin-top:6px;font-size:13px}
.photo{width:100%;max-width:320px;aspect-ratio:4/3;border-radius:var(--r);background:var(--bg);display:flex;align-items:center;justify-content:center;overflow:hidden;color:var(--muted);font-size:48px;font-weight:600}
.photo img{width:100%;height:100%;object-fit:cover}
.split{display:grid;grid-template-columns:320px 1fr;gap:16px}
@media (max-width:760px){.split{grid-template-columns:1fr}}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.seg button{border:0;background:var(--card);color:var(--muted);padding:7px 12px;font:inherit;font-size:13px;cursor:pointer}
.seg button.on{background:var(--accent2);color:var(--accent);font-weight:600}
.bar{height:6px;background:var(--line);border-radius:999px;overflow:hidden;min-width:60px}.bar i{display:block;height:100%;background:var(--ok)}
h1{font-size:20px;margin:4px 0 12px}
h2{font-size:16px;margin:18px 0 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:14px;margin-bottom:12px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.row>label{flex:1 1 180px}
label{display:block;font-size:13px;color:var(--muted)}
label>input,label>select,label>textarea{margin-top:4px}
input,select,textarea{width:100%;font:inherit;color:var(--text);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:9px 10px;min-height:40px}
input:focus,select:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
input[type=checkbox]{width:auto;min-height:0;margin-right:6px}
.check{display:flex;align-items:center;color:var(--text);font-size:14px;padding:8px 0}
button.b{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:8px;padding:9px 14px;min-height:40px;cursor:pointer}
button.b.p{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
button.b.d{color:var(--bad);border-color:var(--bad)}
button.b.s{padding:5px 10px;min-height:32px;font-size:13px}
button.b:disabled{opacity:.5;cursor:default}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.tw{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:8px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:12px;white-space:nowrap}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr.click{cursor:pointer}
tr.click:hover td{background:var(--accent2)}
.muted{color:var(--muted)}
.small{font-size:13px}
.tag{display:inline-block;font-size:12px;padding:2px 8px;border-radius:999px;background:var(--line);color:var(--text);white-space:nowrap}
.tag.ok{background:var(--okbg);color:var(--ok)}.tag.bad{background:var(--badbg);color:var(--bad)}.tag.warn{background:var(--warnbg);color:var(--warn)}
.msg{padding:10px 12px;border-radius:8px;margin:10px 0;font-size:14px}
.msg.bad{background:var(--badbg);color:var(--bad)}.msg.ok{background:var(--okbg);color:var(--ok)}.msg.warn{background:var(--warnbg);color:var(--warn)}
.pick{position:relative}
.pick .list{position:absolute;left:0;right:0;top:100%;z-index:4;background:var(--card);border:1px solid var(--line);border-radius:8px;margin-top:2px;max-height:260px;overflow:auto;box-shadow:0 6px 24px rgba(0,0,0,.12)}
.pick .list div{padding:9px 10px;cursor:pointer;border-bottom:1px solid var(--line)}
.pick .list div:hover,.pick .list div.on{background:var(--accent2)}
.lines .ln{display:grid;grid-template-columns:1fr 110px 110px 110px 36px;gap:8px;align-items:end;padding:10px 0;border-bottom:1px solid var(--line)}
.lines .ln .nm{font-weight:500}
@media (max-width:640px){.lines .ln{grid-template-columns:1fr 1fr;}.lines .ln .nm{grid-column:1/-1}}
.empty{color:var(--muted);padding:18px 0;text-align:center}
.toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);background:var(--text);color:var(--bg);padding:10px 16px;border-radius:999px;font-size:14px;z-index:20;max-width:92vw}
.login{max-width:420px;margin:12vh auto 0}
.kpi{display:flex;gap:10px;flex-wrap:wrap}.kpi div{flex:1 1 140px;background:var(--bg);border-radius:8px;padding:10px}.kpi b{display:block;font-size:18px}
video{width:100%;max-height:260px;border-radius:8px;background:#000}
</style>
</head>
<body>
<div id="app"></div>
<script>
"use strict";
// ---------- \u043E\u0441\u043D\u043E\u0432\u0430 ----------
const API = location.origin;
const TOKEN_KEY = "qrerp_token";
let TOKEN = localStorage.getItem(TOKEN_KEY) || "";
let ME = null, META = null;
const cache = {};

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked" || k === "disabled" || k === "selected") el[k] = !!v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
// append \u0438 replaceChildren \u043F\u0440\u043E\u043F\u0443\u0441\u043A\u0430\u044E\u0442 \u043F\u0443\u0441\u0442\u044B\u0435 \u0447\u0430\u0441\u0442\u0438 (null, false) \u0438 \u0440\u0430\u0441\u043A\u0440\u044B\u0432\u0430\u044E\u0442 \u0432\u043B\u043E\u0436\u0435\u043D\u043D\u044B\u0435 \u0441\u043F\u0438\u0441\u043A\u0438, \u043A\u0430\u043A h()
const clean = (kids) => kids.flat(Infinity).filter((k) => k != null && k !== false);
for (const m of ["append", "replaceChildren", "prepend"]) { const orig = Element.prototype[m]; Element.prototype[m] = function (...k) { return orig.apply(this, clean(k)); }; }
const $ = (s, root = document) => root.querySelector(s);
function toast(t) { const el = h("div", { class: "toast" }, t); document.body.append(el); setTimeout(() => el.remove(), 2600); }

class ApiError extends Error { constructor(status, data) { super(data?.message || ("\u041E\u0448\u0438\u0431\u043A\u0430 " + status)); this.status = status; this.data = data; } }
async function api(method, path, body) {
  const res = await fetch(API + path, { method, headers: { authorization: "Bearer " + TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("json")) { if (!res.ok) throw new ApiError(res.status, null); return res; }
  const data = await res.json();
  if (res.status === 401) { if (ME) logout(); throw new ApiError(401, data); }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}
const get = (p) => api("GET", p), post = (p, b) => api("POST", p, b ?? {}), put = (p, b) => api("PUT", p, b);
async function download(path) {
  const res = await fetch(API + path, { headers: { authorization: "Bearer " + TOKEN } });
  if (!res.ok) { let m = "\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043A\u0430\u0447\u0430\u0442\u044C"; try { m = (await res.json()).message; } catch {} throw new Error(m); }
  const name = (res.headers.get("content-disposition") || "").match(/filename="([^"]+)"/)?.[1] || "file";
  const url = URL.createObjectURL(await res.blob());
  const a = h("a", { href: url, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function errBox(e) {
  const box = h("div", { class: "msg bad" }, e.message || String(e));
  const det = e.data?.details;
  if (Array.isArray(det) && det.length) box.append(h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u041B\u0438\u0441\u0442"), h("th", {}, "\u0421\u0442\u0440\u043E\u043A\u0430"), h("th", {}, "\u041E\u0448\u0438\u0431\u043A\u0430")),
    det.map((d) => h("tr", {}, h("td", {}, d.sheet), h("td", {}, d.row), h("td", {}, d.message))))));
  return box;
}
async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try { return await fn(); } catch (e) { if (e.status !== 401) { const host = btn?.closest(".card") || $("main"); host.querySelectorAll(":scope > .msg.bad").forEach((x) => x.remove()); host.append(errBox(e)); } }
  finally { if (btn) btn.disabled = false; }
}

// ---------- \u0447\u0438\u0441\u043B\u0430 \u0438 \u0434\u0430\u0442\u044B ----------
const RANK = { device: 0, cashier: 1, storekeeper: 2, manager: 3, owner: 4 };
const can = (role) => ME && RANK[ME.role] >= RANK[role];
const ROLE = { owner: "\u0412\u043B\u0430\u0434\u0435\u043B\u0435\u0446", manager: "\u0423\u043F\u0440\u0430\u0432\u043B\u044F\u044E\u0449\u0438\u0439", storekeeper: "\u041A\u043B\u0430\u0434\u043E\u0432\u0449\u0438\u043A", cashier: "\u041A\u0430\u0441\u0441\u0438\u0440", device: "\u041A\u0430\u0441\u0441\u0430 (\u0443\u0441\u0442\u0440\u043E\u0439\u0441\u0442\u0432\u043E)" };
const KIND = { goods: "\u0422\u043E\u0432\u0430\u0440", ingredient: "\u0418\u043D\u0433\u0440\u0435\u0434\u0438\u0435\u043D\u0442", semi: "\u041F\u043E\u043B\u0443\u0444\u0430\u0431\u0440\u0438\u043A\u0430\u0442", dish: "\u0411\u043B\u044E\u0434\u043E", service: "\u0423\u0441\u043B\u0443\u0433\u0430", consumable: "\u0420\u0430\u0441\u0445\u043E\u0434\u043D\u0438\u043A", tare: "\u0422\u0430\u0440\u0430", kit: "\u041D\u0430\u0431\u043E\u0440" };
const WH_KIND = { store: "\u041C\u0430\u0433\u0430\u0437\u0438\u043D", bar: "\u0411\u0430\u0440", kitchen: "\u041A\u0443\u0445\u043D\u044F", central: "\u0426\u0435\u043D\u0442\u0440\u0430\u043B\u044C\u043D\u044B\u0439", van: "\u041C\u0430\u0448\u0438\u043D\u0430", employee: "\u0423 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430", transit: "\u0412 \u043F\u0443\u0442\u0438" };
const DOC = { receipt: "\u041F\u0440\u0438\u0451\u043C\u043A\u0430", write_off: "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435", transfer: "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435", transfer_receive: "\u041F\u0440\u0438\u0451\u043C \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u044F", return_to_supplier: "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443",
  surplus: "\u0418\u0437\u043B\u0438\u0448\u043A\u0438", opening: "\u041D\u0430\u0447\u0430\u043B\u044C\u043D\u044B\u0435 \u043E\u0441\u0442\u0430\u0442\u043A\u0438", sale: "\u041F\u0440\u043E\u0434\u0430\u0436\u0430", sale_return: "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F", count_adjust: "\u0418\u0442\u043E\u0433 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438" };
const COND = { new: ["\u041D\u043E\u0432\u043E\u0435", "ok"], used: ["\u0411/\u0443", ""], needs_repair: ["\u0422\u0440\u0435\u0431\u0443\u0435\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0430", "warn"], in_repair: ["\u0412 \u0440\u0435\u043C\u043E\u043D\u0442\u0435", "warn"], broken: ["\u041D\u0435\u0440\u0430\u0431\u043E\u0447\u0435\u0435", "bad"],
  written_off: ["\u0421\u043F\u0438\u0441\u0430\u043D\u043E", "bad"], returned: ["\u0412\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u043E \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443", ""] };
const ctag = (c) => { const [t, k] = COND[c] || [c, ""]; return h("span", { class: "tag " + k }, t); };
const ACTIVE_COND = ["new", "used", "needs_repair", "in_repair", "broken"];
const STATUS = { draft: ["\u0427\u0435\u0440\u043D\u043E\u0432\u0438\u043A", "warn"], posted: ["\u041F\u0440\u043E\u0432\u0435\u0434\u0451\u043D", "ok"], cancelled: ["\u041E\u0442\u043C\u0435\u043D\u0451\u043D", "bad"], held: ["\u041E\u0442\u043B\u043E\u0436\u0435\u043D", "warn"], open: ["\u0418\u0434\u0451\u0442", "warn"], completed: ["\u0417\u0430\u0432\u0435\u0440\u0448\u0435\u043D\u0430", "ok"] };
const tag = (s) => { const [t, c] = STATUS[s] || [s, ""]; return h("span", { class: "tag " + c }, t); };
function normQty(v) { return String(v ?? "").trim().replace(",", ".").replace(/\\s/g, ""); }
function qty(v) { if (v == null || v === "") return ""; const n = Number(v); return Number.isFinite(n) ? n.toLocaleString("ru-RU", { maximumFractionDigits: 3 }) : String(v); }
function money(q) { if (q == null || q === "") return ""; return (Number(q) / 100).toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " \u20BC"; }
function toQepik(v) { const s = normQty(v).replace(/\u20BC|azn|man/gi, ""); if (!s) return undefined; if (!/^\\d+(\\.\\d{1,2})?$/.test(s)) throw new Error("\u0426\u0435\u043D\u0430: \u0447\u0438\u0441\u043B\u043E \u0441 \u0434\u0432\u0443\u043C\u044F \u0437\u043D\u0430\u043A\u0430\u043C\u0438 \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u044F\u0442\u043E\u0439, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 3.50"); return Math.round(Number(s) * 100); }
function date(v) { if (!v) return ""; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleDateString("ru-RU"); }
function dt(v) { if (!v) return ""; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }); }
const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const dayStart = (d) => new Date(d + "T00:00:00").toISOString();
const dayEnd = (d) => new Date(d + "T23:59:59.999").toISOString();

async function load(key, path, force) { if (force || !cache[key]) cache[key] = await get(path); return cache[key]; }
const warehouses = (f) => load("wh", "/api/wh/v1/warehouses", f);
function whSelect(list, value, opts = {}) {
  const sel = whSelect0(list, value, opts); if (value && list.some((w) => w.id === value)) sel.value = value; return sel;
}
function whSelect0(list, value, opts = {}) {
  return h("select", { name: opts.name || "warehouse_id", required: opts.required },
    opts.all ? h("option", { value: "" }, opts.all) : (opts.required ? h("option", { value: "" }, "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434") : null),
    list.map((w) => h("option", { value: w.id, selected: w.id === value }, w.name + (w.location ? " \xB7 " + w.location : ""))));
}
function field(label, input) { return h("label", {}, label, input); }

// ---------- \u0432\u044B\u0431\u043E\u0440 \u0442\u043E\u0432\u0430\u0440\u0430 ----------
function itemPicker(onPick, placeholder = "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435, \u043A\u043E\u0434 \u0438\u043B\u0438 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434") {
  const input = h("input", { type: "search", placeholder, autocomplete: "off", enterkeyhint: "search" });
  const list = h("div", { class: "list", hidden: true });
  let timer, found = [], active = 0;
  const close = () => { list.hidden = true; list.replaceChildren(); };
  const choose = (it, pack, q) => { onPick(it, pack, q); input.value = ""; close(); input.focus(); };
  async function search() {
    const term = input.value.trim();
    if (!term) return close();
    found = await get("/api/core/v1/items?limit=20&q=" + encodeURIComponent(term));
    active = 0;
    list.replaceChildren(...(found.length ? found.map((it, i) => h("div", { class: i === 0 ? "on" : "", onmousedown: (e) => { e.preventDefault(); choose(it); } },
      it.name, " ", h("span", { class: "muted small" }, it.code + " \xB7 " + it.base_uom))) : [h("div", { class: "muted" }, "\u041D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E")]));
    list.hidden = false;
  }
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => search().catch(() => {}), 200); });
  input.addEventListener("blur", () => setTimeout(close, 150));
  input.addEventListener("keydown", async (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!found.length) return; active = (active + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length; [...list.children].forEach((c, i) => c.classList.toggle("on", i === active)); }
    if (e.key === "Enter") {
      e.preventDefault();
      const term = input.value.trim(); if (!term) return;
      if (/^\\d{6,14}$/.test(term)) { // \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434 \u0441\u043E \u0441\u043A\u0430\u043D\u0435\u0440\u0430
        try { const b = await get("/api/wh/v1/barcodes/" + encodeURIComponent(term));
          const it = (await get("/api/core/v1/items?limit=50&q=" + encodeURIComponent(b.code))).find((x) => x.id === b.item_id);
          if (it) return choose(it, it.packs.find((p) => p.id === b.pack_id), b.qty);
        } catch (err) { if (err.status !== 404) throw err; }
      }
      clearTimeout(timer); await search();
      if (found[active]) choose(found[active]);
    }
  });
  const scan = "BarcodeDetector" in window ? h("button", { type: "button", class: "b s", title: "\u0421\u043A\u0430\u043D\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u043A\u0430\u043C\u0435\u0440\u043E\u0439", onclick: () => scanCamera((code) => { input.value = code; input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); }) }, "\u041A\u0430\u043C\u0435\u0440\u0430") : null;
  return h("div", { class: "row" }, h("div", { class: "pick", style: "flex:1 1 220px" }, input, list), scan);
}
async function scanCamera(onCode) {
  let stream;
  const video = h("video", { autoplay: true, playsinline: true, muted: true });
  const box = h("div", { class: "card" }, h("div", { class: "row" }, h("b", {}, "\u041D\u0430\u0432\u0435\u0434\u0438\u0442\u0435 \u043A\u0430\u043C\u0435\u0440\u0443 \u043D\u0430 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434"), h("button", { class: "b s", style: "margin-left:auto", onclick: stop }, "\u0417\u0430\u043A\u0440\u044B\u0442\u044C")), video);
  function stop() { stream?.getTracks().forEach((t) => t.stop()); box.remove(); }
  $("main").prepend(box);
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    video.srcObject = stream;
    const det = new BarcodeDetector({ formats: ["ean_13", "ean_8", "code_128", "upc_a", "upc_e", "qr_code"] });
    const tick = async () => { if (!box.isConnected) return; try { const r = await det.detect(video); if (r[0]) { stop(); return onCode(r[0].rawValue); } } catch {} requestAnimationFrame(tick); };
    tick();
  } catch (e) { stop(); toast("\u041A\u0430\u043C\u0435\u0440\u0430 \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430"); }
}

// ---------- \u043A\u0430\u0440\u043A\u0430\u0441 ----------
const ICONS = {
  home: "M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  stock: "M3 7l9-4 9 4-9 4-9-4zm0 5l9 4 9-4M3 17l9 4 9-4",
  items: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  docs: "M6 2h9l5 5v15H6zM14 2v6h6M9 13h8M9 17h8",
  orders: "M3 4h2l2.5 11h11L21 7H6.2M9 20a1 1 0 1 0 0-.01M18 20a1 1 0 1 0 0-.01",
  partners: "M16 11a4 4 0 1 0-8 0M3 21a9 9 0 0 1 18 0M12 7a3 3 0 1 0 0-.01",
  counts: "M9 3h6v3H9zM6 5h12v16H6zM9 11l2 2 4-4M9 17h6",
  reports: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  journal: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  units: "M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z",
  issues: "M16 3h5v5M21 3l-7 7M8 21H3v-5M3 21l7-7M14 21h7v-7M3 3h7v7",
  repairs: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1",
  catalog: "M4 5h16M4 12h16M4 19h16",
  import: "M12 3v12m0 0l-4-4m4 4l4-4M4 17v3h16v-3",
  users: "M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M10 7a4 4 0 1 0 0 .01M21 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8",
};
function icon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(NS, "path"); path.setAttribute("d", ICONS[name] || ""); svg.append(path);
  return svg;
}
const PAGES = [
  ["home", "\u0413\u043B\u0430\u0432\u043D\u0430\u044F", "cashier", "\u0420\u0430\u0431\u043E\u0442\u0430"], ["stock", "\u041E\u0441\u0442\u0430\u0442\u043A\u0438", "cashier"], ["items", "\u0422\u043E\u0432\u0430\u0440\u044B", "cashier"],
  ["units", "\u0422\u0435\u0445\u043D\u0438\u043A\u0430 \u0438 \u0438\u043D\u0441\u0442\u0440\u0443\u043C\u0435\u043D\u0442", "cashier"], ["issues", "\u0412\u044B\u0434\u0430\u0447\u0430 \u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0442", "cashier"], ["repairs", "\u0420\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E", "cashier"], ["docs", "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B", "cashier"], ["orders", "\u0417\u0430\u043A\u0430\u0437\u044B \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430\u043C", "storekeeper"], ["counts", "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F", "cashier"],
  ["journal", "\u0416\u0443\u0440\u043D\u0430\u043B \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u0439", "cashier"],
  ["partners", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0438 \u0438 \u0434\u043E\u043B\u0433\u0438", "manager", "\u0414\u0435\u043D\u044C\u0433\u0438"], ["reports", "\u041E\u0442\u0447\u0451\u0442\u044B", "cashier", "\u0410\u043D\u0430\u043B\u0438\u0437"],
  ["catalog", "\u0421\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438", "storekeeper", "\u041D\u0430\u0441\u0442\u0440\u043E\u0439\u043A\u0438"], ["import", "\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u0438\u0437 Excel", "manager"], ["users", "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438", "owner"],
];
const PARENT = { issue: "issues", newissue: "issues", repair: "repairs", newrepair: "repairs", unit: "units", doc: "docs", newdoc: "docs", count: "counts", item: "items", order: "orders", neworder: "orders", partner: "partners" };
function logout() { TOKEN = ""; ME = null; localStorage.removeItem(TOKEN_KEY); for (const k in cache) delete cache[k]; render(); }
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
window.addEventListener("hashchange", route);

async function render() {
  const app = $("#app");
  if (!TOKEN) return app.replaceChildren(loginView());
  try { ME = ME || await get("/api/core/v1/me"); META = META || await get("/api/wh/v1/reports-meta"); }
  catch (e) { if (e.status === 401) return; return app.replaceChildren(h("main", {}, errBox(e))); }
  const aside = h("aside", {}, h("div", { class: "brand" }, "QR ERP \xB7 \u0421\u043A\u043B\u0430\u0434"), h("div", { class: "tenant" }, ME.tenant),
    h("nav", {}, PAGES.filter((p) => can(p[2])).map(([id, title, , grp]) => [grp ? h("div", { class: "grp" }, grp) : null,
      h("button", { "data-p": id, onclick: () => { aside.classList.remove("open"); go("#" + id); } }, icon(id), h("span", {}, title))])),
    h("div", { class: "me" }, h("div", {}, ME.name), h("div", { class: "small", style: "opacity:.7" }, ROLE[ME.role] || ME.role),
      h("a", { href: "#", onclick: (e) => { e.preventDefault(); logout(); } }, "\u0412\u044B\u0439\u0442\u0438")));
  document.addEventListener("click", (e) => { if (aside.classList.contains("open") && !aside.contains(e.target) && !e.target.closest(".top")) aside.classList.remove("open"); });
  app.replaceChildren(h("div", { class: "shell" }, aside, h("div", {},
    h("div", { class: "top" }, h("button", { "aria-label": "\u041C\u0435\u043D\u044E", onclick: () => aside.classList.toggle("open") }, "\u2630"), h("b", { class: "ttl" }, "\u0421\u043A\u043B\u0430\u0434")),
    h("main", {}))));
  route();
}
function loginView() {
  const inp = h("input", { type: "password", autocomplete: "current-password", placeholder: "\u0422\u043E\u043A\u0435\u043D \u0434\u043E\u0441\u0442\u0443\u043F\u0430" });
  const card = h("div", { class: "card login" }, h("h1", {}, "\u0421\u043A\u043B\u0430\u0434 QR ERP"),
    h("p", { class: "muted small" }, "\u0412\u043E\u0439\u0434\u0438\u0442\u0435 \u0441 \u0442\u043E\u043A\u0435\u043D\u043E\u043C \u0434\u043E\u0441\u0442\u0443\u043F\u0430. \u0412\u043B\u0430\u0434\u0435\u043B\u0435\u0446 \u043F\u043E\u043B\u0443\u0447\u0430\u0435\u0442 \u0435\u0433\u043E \u043F\u0440\u0438 \u0441\u043E\u0437\u0434\u0430\u043D\u0438\u0438 \u0430\u043A\u043A\u0430\u0443\u043D\u0442\u0430, \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438 \u2014 \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438\xBB."),
    h("form", { onsubmit: async (e) => { e.preventDefault(); TOKEN = inp.value.trim(); if (!TOKEN) return;
      try { ME = await get("/api/core/v1/me"); localStorage.setItem(TOKEN_KEY, TOKEN); render(); }
      catch (err) { TOKEN = ""; card.querySelectorAll(".msg").forEach((x) => x.remove()); card.append(h("div", { class: "msg bad" }, err.status === 401 ? "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0442\u043E\u043A\u0435\u043D" : err.message)); } } },
      field("\u0422\u043E\u043A\u0435\u043D", inp), h("div", { class: "actions" }, h("button", { class: "b p", type: "submit" }, "\u0412\u043E\u0439\u0442\u0438"))));
  return card;
}
async function route() {
  if (!ME) return;
  const [page, ...rest] = (location.hash.slice(1) || "home").split("/");
  const arg = rest.join("/");
  const top = PARENT[page] || page;
  document.querySelectorAll("aside nav button").forEach((b) => b.classList.toggle("on", b.dataset.p === top));
  const t = $(".top .ttl"); if (t) t.textContent = (PAGES.find((p) => p[0] === top) || [, "\u0421\u043A\u043B\u0430\u0434"])[1];
  const main = $("main"); if (!main) return;
  main.replaceChildren(h("div", { class: "muted" }, "\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430\u2026"));
  const views = { home: homeView, stock: stockView, items: itemsView, item: itemView, docs: docsView, doc: docView, newdoc: newDocView,
    journal: journalView, units: unitsView, unit: unitView, repairs: repairsView, repair: repairView, newrepair: newRepairView, issues: issuesView, issue: issueView, newissue: newIssueView, orders: ordersView, order: orderView, neworder: newOrderView, partners: partnersView, partner: partnerView,
    counts: countsView, count: countView, reports: reportsView, catalog: catalogView, import: importView, users: usersView };
  try { const v = await (views[page] || homeView)(arg ? decodeURIComponent(arg) : undefined); main.replaceChildren(...[v].flat(Infinity).filter((x) => x != null && x !== false)); window.scrollTo(0, 0); }
  catch (e) { if (e.status !== 401) main.replaceChildren(errBox(e)); }
}
const ph = (title, ...right) => h("div", { class: "ph" }, h("h1", {}, title), h("span", { class: "sp" }), right);
const tile = (label, value, opts = {}) => h("div", { class: "tile " + (opts.tone || "") + (opts.href ? " link" : ""), onclick: opts.href ? () => go(opts.href) : null },
  h("div", { class: "l" }, label), h("div", { class: "v" }, value));
const initials = (name) => (name || "?").split(/\\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
const ago = (d) => { const x = new Date(d); return isNaN(x) ? "" : x.toLocaleDateString("ru-RU", { day: "numeric", month: "short" }); };

// ---------- \u0433\u043B\u0430\u0432\u043D\u0430\u044F ----------
function barChart(days, series) {
  const NS = "http://www.w3.org/2000/svg";
  const W = 700, H = 220, P = { l: 52, r: 8, t: 10, b: 26 };
  const svg = document.createElementNS(NS, "svg"); svg.setAttribute("viewBox", \`0 0 \${W} \${H}\`); svg.setAttribute("preserveAspectRatio", "none");
  const max = Math.max(1, ...days.flatMap((d) => series.map((s) => d[s.key] || 0)));
  const nice = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); return Math.ceil(max / p) * p; })();
  const el = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text != null) e.textContent = text; svg.append(e); return e; };
  const ih = H - P.t - P.b, iw = W - P.l - P.r, gw = iw / days.length, bw = Math.max(2, (gw - 6) / series.length);
  for (let i = 0; i <= 4; i++) { const y = P.t + ih - ih * i / 4;
    el("line", { x1: P.l, x2: W - P.r, y1: y, y2: y, stroke: "currentColor", "stroke-opacity": i ? .08 : .25 });
    el("text", { x: P.l - 6, y: y + 4, "text-anchor": "end", "font-size": 10, fill: "currentColor", "fill-opacity": .55 }, series[0].money ? (nice * i / 4 / 100).toLocaleString("ru-RU", { maximumFractionDigits: 0 }) : Math.round(nice * i / 4)); }
  days.forEach((d, i) => {
    series.forEach((s, j) => { const v = d[s.key] || 0, bh = ih * v / nice;
      const r = el("rect", { x: P.l + i * gw + 3 + j * bw, y: P.t + ih - bh, width: bw - 1, height: Math.max(0, bh), rx: 2, fill: s.color });
      const t = document.createElementNS(NS, "title"); t.textContent = date(d.day) + " \xB7 " + s.label + ": " + (s.money ? money(v) : v); r.append(t); });
    if (i % 2 === days.length % 2 || days.length < 10) el("text", { x: P.l + i * gw + gw / 2, y: H - 8, "text-anchor": "middle", "font-size": 10, fill: "currentColor", "fill-opacity": .55 },
      new Date(d.day + "T12:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "numeric" }));
  });
  return h("div", { class: "chart" }, svg, h("div", { class: "legend" }, series.map((s) => h("span", {}, h("i", { style: "background:" + s.color }), s.label))));
}
async function homeView() {
  const whs = await warehouses();
  const sel = whSelect(whs, sessionStorage.getItem("whHome") || "", { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" });
  const body = h("div", {});
  async function draw() {
    sessionStorage.setItem("whHome", sel.value);
    const d = await get("/api/wh/v1/dashboard" + (sel.value ? "?warehouse_id=" + sel.value : ""));
    const t = d.tiles, money_ = ME.can_see_cost, boss = can("manager");
    const today = d.days.at(-1) || {};
    const att = [
      t.negative && ["\u0422\u043E\u0432\u0430\u0440\u044B \u0432 \u043C\u0438\u043D\u0443\u0441\u0435", t.negative, "bad", "#stock"], t.below_min && ["\u041D\u0438\u0436\u0435 \u043C\u0438\u043D\u0438\u043C\u0443\u043C\u0430", t.below_min, "warn", "#reports/below-min"],
      t.expiring && ["\u0421\u0440\u043E\u043A \u0438\u0441\u0442\u0435\u043A\u0430\u0435\u0442 \u0437\u0430 3 \u0434\u043D\u044F", t.expiring, "warn", "#reports/expiring"], t.in_transit && ["\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u044F \u0432 \u043F\u0443\u0442\u0438", t.in_transit, "warn", "#docs"],
      t.drafts && ["\u0427\u0435\u0440\u043D\u043E\u0432\u0438\u043A\u0438 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u043E\u0432", t.drafts, "", "#docs"], t.held_sales && ["\u041E\u0442\u043B\u043E\u0436\u0435\u043D\u043D\u044B\u0435 \u0447\u0435\u043A\u0438", t.held_sales, "warn", "#docs"],
      t.unmatched_7d && ["\u0421\u0442\u0440\u043E\u043A\u0438 \u0447\u0435\u043A\u043E\u0432 \u0431\u0435\u0437 \u0442\u043E\u0432\u0430\u0440\u0430 (7 \u0434\u043D\u0435\u0439)", t.unmatched_7d, "bad", "#docs"], t.open_counts && ["\u0418\u0434\u0451\u0442 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F", t.open_counts, "", "#counts"],
      t.late_repairs && ["\u0420\u0435\u043C\u043E\u043D\u0442 \u0434\u043E\u043B\u044C\u0448\u0435 \u0441\u0440\u043E\u043A\u0430", t.late_repairs, "bad", "#repairs"], t.maint_overdue && ["\u041F\u043E\u0440\u0430 \u043D\u0430 \u0422\u041E (\u0441\u0440\u043E\u043A \u043F\u0440\u043E\u0448\u0451\u043B)", t.maint_overdue, "warn", "#repairs/due"],
      t.open_repairs && ["\u041E\u0442\u043A\u0440\u044B\u0442\u044B\u0435 \u0437\u0430\u044F\u0432\u043A\u0438 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E", t.open_repairs, "", "#repairs"],
      t.issued_overdue && [can("storekeeper") ? "\u0422\u0435\u0445\u043D\u0438\u043A\u0430 \u043D\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430 \u0432 \u0441\u0440\u043E\u043A" : "\u0412\u0430\u0448\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0430: \u0441\u0440\u043E\u043A \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430 \u043F\u0440\u043E\u0448\u0451\u043B", t.issued_overdue, "bad", "#issues"],
      t.issued_to_ack && ["\u041F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0438", t.issued_to_ack, "warn", "#issues"],
    ].filter(Boolean);
    const series = boss ? [{ key: "revenue", label: "\u0412\u044B\u0440\u0443\u0447\u043A\u0430", color: "#1f6feb", money: true }, { key: "sold_cost", label: "\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C \u043F\u0440\u043E\u0434\u0430\u0436", color: "#9db9e6", money: true }, { key: "written_off", label: "\u0421\u043F\u0438\u0441\u0430\u043D\u043E", color: "#e5484d", money: true }]
      : money_ ? [{ key: "received", label: "\u041F\u0440\u0438\u043D\u044F\u0442\u043E", color: "#30a46c", money: true }, { key: "sold_cost", label: "\u041F\u0440\u043E\u0434\u0430\u043D\u043E \u043F\u043E \u0441\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u0438", color: "#1f6feb", money: true }, { key: "written_off", label: "\u0421\u043F\u0438\u0441\u0430\u043D\u043E", color: "#e5484d", money: true }]
      : [{ key: "checks", label: "\u0427\u0435\u043A\u043E\u0432", color: "#1f6feb" }];
    const tot = (k) => d.days.reduce((a, x) => a + (x[k] || 0), 0);
    body.replaceChildren(
      h("div", { class: "tiles" },
        boss ? tile("\u0412\u044B\u0440\u0443\u0447\u043A\u0430 \u0441\u0435\u0433\u043E\u0434\u043D\u044F", money(today.revenue || 0), { tone: "ok" }) : null,
        tile("\u0427\u0435\u043A\u043E\u0432 \u0441\u0435\u0433\u043E\u0434\u043D\u044F", today.checks || 0),
        money_ ? tile("\u041E\u0441\u0442\u0430\u0442\u043E\u043A \u043F\u043E \u0441\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u0438", money(t.stock_cost), { href: "#stock" }) : null,
        tile("\u041E\u0441\u0442\u0430\u0442\u043E\u043A \u043F\u043E \u0446\u0435\u043D\u0430\u043C \u043F\u0440\u043E\u0434\u0430\u0436\u0438", money(t.stock_retail), { href: "#stock" }),
        tile("\u041F\u043E\u0437\u0438\u0446\u0438\u0439 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435", t.items_in_stock, { href: "#stock" }),
        can("storekeeper") ? tile("\u041E\u0442\u043A\u0440\u044B\u0442\u044B\u0435 \u0437\u0430\u043A\u0430\u0437\u044B", t.open_orders, { href: "#orders" }) : null,
        boss ? tile("\u0414\u043E\u043B\u0433 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430\u043C", money(t.supplier_debt), { tone: t.supplier_debt ? "warn" : "", href: "#partners" }) : null),
      h("div", { class: "grid2" },
        h("div", { class: "card" }, h("div", { class: "row", style: "align-items:center" }, h("b", {}, "\u041F\u043E\u0441\u043B\u0435\u0434\u043D\u0438\u0435 14 \u0434\u043D\u0435\u0439"), h("span", { class: "sp", style: "flex:1" }),
          boss ? h("span", { class: "muted small" }, "\u0412\u044B\u0440\u0443\u0447\u043A\u0430 " + money(tot("revenue")) + (tot("revenue") ? " \xB7 \u043C\u0430\u0440\u0436\u0430 " + money(tot("revenue") - tot("sold_cost")) : "")) : null),
          barChart(d.days, series)),
        h("div", { class: "card" }, h("b", {}, "\u0422\u0440\u0435\u0431\u0443\u0435\u0442 \u0432\u043D\u0438\u043C\u0430\u043D\u0438\u044F"),
          att.length ? h("div", { style: "margin-top:8px" }, att.map(([l, v, tone, href]) => h("div", { class: "row click", style: "justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--line);cursor:pointer", onclick: () => go(href) },
            h("span", {}, l), h("span", { class: "tag " + tone }, v)))) : h("div", { class: "empty" }, "\u0412\u0441\u0451 \u0432 \u043F\u043E\u0440\u044F\u0434\u043A\u0435"),
          h("b", { style: "display:block;margin-top:16px" }, "\u041F\u0440\u043E\u0434\u0430\u0451\u0442\u0441\u044F \u043B\u0443\u0447\u0448\u0435 \u0432\u0441\u0435\u0433\u043E, 7 \u0434\u043D\u0435\u0439"),
          d.top.length ? h("table", { style: "margin-top:6px" }, d.top.map((r) => h("tr", { class: "click", onclick: () => go("#item/" + r.id) }, h("td", {}, r.name), h("td", { class: "n" }, qty(r.qty) + " " + r.unit),
            boss ? h("td", { class: "n" }, money(r.revenue)) : null))) : h("div", { class: "empty" }, "\u041F\u0440\u043E\u0434\u0430\u0436 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))));
  }
  sel.addEventListener("change", () => guard(null, draw));
  await draw();
  const acts = can("storekeeper") ? [h("button", { class: "b p", onclick: () => go("#newdoc/receipt") }, "\u041F\u0440\u0438\u0451\u043C\u043A\u0430"), h("button", { class: "b", onclick: () => go("#neworder") }, "\u0417\u0430\u043A\u0430\u0437 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443"),
    h("button", { class: "b", onclick: () => go("#newdoc/transfer") }, "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435"), h("button", { class: "b", onclick: () => go("#newdoc/write_off") }, "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435")] : [];
  return [ph("\u0414\u043E\u0431\u0440\u044B\u0439 \u0434\u0435\u043D\u044C, " + ME.name.split(" ")[0], h("div", { style: "min-width:220px" }, sel)), acts.length ? h("div", { class: "actions", style: "margin:0 0 14px" }, acts) : null, body];
}

// ---------- \u0442\u043E\u0432\u0430\u0440\u044B ----------
async function itemsView() {
  const list = await load("items", "/api/core/v1/items?limit=1000", true);
  const filter = h("input", { type: "search", placeholder: "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435, \u043A\u043E\u0434 \u0438\u043B\u0438 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434" });
  const kind = h("select", {}, h("option", { value: "" }, "\u0412\u0441\u0435 \u0432\u0438\u0434\u044B"), Object.entries(KIND).map(([k, v]) => h("option", { value: k }, v)));
  const box = h("div", { class: "cards" });
  const photos = {};
  function draw() {
    const q = filter.value.trim().toLowerCase();
    const rows = list.filter((i) => (!kind.value || i.kind === kind.value) && (!q || i.name.toLowerCase().includes(q) || i.code.toLowerCase().includes(q) || i.barcodes.includes(q)));
    box.replaceChildren(rows.length ? rows.slice(0, 300).map((i) => h("div", { class: "icard", onclick: () => go("#item/" + i.id) },
      h("div", { class: "ph2" }, photos[i.id] ? h("img", { src: photos[i.id], alt: "" }) : initials(i.name)),
      h("div", { class: "b2" }, h("div", { class: "nm" }, i.name), h("div", { class: "muted small" }, i.code + " \xB7 " + (KIND[i.kind] || i.kind)),
        h("div", { class: "pr" }, h("span", { class: "muted" }, i.base_uom), h("b", {}, i.sale_price != null ? money(i.sale_price) : ""))))) : h("div", { class: "empty" }, "\u041D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E"));
  }
  filter.addEventListener("input", draw); kind.addEventListener("change", draw); draw();
  (async () => { for (const i of list.filter((x) => x.has_photo).slice(0, 60)) { try { photos[i.id] = (await get("/api/core/v1/items/" + i.id)).photo; } catch {} } if (box.isConnected) draw(); })();
  return [ph("\u0422\u043E\u0432\u0430\u0440\u044B", can("manager") ? h("button", { class: "b p", onclick: () => go("#catalog/items") }, "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0442\u043E\u0432\u0430\u0440") : null),
    h("div", { class: "card" }, h("div", { class: "row" }, field("\u041F\u043E\u0438\u0441\u043A", filter), field("\u0412\u0438\u0434", kind))), box];
}
function resizeImage(file, max = 480) {
  return new Promise((resolve, reject) => {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => { const k = Math.min(1, max / Math.max(img.width, img.height)); const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); resolve(c.toDataURL("image/jpeg", 0.82)); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0442\u043A\u0440\u044B\u0442\u044C \u043A\u0430\u0440\u0442\u0438\u043D\u043A\u0443")); };
    img.src = url;
  });
}
async function itemView(id) {
  const it = await get("/api/core/v1/items/" + encodeURIComponent(id));
  const edit = can("manager");
  const photo = h("div", { class: "photo" }, it.photo ? h("img", { src: it.photo, alt: it.name }) : initials(it.name));
  const fileIn = h("input", { type: "file", accept: "image/*", hidden: true, onchange: (e) => guard(null, async () => {
    const f = e.target.files[0]; if (!f) return; const data = await resizeImage(f);
    await api("PATCH", "/api/core/v1/items/" + it.id, { photo: data }); toast("\u0424\u043E\u0442\u043E \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E"); route(); }) });
  const price = h("input", { inputmode: "decimal", value: it.sale_price != null ? (it.sale_price / 100).toFixed(2) : "", placeholder: "0.00" });
  const name = h("input", { value: it.name });
  const totalQty = it.stock.reduce((a, s) => a + Number(s.qty), 0);
  const left = h("div", {}, photo, edit ? h("div", { class: "actions" }, fileIn, h("button", { class: "b s", onclick: () => fileIn.click() }, it.photo ? "\u0417\u0430\u043C\u0435\u043D\u0438\u0442\u044C \u0444\u043E\u0442\u043E" : "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0444\u043E\u0442\u043E"),
    it.photo ? h("button", { class: "b s d", onclick: (e) => guard(e.target, async () => { await api("PATCH", "/api/core/v1/items/" + it.id, { photo: null }); route(); }) }, "\u0423\u0431\u0440\u0430\u0442\u044C") : null) : null,
    h("div", { class: "card", style: "margin-top:12px" }, h("table", {}, [["\u041A\u043E\u0434", it.code], ["\u0412\u0438\u0434", KIND[it.kind] || it.kind], ["\u0415\u0434\u0438\u043D\u0438\u0446\u0430", it.base_uom],
      it.packs.length && ["\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0438", it.packs.map((p) => p.name + " = " + qty(p.factor)).join(", ")], it.barcodes.length && ["\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u044B", it.barcodes.join(", ")],
      it.is_alcohol && ["\u0410\u043B\u043A\u043E\u0433\u043E\u043B\u044C", "\u0434\u0430"], it.track_expiry && ["\u0421\u0440\u043E\u043A\u0438 \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438", "\u0443\u0447\u0438\u0442\u044B\u0432\u0430\u044E\u0442\u0441\u044F"]].filter(Boolean).map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v))))));
  const right = h("div", {},
    h("div", { class: "tiles" }, tile("\u041E\u0441\u0442\u0430\u0442\u043E\u043A \u0432\u0441\u0435\u0433\u043E", qty(totalQty) + " " + it.base_uom), tile("\u041F\u0440\u043E\u0434\u0430\u043D\u043E \u0437\u0430 30 \u0434\u043D\u0435\u0439", qty(it.sold_30d) + " " + it.base_uom),
      tile("\u0426\u0435\u043D\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0438", it.sale_price != null ? money(it.sale_price) : "\u043D\u0435 \u0437\u0430\u0434\u0430\u043D\u0430"),
      it.avg_cost != null ? tile("\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C \u0437\u0430 \u0435\u0434.", money(it.avg_cost)) : null,
      it.markup_pct != null ? tile("\u041D\u0430\u0446\u0435\u043D\u043A\u0430", it.markup_pct + "%", { tone: it.markup_pct < 0 ? "bad" : "ok" }) : null,
      it.last_purchase ? tile("\u041F\u043E\u0441\u043B\u0435\u0434\u043D\u044F\u044F \u0437\u0430\u043A\u0443\u043F\u043A\u0430", money(it.last_purchase.unit_price) + " \xB7 " + ago(it.last_purchase.date)) : null),
    edit ? h("div", { class: "card" }, h("form", { onsubmit: (e) => { e.preventDefault(); guard(e.target.querySelector("button"), async () => {
      const b = { name: name.value.trim() }; const p = toQepik(price.value); b.sale_price = p === undefined ? null : p;
      await api("PATCH", "/api/core/v1/items/" + it.id, b); toast("\u0421\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E"); cache.items = null; route(); }); } },
      h("div", { class: "row" }, field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", name), field("\u0426\u0435\u043D\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u0437\u0430 " + it.base_uom + ", \u20BC", price)), h("div", { class: "actions" }, h("button", { class: "b p", type: "submit" }, "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C")))) : null,
    it.track_units ? h("div", { class: "card" }, h("div", { class: "row", style: "align-items:center" }, h("b", {}, "\u0415\u0434\u0438\u043D\u0438\u0446\u044B \u043F\u043E \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u044E"), h("span", { style: "flex:1" }),
        h("button", { class: "b s", onclick: () => go("#units/" + encodeURIComponent(it.code)) }, "\u0412\u0441\u0435 \u0435\u0434\u0438\u043D\u0438\u0446\u044B")),
      it.units.length ? h("table", { style: "margin-top:6px" }, it.units.map((u) => h("tr", {}, h("td", {}, u.warehouse || "\u2014"), h("td", {}, ctag(u.condition)), h("td", { class: "n" }, u.n + " \u0448\u0442.")))) : h("div", { class: "empty" }, "\u0415\u0434\u0438\u043D\u0438\u0446 \u043D\u0435\u0442")) : null,
    h("div", { class: "card" }, h("b", {}, "\u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u043F\u043E \u0441\u043A\u043B\u0430\u0434\u0430\u043C"), it.stock.length ? h("div", { class: "tw" }, h("table", { style: "margin-top:6px" }, h("tr", {}, h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", { class: "n" }, "\u041E\u0441\u0442\u0430\u0442\u043E\u043A"), h("th", { class: "n" }, "\u041C\u0438\u043D\u0438\u043C\u0443\u043C"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C") : null),
      it.stock.map((s) => h("tr", {}, h("td", {}, s.warehouse), h("td", { class: "n" }, h("span", { class: Number(s.qty) < 0 ? "tag bad" : s.min_qty != null && Number(s.qty) < Number(s.min_qty) ? "tag warn" : "" }, qty(s.qty))),
        h("td", { class: "n muted" }, s.min_qty != null ? qty(s.min_qty) : "\u2014"), ME.can_see_cost ? h("td", { class: "n" }, money(s.cost)) : null)))) : h("div", { class: "empty" }, "\u041D\u0430 \u0441\u043A\u043B\u0430\u0434\u0430\u0445 \u043D\u0435\u0442")),
    can("storekeeper") ? h("div", { class: "actions" }, h("button", { class: "b", onclick: () => go("#reports/item-card?item=" + encodeURIComponent(it.code)) }, "\u0414\u0432\u0438\u0436\u0435\u043D\u0438\u0435 \u0442\u043E\u0432\u0430\u0440\u0430"),
      h("button", { class: "b", onclick: () => guard(null, async () => { const r = await get("/api/core/v1/items/" + it.id + "/recipe");
        toast(r ? "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u0430: " + r.lines.map((l) => l.name + " " + qty(l.qty_gross)).join(", ") : "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B \u043D\u0435\u0442"); }) }, "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u0430")) : null);
  return [ph(it.name, h("button", { class: "b", onclick: () => go("#items") }, "\u0412\u0441\u0435 \u0442\u043E\u0432\u0430\u0440\u044B")), h("div", { class: "split" }, left, right)];
}

// ---------- \u0437\u0430\u043A\u0430\u0437\u044B \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430\u043C ----------
const OSTATE = { ordered: ["\u0417\u0430\u043A\u0430\u0437\u0430\u043D", "warn"], partial: ["\u041F\u0440\u0438\u0448\u0451\u043B \u0447\u0430\u0441\u0442\u0438\u0447\u043D\u043E", "warn"], received: ["\u041F\u0440\u0438\u0448\u0451\u043B", "ok"], closed: ["\u0417\u0430\u043A\u0440\u044B\u0442", ""], cancelled: ["\u041E\u0442\u043C\u0435\u043D\u0451\u043D", "bad"] };
const otag = (s) => { const [t, c] = OSTATE[s] || [s, ""]; return h("span", { class: "tag " + c }, t); };
async function ordersView() {
  const st = h("select", {}, h("option", { value: "open" }, "\u041E\u0442\u043A\u0440\u044B\u0442\u044B\u0435"), h("option", { value: "closed" }, "\u0417\u0430\u043A\u0440\u044B\u0442\u044B\u0435"), h("option", { value: "cancelled" }, "\u041E\u0442\u043C\u0435\u043D\u0451\u043D\u043D\u044B\u0435"), h("option", { value: "" }, "\u0412\u0441\u0435"));
  const box = h("div", {});
  async function draw() { const rows = await get("/api/wh/v1/purchase-orders" + (st.value ? "?status=" + st.value : ""));
    box.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u2116"), h("th", {}, "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A"), h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", {}, "\u041E\u0436\u0438\u0434\u0430\u0435\u0442\u0441\u044F"), h("th", {}, "\u0421\u0442\u0430\u0442\u0443\u0441"), h("th", { class: "n" }, "\u0421\u0443\u043C\u043C\u0430")),
      rows.map((o) => h("tr", { class: "click", onclick: () => go("#order/" + o.id) }, h("td", {}, o.number), h("td", {}, o.partner), h("td", {}, o.warehouse),
        h("td", {}, o.expected_at ? h("span", { class: o.state !== "received" && o.expected_at < today() ? "tag bad" : "" }, date(o.expected_at)) : "\u2014"), h("td", {}, otag(o.state)), h("td", { class: "n" }, money(o.total)))))) : h("div", { class: "empty" }, "\u0417\u0430\u043A\u0430\u0437\u043E\u0432 \u043D\u0435\u0442")); }
  st.addEventListener("change", () => guard(null, draw)); await draw();
  return [ph("\u0417\u0430\u043A\u0430\u0437\u044B \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430\u043C", h("button", { class: "b p", onclick: () => go("#neworder") }, "\u041D\u043E\u0432\u044B\u0439 \u0437\u0430\u043A\u0430\u0437")), h("div", { class: "card" }, h("div", { class: "row" }, field("\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C", st)), h("div", { style: "margin-top:10px" }, box))];
}
async function newOrderView() {
  const [whs, partners] = await Promise.all([warehouses(), load("partners", "/api/core/v1/partners", true)]);
  const wh = whSelect(whs, sessionStorage.getItem("wh") || "", { required: true });
  const partner = h("select", {}, h("option", { value: "" }, "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430"), partners.map((p) => h("option", { value: p.id }, p.name)));
  const exp = h("input", { type: "date", min: today() }); const note = h("input", { placeholder: "\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439 \u0434\u043B\u044F \u0441\u0435\u0431\u044F" });
  const lines = []; const box = h("div", { class: "lines" }); const total = h("div", { class: "muted" });
  const recalc = () => { let s = 0; for (const l of lines) { const p = Number(normQty(l.price.value)), q = Number(normQty(l.qty.value)); if (p && q) s += p * q * 100; } total.replaceChildren("\u0421\u0442\u0440\u043E\u043A: " + lines.length + (s ? " \xB7 \u0421\u0443\u043C\u043C\u0430: " + money(Math.round(s)) : "")); };
  async function add(it) {
    if (lines.some((l) => l.item.id === it.id)) return toast("\u042D\u0442\u043E\u0442 \u0442\u043E\u0432\u0430\u0440 \u0443\u0436\u0435 \u0432 \u0437\u0430\u043A\u0430\u0437\u0435");
    let last = null; try { last = ME.can_see_cost ? (await get("/api/core/v1/items/" + it.id)).last_purchase : null; } catch {}
    const l = { item: it, qty: h("input", { inputmode: "decimal", value: "1" }), price: h("input", { inputmode: "decimal", value: last ? (last.unit_price / 100).toFixed(2) : "" }) };
    [l.qty, l.price].forEach((x) => x.addEventListener("input", recalc));
    l.el = h("div", { class: "ln" }, h("div", { class: "nm" }, it.name, h("div", { class: "muted small" }, it.code + (last ? " \xB7 \u043F\u0440\u043E\u0448\u043B\u0430\u044F \u0446\u0435\u043D\u0430 " + money(last.unit_price) : ""))),
      field("\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E, " + it.base_uom, l.qty), field("\u0426\u0435\u043D\u0430 \u0437\u0430 " + it.base_uom + ", \u20BC", l.price), h("span"),
      h("button", { type: "button", class: "b s d", onclick: () => { lines.splice(lines.indexOf(l), 1); l.el.remove(); recalc(); } }, "\xD7"));
    lines.push(l); box.append(l.el); l.qty.focus(); l.qty.select(); recalc();
  }
  const btn = h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
    if (!partner.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430"); if (!wh.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434"); if (!lines.length) throw new Error("\u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0442\u043E\u0432\u0430\u0440\u044B");
    const body = { partner_id: partner.value, warehouse_id: wh.value, expected_at: exp.value || undefined, note: note.value.trim() || undefined,
      lines: lines.map((l) => { const p = toQepik(l.price.value); if (p === undefined) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443 \u0434\u043B\u044F \xAB" + l.item.name + "\xBB"); return { item: l.item.id, qty: normQty(l.qty.value), price: p }; }) };
    const o = await post("/api/wh/v1/purchase-orders", body); toast("\u0417\u0430\u043A\u0430\u0437 \u2116" + o.number + " \u0441\u043E\u0437\u0434\u0430\u043D"); go("#order/" + o.id); }) }, "\u0421\u043E\u0437\u0434\u0430\u0442\u044C \u0437\u0430\u043A\u0430\u0437");
  return [ph("\u041D\u043E\u0432\u044B\u0439 \u0437\u0430\u043A\u0430\u0437 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443"), h("div", { class: "card" }, h("div", { class: "row" }, field("\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A", partner), field("\u0421\u043A\u043B\u0430\u0434", wh), field("\u041E\u0436\u0438\u0434\u0430\u0435\u0442\u0441\u044F", exp), field("\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", note)),
    !partners.length ? h("div", { class: "msg warn" }, "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442. \u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0438\u0445 \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0421\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438\xBB.") : null,
    h("h2", {}, "\u0422\u043E\u0432\u0430\u0440\u044B"), h("p", { class: "muted small" }, "\u0426\u0435\u043D\u044B \u043F\u043E\u0434\u0441\u0442\u0430\u0432\u043B\u044F\u044E\u0442\u0441\u044F \u0438\u0437 \u043F\u043E\u0441\u043B\u0435\u0434\u043D\u0435\u0439 \u043F\u0440\u0438\u0451\u043C\u043A\u0438, \u0438\u0445 \u043C\u043E\u0436\u043D\u043E \u043F\u043E\u043C\u0435\u043D\u044F\u0442\u044C. \u0426\u0435\u043D\u0430 \u2014 \u0437\u0430 \u0431\u0430\u0437\u043E\u0432\u0443\u044E \u0435\u0434\u0438\u043D\u0438\u0446\u0443 \u0442\u043E\u0432\u0430\u0440\u0430."),
    itemPicker(add), box, total, h("div", { class: "actions" }, btn, h("button", { class: "b", onclick: () => history.back() }, "\u041E\u0442\u043C\u0435\u043D\u0430")))];
}
async function orderView(id) {
  const o = await get("/api/wh/v1/purchase-orders/" + encodeURIComponent(id));
  const open = o.status === "open" && o.state !== "received";
  const inputs = o.lines.map((l) => ({ l, qty: h("input", { inputmode: "decimal", value: Number(l.remaining) > 0 ? l.remaining : "0", style: "max-width:100px;text-align:right" }),
    price: h("input", { inputmode: "decimal", value: (l.price / 100).toFixed(2), style: "max-width:100px;text-align:right" }) }));
  const ref = h("input", { placeholder: "\u041D\u043E\u043C\u0435\u0440 \u043D\u0430\u043A\u043B\u0430\u0434\u043D\u043E\u0439" });
  const pct = (l) => Math.min(100, Math.round(Number(l.received) / Number(l.qty) * 100));
  const card = h("div", { class: "card" },
    h("div", { class: "tw" }, h("table", {}, [["\u0421\u0442\u0430\u0442\u0443\u0441", otag(o.state)], ["\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A", o.partner], ["\u0421\u043A\u043B\u0430\u0434", o.warehouse], ["\u041E\u0436\u0438\u0434\u0430\u0435\u0442\u0441\u044F", o.expected_at ? date(o.expected_at) : "\u2014"], ["\u0421\u0443\u043C\u043C\u0430", money(o.total)], o.note && ["\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", o.note], ["\u0421\u043E\u0437\u0434\u0430\u043B", (o.created_by || "") + ", " + dt(o.created_at)]].filter(Boolean).map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v))))),
    h("h2", {}, "\u0422\u043E\u0432\u0430\u0440\u044B"), h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u043E\u0432\u0430\u0440"), h("th", { class: "n" }, "\u0417\u0430\u043A\u0430\u0437\u0430\u043D\u043E"), h("th", {}, "\u041F\u0440\u0438\u0448\u043B\u043E"), h("th", { class: "n" }, "\u0426\u0435\u043D\u0430"), open ? h("th", { class: "n" }, "\u041F\u0440\u0438\u043D\u0438\u043C\u0430\u0435\u043C") : null, open ? h("th", { class: "n" }, "\u0426\u0435\u043D\u0430 \u0432 \u043D\u0430\u043A\u043B\u0430\u0434\u043D\u043E\u0439") : null),
      inputs.map(({ l, qty: q, price }) => h("tr", {}, h("td", {}, l.name, h("div", { class: "muted small" }, l.code)), h("td", { class: "n" }, qty(l.qty) + " " + l.unit),
        h("td", {}, h("div", { class: "small" }, qty(l.received) + " " + l.unit), h("div", { class: "bar" }, h("i", { style: "width:" + pct(l) + "%" }))), h("td", { class: "n" }, money(l.price)),
        open ? h("td", { class: "n" }, q) : null, open ? h("td", { class: "n" }, price) : null)))),
    o.receipts.length ? [h("h2", {}, "\u041F\u0440\u0438\u0451\u043C\u043A\u0438"), h("div", {}, o.receipts.map((r) => h("div", {}, h("a", { href: "#doc/" + r.id }, "\u041F\u0440\u0438\u0451\u043C\u043A\u0430 \u2116" + r.number + " \u043E\u0442 " + date(r.doc_date)), " ", tag(r.status))))] : null);
  const acts = h("div", { class: "actions" });
  if (open) acts.append(field("\u041D\u0430\u043A\u043B\u0430\u0434\u043D\u0430\u044F", ref), h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
    const lines = inputs.map(({ l, qty: q, price }) => ({ item: l.item_id, qty: normQty(q.value) || "0", price: toQepik(price.value) })).filter((x) => Number(x.qty) > 0);
    if (!lines.length) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435, \u0441\u043A\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u0438\u0448\u043B\u043E");
    const r = await post("/api/wh/v1/purchase-orders/" + o.id + "/receive", { lines, order_ref: ref.value.trim() || undefined }); toast("\u041F\u0440\u0438\u0451\u043C\u043A\u0430 \u2116" + r.doc_number + " \u043F\u0440\u043E\u0432\u0435\u0434\u0435\u043D\u0430"); route(); }) }, "\u041F\u0440\u0438\u043D\u044F\u0442\u044C \u043D\u0430 \u0441\u043A\u043B\u0430\u0434"));
  if (o.status === "open" && can("manager")) acts.append(o.receipts.some((r) => r.status === "posted")
    ? h("button", { class: "b", onclick: (e) => { if (confirm("\u0417\u0430\u043A\u0440\u044B\u0442\u044C \u0437\u0430\u043A\u0430\u0437? \u041D\u0435\u0434\u043E\u043F\u043E\u0441\u0442\u0430\u0432\u043B\u0435\u043D\u043D\u043E\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0435 \u0436\u0434\u0451\u043C.")) guard(e.target, async () => { await post("/api/wh/v1/purchase-orders/" + o.id + "/close"); route(); }); } }, "\u0417\u0430\u043A\u0440\u044B\u0442\u044C \u0437\u0430\u043A\u0430\u0437")
    : h("button", { class: "b d", onclick: (e) => { if (confirm("\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u043A\u0430\u0437 \u2116" + o.number + "?")) guard(e.target, async () => { await post("/api/wh/v1/purchase-orders/" + o.id + "/cancel"); route(); }); } }, "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u043A\u0430\u0437"));
  card.append(acts);
  return [ph("\u0417\u0430\u043A\u0430\u0437 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443 \u2116" + o.number, h("button", { class: "b", onclick: () => go("#orders") }, "\u0412\u0441\u0435 \u0437\u0430\u043A\u0430\u0437\u044B")), card];
}

// ---------- \u0442\u0435\u0445\u043D\u0438\u043A\u0430 \u0438 \u0438\u043D\u0441\u0442\u0440\u0443\u043C\u0435\u043D\u0442 ----------
async function unitsView(itemCode) {
  const whs = await warehouses();
  const wh = whSelect(whs, "", { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" });
  const cond = h("select", {}, h("option", { value: "active" }, "\u0412\u0441\u0435 \u0432 \u0440\u0430\u0431\u043E\u0442\u0435"), ACTIVE_COND.map((c) => h("option", { value: c }, COND[c][0])),
    h("option", { value: "written_off" }, "\u0421\u043F\u0438\u0441\u0430\u043D\u043E"), h("option", { value: "returned" }, "\u0412\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u043E \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443"));
  const qIn = h("input", { type: "search", placeholder: "\u0418\u043D\u0432. \u043D\u043E\u043C\u0435\u0440, \u0441\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 \u0438\u043B\u0438 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", value: itemCode || "" });
  const out = h("div", {}), tiles = h("div", { class: "tiles" });
  let timer;
  async function draw() {
    const q = new URLSearchParams({ condition: cond.value }); if (wh.value) q.set("warehouse_id", wh.value); if (qIn.value.trim()) q.set("q", qIn.value.trim());
    const rows = await get("/api/wh/v1/units?" + q);
    const all = cond.value === "active" ? rows : await get("/api/wh/v1/units?condition=active" + (wh.value ? "&warehouse_id=" + wh.value : "") + (qIn.value.trim() ? "&q=" + encodeURIComponent(qIn.value.trim()) : ""));
    const cnt = (c) => all.filter((u) => u.condition === c).length;
    tiles.replaceChildren(tile("\u0412\u0441\u0435\u0433\u043E \u0432 \u0440\u0430\u0431\u043E\u0442\u0435", all.length), tile("\u041C\u043E\u0436\u043D\u043E \u0432\u044B\u0434\u0430\u0442\u044C", all.filter((u) => ["new", "used"].includes(u.condition) && !u.holder).length, { tone: "ok" }), tile("\u0412\u044B\u0434\u0430\u043D\u043E", all.filter((u) => u.holder).length, { href: "#issues" }), tile("\u0422\u0440\u0435\u0431\u0443\u0435\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0430", cnt("needs_repair"), { tone: cnt("needs_repair") ? "warn" : "" }),
      tile("\u0412 \u0440\u0435\u043C\u043E\u043D\u0442\u0435", cnt("in_repair"), { tone: cnt("in_repair") ? "warn" : "" }), tile("\u041D\u0435\u0440\u0430\u0431\u043E\u0447\u0435\u0435", cnt("broken"), { tone: cnt("broken") ? "bad" : "" }));
    out.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u041D\u043E\u043C\u0435\u0440"), h("th", {}, "\u0427\u0442\u043E"), h("th", {}, "\u0413\u0434\u0435"), h("th", {}, "\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C") : null),
      rows.map((u) => h("tr", { class: "click", onclick: () => go("#unit/" + encodeURIComponent(u.inv_no)) }, h("td", {}, h("b", {}, u.inv_no), u.serial_no ? h("div", { class: "muted small" }, "s/n " + u.serial_no) : null),
        h("td", {}, u.name, h("div", { class: "muted small" }, u.code)), h("td", {}, u.in_transit ? h("span", { class: "tag warn" }, "\u0432 \u043F\u0443\u0442\u0438") : (u.warehouse || "\u2014"), u.holder ? h("div", { class: "small" }, "\u0443: " + u.holder) : null), h("td", {}, ctag(u.condition)),
        ME.can_see_cost ? h("td", { class: "n" }, u.cost != null ? money(u.cost) : "") : null))))
      : h("div", { class: "empty" }, "\u0415\u0434\u0438\u043D\u0438\u0446 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E. \u041E\u043D\u0438 \u043F\u043E\u044F\u0432\u043B\u044F\u044E\u0442\u0441\u044F \u043F\u0440\u0438 \u043F\u0440\u0438\u0451\u043C\u043A\u0435 \u0442\u043E\u0432\u0430\u0440\u0430 \u0441 \u0443\u0447\u0451\u0442\u043E\u043C \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C."));
  }
  [wh, cond].forEach((x) => x.addEventListener("change", () => guard(null, draw)));
  qIn.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => guard(null, draw), 250); });
  await draw();
  return [ph("\u0422\u0435\u0445\u043D\u0438\u043A\u0430 \u0438 \u0438\u043D\u0441\u0442\u0440\u0443\u043C\u0435\u043D\u0442", can("storekeeper") ? h("button", { class: "b p", onclick: () => go("#newdoc/receipt") }, "\u041F\u0440\u0438\u0451\u043C\u043A\u0430") : null), tiles,
    h("div", { class: "card" }, h("div", { class: "row" }, field("\u041F\u043E\u0438\u0441\u043A", qIn), field("\u0421\u043A\u043B\u0430\u0434", wh), field("\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", cond))), h("div", { class: "card" }, out)];
}
const EV = { created: "\u041F\u043E\u0441\u0442\u0443\u043F\u0438\u043B\u0430", moved: "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0430", condition: "\u0421\u043C\u0435\u043D\u0430 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u044F", written_off: "\u0421\u043F\u0438\u0441\u0430\u043D\u0430", returned: "\u0412\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443", cancelled: "\u041E\u0442\u043C\u0435\u043D\u0430 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0430", edited: "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u044B \u0434\u0430\u043D\u043D\u044B\u0435",
  repair: "\u0420\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E", meter: "\u0421\u0447\u0451\u0442\u0447\u0438\u043A", issued: "\u0412\u044B\u0434\u0430\u043D\u0430", back: "\u0412\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434", lost: "\u0423\u0442\u0435\u0440\u044F\u043D\u0430" };
async function unitView(ref) {
  const u = await get("/api/wh/v1/units/" + encodeURIComponent(ref));
  const active = ACTIVE_COND.includes(u.condition);
  const photo = h("div", { class: "photo" }, u.photo ? h("img", { src: u.photo, alt: u.inv_no }) : initials(u.name));
  const left = h("div", {}, photo,
    can("storekeeper") ? h("div", { class: "actions" }, h("input", { type: "file", accept: "image/*", hidden: true, id: "uph", onchange: (e) => guard(null, async () => {
      const f = e.target.files[0]; if (!f) return; await api("PATCH", "/api/wh/v1/units/" + u.id, { photo: await resizeImage(f) }); toast("\u0424\u043E\u0442\u043E \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E"); route(); }) }),
      h("button", { class: "b s", onclick: () => $("#uph").click() }, u.photo ? "\u0417\u0430\u043C\u0435\u043D\u0438\u0442\u044C \u0444\u043E\u0442\u043E" : "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0444\u043E\u0442\u043E")) : null,
    h("div", { class: "card", style: "margin-top:12px" }, h("table", {}, [["\u0418\u043D\u0432. \u043D\u043E\u043C\u0435\u0440", u.inv_no], ["\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440", u.serial_no || "\u2014"], ["\u0422\u043E\u0432\u0430\u0440", h("a", { href: "#item/" + u.item_id }, u.name)],
      ["\u0413\u0434\u0435", u.in_transit ? "\u0432 \u043F\u0443\u0442\u0438" : (u.warehouse || "\u2014")], ["\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", ctag(u.condition)], u.cost != null && ["\u0421\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C", money(u.cost)],
      ["\u0413\u0430\u0440\u0430\u043D\u0442\u0438\u044F \u0434\u043E", u.warranty_until ? h("span", { class: u.warranty_until < today() ? "tag bad" : "" }, date(u.warranty_until)) : "\u2014"],
      ...Object.entries(u.attrs || {}).map(([k, v]) => [k, String(v)]), u.note && ["\u0417\u0430\u043C\u0435\u0442\u043A\u0430", u.note]].filter(Boolean).map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v))))));
  const blocks = [];
  if (u.open_repair) blocks.push(h("div", { class: "msg warn" }, "\u041E\u0442\u043A\u0440\u044B\u0442\u0430 \u0437\u0430\u044F\u0432\u043A\u0430 ", h("a", { href: "#repair/" + u.open_repair.id }, "\u2116" + u.open_repair.number)));
  if (u.holder) blocks.push(h("div", { class: "msg " + (u.holder.overdue ? "bad" : "ok") }, "\u0412\u044B\u0434\u0430\u043D\u0430: ", [u.holder.user, u.holder.site && "\u043E\u0431\u044A\u0435\u043A\u0442 " + u.holder.site].filter(Boolean).join(", "),
    " \xB7 \u0441 " + date(u.holder.issued_at), u.holder.due_back ? " \xB7 \u0432\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E " + date(u.holder.due_back) : "", u.holder.ack_at ? " \xB7 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u043E" : "", " \xB7 ",
    h("a", { href: "#issue/" + u.holder.issue_id }, "\u0432\u044B\u0434\u0430\u0447\u0430 \u2116" + u.holder.number)));
  else if (["new", "used"].includes(u.condition) && !u.open_repair && !u.in_transit && can("storekeeper"))
    blocks.push(h("div", { class: "actions" }, h("button", { class: "b p", onclick: () => go("#newissue/" + encodeURIComponent(u.inv_no)) }, "\u0412\u044B\u0434\u0430\u0442\u044C \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0443 \u0438\u043B\u0438 \u043D\u0430 \u043E\u0431\u044A\u0435\u043A\u0442")));
  if (active && can("storekeeper")) {
    blocks.push(h("div", { class: "card" }, h("div", { class: "row", style: "align-items:center" }, h("b", {}, "\u0420\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E"), h("span", { style: "flex:1" }),
      u.open_repair ? null : h("button", { class: "b p", onclick: () => go("#newrepair/" + encodeURIComponent(u.inv_no)) }, "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442")),
      meterForm(u), await unitRepairs(u)));
    const to = h("select", {}, ACTIVE_COND.filter((c) => c !== u.condition).map((c) => h("option", { value: c }, COND[c][0])));
    const reason = h("input", { placeholder: "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u043D\u0435 \u0432\u0441\u0430\u0441\u044B\u0432\u0430\u0435\u0442, \u0441\u043B\u043E\u043C\u0430\u043D\u043E \u043A\u043E\u043B\u0435\u0441\u043E" });
    const ph_ = h("input", { type: "file", accept: "image/*" });
    blocks.push(h("div", { class: "card" }, h("b", {}, "\u0421\u043C\u0435\u043D\u0438\u0442\u044C \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435"), h("form", { onsubmit: (e) => { e.preventDefault(); guard(e.target.querySelector("button"), async () => {
      if (!reason.value.trim()) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043F\u0440\u0438\u0447\u0438\u043D\u0443");
      const b = { condition: to.value, reason: reason.value.trim() }; if (ph_.files[0]) b.photo = await resizeImage(ph_.files[0], 800);
      await post("/api/wh/v1/units/" + u.id + "/condition", b); toast("\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u043E"); route(); }); } },
      h("div", { class: "row" }, field("\u041D\u043E\u0432\u043E\u0435 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", to), field("\u041F\u0440\u0438\u0447\u0438\u043D\u0430", reason), field("\u0424\u043E\u0442\u043E (\u043D\u0435\u043E\u0431\u044F\u0437\u0430\u0442\u0435\u043B\u044C\u043D\u043E)", ph_)), h("div", { class: "actions" }, h("button", { class: "b p", type: "submit" }, "\u0421\u043C\u0435\u043D\u0438\u0442\u044C")))));
    const serial = h("input", { value: u.serial_no || "" }), warr = h("input", { type: "date", value: u.warranty_until || "" }), note = h("input", { value: u.note || "" });
    const attrs = h("textarea", { rows: 3, placeholder: "\u041C\u043E\u0434\u0435\u043B\u044C: Karcher NT 30/1\\n\u041C\u043E\u0449\u043D\u043E\u0441\u0442\u044C, \u0412\u0442: 1380" }); attrs.value = Object.entries(u.attrs || {}).map(([k, v]) => k + ": " + v).join("\\n");
    blocks.push(h("div", { class: "card" }, h("b", {}, "\u0414\u0430\u043D\u043D\u044B\u0435 \u0435\u0434\u0438\u043D\u0438\u0446\u044B"), h("form", { onsubmit: (e) => { e.preventDefault(); guard(e.target.querySelector("button"), async () => {
      const a = {}; for (const line of attrs.value.split(/\\r?\\n/)) { const i = line.indexOf(":"); if (i > 0) a[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
      await api("PATCH", "/api/wh/v1/units/" + u.id, { serial_no: serial.value.trim() || null, warranty_until: warr.value || null, note: note.value.trim() || null, attrs: a }); toast("\u0421\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E"); route(); }); } },
      h("div", { class: "row" }, field("\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440", serial), field("\u0413\u0430\u0440\u0430\u043D\u0442\u0438\u044F \u0434\u043E", warr), field("\u0417\u0430\u043C\u0435\u0442\u043A\u0430", note)), field("\u0425\u0430\u0440\u0430\u043A\u0442\u0435\u0440\u0438\u0441\u0442\u0438\u043A\u0438, \u043F\u043E \u043E\u0434\u043D\u043E\u0439 \u0432 \u0441\u0442\u0440\u043E\u043A\u0435 \xAB\u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435: \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435\xBB", attrs),
      h("div", { class: "actions" }, h("button", { class: "b", type: "submit" }, "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C")))));
  }
  if (active && can("manager") && !u.in_transit) {
    const reasons = await load("reasons", "/api/wh/v1/reasons");
    const r = h("select", {}, h("option", { value: "" }, "\u041F\u0440\u0438\u0447\u0438\u043D\u0430 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F"), reasons.map((x) => h("option", { value: x.code }, x.name)));
    const note = h("input", { placeholder: "\u041F\u043E\u0434\u0440\u043E\u0431\u043D\u043E\u0441\u0442\u0438" });
    blocks.push(h("div", { class: "card" }, h("b", {}, "\u0421\u043F\u0438\u0441\u0430\u0442\u044C"), h("div", { class: "row" }, field("\u041F\u0440\u0438\u0447\u0438\u043D\u0430 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F", r), field("\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", note)),
      h("div", { class: "actions" }, h("button", { class: "b d", onclick: (e) => { if (!r.value) return toast("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u0440\u0438\u0447\u0438\u043D\u0443");
        if (confirm("\u0421\u043F\u0438\u0441\u0430\u0442\u044C " + u.inv_no + "? \u041E\u0441\u0442\u0430\u0442\u043E\u043A \u0443\u043C\u0435\u043D\u044C\u0448\u0438\u0442\u0441\u044F \u043D\u0430 1 \u0448\u0442.")) guard(e.target, async () => { const x = await post("/api/wh/v1/units/" + u.id + "/write-off", { reason: r.value, note: note.value.trim() || undefined }); toast("\u0421\u043F\u0438\u0441\u0430\u043D\u043E, \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u2116" + x.doc_number); route(); }); } }, "\u0421\u043F\u0438\u0441\u0430\u0442\u044C \u0435\u0434\u0438\u043D\u0438\u0446\u0443"))));
  }
  const hist = h("div", { class: "card" }, h("b", {}, "\u0418\u0441\u0442\u043E\u0440\u0438\u044F"), h("div", { class: "tw" }, h("table", { style: "margin-top:6px" }, u.events.map((e) => h("tr", {},
    h("td", { class: "small", style: "white-space:nowrap" }, dt(e.at)),
    h("td", {}, h("b", {}, EV[e.kind] || e.kind), e.doc_id ? [" \xB7 ", h("a", { href: "#doc/" + e.doc_id }, (DOC[e.doc_type] || "\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442") + " \u2116" + e.doc_number)] : null,
      h("div", { class: "small" }, [e.from_condition || e.to_condition ? (e.from_condition ? (COND[e.from_condition] || [e.from_condition])[0] + " \u2192 " : "") + (e.to_condition ? (COND[e.to_condition] || [e.to_condition])[0] : "") : null,
        e.from_warehouse || e.to_warehouse ? (e.from_warehouse || "\u2014") + " \u2192 " + (e.to_warehouse || "\u2014") : null, e.reason].filter(Boolean).join(" \xB7 ")),
      e.has_photo ? h("button", { class: "b s", onclick: (ev) => guard(ev.target, async () => { const r = await get("/api/wh/v1/units/" + u.id + "/events/" + e.id + "/photo"); ev.target.replaceWith(h("img", { src: r.photo, style: "max-width:240px;border-radius:8px;margin-top:6px" })); }) }, "\u0424\u043E\u0442\u043E") : null),
    h("td", { class: "small muted" }, e.user || ""))))));
  return [ph(u.inv_no + " \xB7 " + u.name, h("button", { class: "b", onclick: () => go("#units") }, "\u0412\u0441\u044F \u0442\u0435\u0445\u043D\u0438\u043A\u0430")), h("div", { class: "split" }, left, h("div", {}, blocks, hist))];
}

// ---------- \u0440\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E ----------
const RSTATUS = { open: ["\u041D\u043E\u0432\u0430\u044F", "warn"], in_work: ["\u0412 \u0440\u0430\u0431\u043E\u0442\u0435", "warn"], done: ["\u0412\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u0430", "ok"], cancelled: ["\u041E\u0442\u043C\u0435\u043D\u0435\u043D\u0430", ""] };
const rtag = (s) => { const [t, c] = RSTATUS[s] || [s, ""]; return h("span", { class: "tag " + c }, t); };
const METER_U = { h: "\u043C\u043E\u0442\u043E\u0447\u0430\u0441\u043E\u0432", km: "\u043A\u043C", cycles: "\u0446\u0438\u043A\u043B\u043E\u0432" };
const DUE = { overdue: ["\u0421\u0440\u043E\u043A \u043F\u0440\u043E\u0448\u0451\u043B", "bad"], soon: ["\u0421\u043A\u043E\u0440\u043E", "warn"], in_work: ["\u0417\u0430\u044F\u0432\u043A\u0430 \u043E\u0442\u043A\u0440\u044B\u0442\u0430", ""], ok: ["\u0412 \u043F\u043E\u0440\u044F\u0434\u043A\u0435", "ok"] };
const rkind = (r) => (r.kind === "maintenance" ? "\u0422\u041E" : "\u0420\u0435\u043C\u043E\u043D\u0442");
function meterForm(u) {
  const v = h("input", { inputmode: "decimal", placeholder: u.meter != null ? String(u.meter) : "\u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 1250" });
  return h("form", { class: "row", style: "align-items:flex-end;margin-top:8px", onsubmit: (e) => { e.preventDefault(); guard(e.target.querySelector("button"), async () => {
    await post("/api/wh/v1/units/" + u.id + "/meter", { value: normQty(v.value) }); toast("\u041F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435 \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u043E"); route(); }); } },
    h("div", { class: "small" }, "\u0421\u0447\u0451\u0442\u0447\u0438\u043A: ", h("b", {}, u.meter != null ? qty(u.meter) + " " + (METER_U[u.meter_unit] || "") : "\u043D\u0435\u0442 \u0434\u0430\u043D\u043D\u044B\u0445")),
    field("\u041D\u043E\u0432\u043E\u0435 \u043F\u043E\u043A\u0430\u0437\u0430\u043D\u0438\u0435", v), h("button", { class: "b s", type: "submit" }, "\u0417\u0430\u043F\u0438\u0441\u0430\u0442\u044C"));
}
async function unitRepairs(u) {
  const rows = await get("/api/wh/v1/repairs?unit=" + encodeURIComponent(u.id));
  if (!rows.length) return h("div", { class: "muted small", style: "margin-top:8px" }, "\u0420\u0435\u043C\u043E\u043D\u0442\u043E\u0432 \u0438 \u0422\u041E \u0435\u0449\u0451 \u043D\u0435 \u0431\u044B\u043B\u043E");
  return h("table", { style: "margin-top:8px" }, rows.map((r) => h("tr", { class: "click", onclick: () => go("#repair/" + r.id) },
    h("td", { class: "small" }, date(r.created_at)), h("td", {}, h("b", {}, rkind(r) + " \u2116" + r.number), h("div", { class: "small" }, r.problem)), h("td", {}, rtag(r.status)),
    r.total_cost != null ? h("td", { class: "n" }, money(r.total_cost)) : null)));
}
function performerFields(staff, partners, cur = {}) {
  const who = h("select", {}, h("option", { value: "" }, "\u041F\u043E\u043A\u0430 \u043D\u0435 \u043D\u0430\u0437\u043D\u0430\u0447\u0435\u043D"), h("option", { value: "own" }, "\u0421\u0432\u043E\u0439 \u043C\u0430\u0441\u0442\u0435\u0440"), h("option", { value: "contractor" }, "\u041F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A (\u0441\u0435\u0440\u0432\u0438\u0441)"));
  const master = h("select", {}, h("option", { value: "" }, "\u041C\u0430\u0441\u0442\u0435\u0440 \u043D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D"), staff.map((x) => h("option", { value: x.id }, x.name)));
  const partner = h("select", {}, h("option", { value: "" }, "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A\u0430"), partners.map((x) => h("option", { value: x.id }, x.name)));
  who.value = cur.performer || ""; master.value = cur.master_id || ""; partner.value = cur.partner_id || "";
  const fm = field("\u041C\u0430\u0441\u0442\u0435\u0440", master), fp = field("\u041F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A", partner);
  const sync = () => { fm.hidden = who.value !== "own"; fp.hidden = who.value !== "contractor"; };
  who.addEventListener("change", sync); sync();
  return { els: [field("\u041A\u0442\u043E \u0447\u0438\u043D\u0438\u0442", who), fm, fp], value: () => who.value === "own" ? { performer: "own", master_id: master.value || null }
    : who.value === "contractor" ? { performer: "contractor", partner_id: partner.value || undefined } : { performer: null } };
}
async function repairsView(tab) {
  tab = ["due", "plans", "stats"].includes(tab) ? tab : "list";
  if (tab === "stats" && !can("storekeeper")) tab = "list";
  const bar = h("div", { class: "seg", style: "margin-bottom:12px" }, [["list", "\u0417\u0430\u044F\u0432\u043A\u0438", "#repairs"], ["due", "\u041F\u043E\u0440\u0430 \u043D\u0430 \u0422\u041E", "#repairs/due"], ["plans", "\u0413\u0440\u0430\u0444\u0438\u043A\u0438 \u0422\u041E", "#repairs/plans"],
    can("storekeeper") && ["stats", "\u0421\u0442\u0430\u0442\u0438\u0441\u0442\u0438\u043A\u0430", "#repairs/stats"]].filter(Boolean).map(([k, t, href]) => h("button", { class: tab === k ? "on" : "", onclick: () => go(href) }, t)));
  const head = ph("\u0420\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E", can("storekeeper") ? h("button", { class: "b p", onclick: () => go("#newrepair") }, "\u041D\u043E\u0432\u0430\u044F \u0437\u0430\u044F\u0432\u043A\u0430") : null);
  if (tab === "due") {
    const rows = await get("/api/wh/v1/maintenance/due");
    return [head, bar, h("div", { class: "card" }, rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430"), h("th", {}, "\u0412\u0438\u0434 \u0422\u041E"), h("th", {}, "\u041A\u043E\u0433\u0434\u0430"), h("th", {}, ""), h("th", {}, "")),
      rows.map((r) => h("tr", {}, h("td", {}, h("a", { href: "#unit/" + encodeURIComponent(r.inv_no) }, r.inv_no), " ", r.name, h("div", { class: "muted small" }, r.warehouse || "")),
        h("td", {}, r.plan), h("td", { class: "small" }, [r.due_date && "\u0434\u043E " + date(r.due_date), r.due_meter != null && "\u043D\u0430 " + qty(r.due_meter) + " " + (METER_U[r.meter_unit] || "") + (r.meter != null ? " (\u0441\u0435\u0439\u0447\u0430\u0441 " + qty(r.meter) + ")" : "")].filter(Boolean).join(" \xB7 ")),
        h("td", {}, h("span", { class: "tag " + DUE[r.state][1] }, DUE[r.state][0])),
        h("td", {}, r.open_repair_id ? h("a", { href: "#repair/" + r.open_repair_id }, "\u0417\u0430\u044F\u0432\u043A\u0430 \u2116" + r.open_repair_number)
          : can("storekeeper") ? h("button", { class: "b s", onclick: (e) => guard(e.target, async () => { const x = await post("/api/wh/v1/repairs", { unit: r.unit_id, kind: "maintenance", plan_id: r.plan_id }); go("#repair/" + x.id); }) }, "\u0417\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0422\u041E") : null)))))
      : h("div", { class: "empty" }, "\u0421\u0435\u0439\u0447\u0430\u0441 \u043D\u0438\u043A\u043E\u043C\u0443 \u043D\u0435 \u043F\u043E\u0440\u0430 \u043D\u0430 \u0422\u041E. \u0413\u0440\u0430\u0444\u0438\u043A\u0438 \u043D\u0430\u0441\u0442\u0440\u0430\u0438\u0432\u0430\u044E\u0442\u0441\u044F \u0432\u043E \u0432\u043A\u043B\u0430\u0434\u043A\u0435 \xAB\u0413\u0440\u0430\u0444\u0438\u043A\u0438 \u0422\u041E\xBB."))];
  }
  if (tab === "plans") {
    const plans = await get("/api/wh/v1/maintenance/plans");
    const list = h("div", { class: "card" }, plans.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430"), h("th", {}, "\u0412\u0438\u0434 \u0422\u041E"), h("th", {}, "\u041A\u0430\u043A \u0447\u0430\u0441\u0442\u043E"), h("th", { class: "n" }, "\u0415\u0434\u0438\u043D\u0438\u0446"), h("th", {}, "")),
      plans.map((p) => h("tr", {}, h("td", {}, p.item_name), h("td", {}, p.name, p.active ? null : h("span", { class: "tag" }, " \u0432\u044B\u043A\u043B\u044E\u0447\u0435\u043D")),
        h("td", { class: "small" }, [p.every_days && "\u043A\u0430\u0436\u0434\u044B\u0435 " + p.every_days + " \u0434\u043D.", p.every_meter && "\u043A\u0430\u0436\u0434\u044B\u0435 " + qty(p.every_meter) + " " + (METER_U[p.meter_unit] || "\u043F\u043E \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0443")].filter(Boolean).join(" \u0438\u043B\u0438 ")),
        h("td", { class: "n" }, p.units),
        h("td", {}, can("manager") ? h("button", { class: "b s", onclick: (e) => guard(e.target, async () => { await api("PATCH", "/api/wh/v1/maintenance/plans/" + p.id, { active: !p.active }); route(); }) }, p.active ? "\u0412\u044B\u043A\u043B\u044E\u0447\u0438\u0442\u044C" : "\u0412\u043A\u043B\u044E\u0447\u0438\u0442\u044C") : null)))))
      : h("div", { class: "empty" }, "\u0413\u0440\u0430\u0444\u0438\u043A\u043E\u0432 \u0422\u041E \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"));
    if (!can("manager")) return [head, bar, list];
    let item = null; const itemLbl = h("span", { class: "muted small" }, "\u0442\u0435\u0445\u043D\u0438\u043A\u0430 \u043D\u0435 \u0432\u044B\u0431\u0440\u0430\u043D\u0430");
    const name = h("input", { placeholder: "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0437\u0430\u043C\u0435\u043D\u0430 \u043C\u0430\u0441\u043B\u0430, \u0447\u0438\u0441\u0442\u043A\u0430 \u0444\u0438\u043B\u044C\u0442\u0440\u0430" }), days = h("input", { inputmode: "numeric", placeholder: "\u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 90" }),
      meter = h("input", { inputmode: "decimal", placeholder: "\u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 250" }), warn = h("input", { inputmode: "numeric", value: "7" });
    const mu = h("select", {}, h("option", { value: "h" }, "\u043C\u043E\u0442\u043E\u0447\u0430\u0441\u044B"), h("option", { value: "km" }, "\u043A\u043C"), h("option", { value: "cycles" }, "\u0446\u0438\u043A\u043B\u044B"));
    const form = h("div", { class: "card" }, h("b", {}, "\u041D\u043E\u0432\u044B\u0439 \u0433\u0440\u0430\u0444\u0438\u043A \u0422\u041E"),
      itemPicker((it) => { if (!it.track_units) return toast("\u0413\u0440\u0430\u0444\u0438\u043A \u0422\u041E \u0441\u0442\u0430\u0432\u0438\u0442\u0441\u044F \u043D\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0443 \u0441 \u0443\u0447\u0451\u0442\u043E\u043C \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C"); item = it; itemLbl.textContent = it.name; }, "\u041A\u0430\u043A\u0430\u044F \u0442\u0435\u0445\u043D\u0438\u043A\u0430"), itemLbl,
      h("div", { class: "row" }, field("\u0412\u0438\u0434 \u0440\u0430\u0431\u043E\u0442", name), field("\u041A\u0430\u0436\u0434\u044B\u0435, \u0434\u043D\u0435\u0439", days), field("\u0418\u043B\u0438 \u043F\u043E \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0443", meter), field("\u0421\u0447\u0451\u0442\u0447\u0438\u043A", mu), field("\u041F\u0440\u0435\u0434\u0443\u043F\u0440\u0435\u0434\u0438\u0442\u044C \u0437\u0430, \u0434\u043D\u0435\u0439", warn)),
      h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
        if (!item) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0443");
        const b = { item: item.id, name: name.value.trim(), warn_days: Number(warn.value || 7) };
        if (days.value.trim()) b.every_days = Number(days.value); if (meter.value.trim()) { b.every_meter = normQty(meter.value); b.meter_unit = mu.value; }
        await post("/api/wh/v1/maintenance/plans", b); toast("\u0413\u0440\u0430\u0444\u0438\u043A \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D"); route(); }) }, "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0433\u0440\u0430\u0444\u0438\u043A")));
    return [head, bar, form, list];
  }
  if (tab === "stats") {
    const y = new Date().getFullYear();
    const from = h("input", { type: "date", value: y + "-01-01" }), to = h("input", { type: "date", value: today() }), out = h("div", {});
    async function draw() {
      const rows = await get("/api/wh/v1/repairs/stats?from=" + encodeURIComponent(dayStart(from.value)) + "&to=" + encodeURIComponent(dayEnd(to.value)));
      out.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u041C\u043E\u0434\u0435\u043B\u044C"), h("th", { class: "n" }, "\u0415\u0434\u0438\u043D\u0438\u0446"), h("th", { class: "n" }, "\u0420\u0435\u043C\u043E\u043D\u0442\u043E\u0432"),
        h("th", { class: "n" }, "\u0422\u041E"), h("th", { class: "n" }, "\u0414\u043D\u0435\u0439 \u0432 \u0440\u0435\u043C\u043E\u043D\u0442\u0435"), h("th", { class: "n" }, "\u041D\u0435 \u043F\u043E\u0434\u043B\u0435\u0436\u0438\u0442"), h("th", { class: "n" }, "\u0417\u0430\u043F\u0447\u0430\u0441\u0442\u0438"), h("th", { class: "n" }, "\u0420\u0430\u0431\u043E\u0442\u0430"), h("th", { class: "n" }, "\u0418\u0442\u043E\u0433\u043E")),
        rows.map((r) => h("tr", {}, h("td", {}, r.name), h("td", { class: "n" }, r.units), h("td", { class: "n" }, r.repairs), h("td", { class: "n" }, r.maintenance),
          h("td", { class: "n" }, r.avg_days ?? "\u2014"), h("td", { class: "n" }, r.unrepairable), h("td", { class: "n" }, money(r.parts_cost)), h("td", { class: "n" }, money(r.labor_cost)), h("td", { class: "n" }, h("b", {}, money(r.total_cost)))))))
        : h("div", { class: "empty" }, "\u0417\u0430 \u044D\u0442\u043E\u0442 \u043F\u0435\u0440\u0438\u043E\u0434 \u0437\u0430\u043A\u0440\u044B\u0442\u044B\u0445 \u0437\u0430\u044F\u0432\u043E\u043A \u043D\u0435\u0442"));
    }
    [from, to].forEach((x) => x.addEventListener("change", () => guard(null, draw)));
    await draw();
    return [head, bar, h("div", { class: "card" }, h("div", { class: "row" }, field("\u0421", from), field("\u041F\u043E", to)), out)];
  }
  const status = h("select", {}, [["active", "\u041E\u0442\u043A\u0440\u044B\u0442\u044B\u0435"], ["open", "\u041D\u043E\u0432\u044B\u0435"], ["in_work", "\u0412 \u0440\u0430\u0431\u043E\u0442\u0435"], ["done", "\u0412\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u043D\u044B\u0435"], ["cancelled", "\u041E\u0442\u043C\u0435\u043D\u0451\u043D\u043D\u044B\u0435"]].map(([v, t]) => h("option", { value: v }, t)));
  const kind = h("select", {}, h("option", { value: "" }, "\u0420\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E"), h("option", { value: "repair" }, "\u0422\u043E\u043B\u044C\u043A\u043E \u0440\u0435\u043C\u043E\u043D\u0442"), h("option", { value: "maintenance" }, "\u0422\u043E\u043B\u044C\u043A\u043E \u0422\u041E"));
  const out = h("div", {});
  async function draw() {
    const q = new URLSearchParams({ status: status.value }); if (kind.value) q.set("kind", kind.value);
    const rows = await get("/api/wh/v1/repairs?" + q);
    out.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u2116"), h("th", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430"), h("th", {}, "\u0427\u0442\u043E \u0441\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C"), h("th", {}, "\u041A\u0442\u043E \u0447\u0438\u043D\u0438\u0442"), h("th", {}, "\u0421\u0440\u043E\u043A"), h("th", {}, "\u0421\u0442\u0430\u0442\u0443\u0441"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0443\u043C\u043C\u0430") : null),
      rows.map((r) => h("tr", { class: "click", onclick: () => go("#repair/" + r.id) }, h("td", {}, h("b", {}, rkind(r) + " \u2116" + r.number)), h("td", {}, r.inv_no, " ", h("span", { class: "muted small" }, r.name)),
        h("td", {}, r.problem, r.under_warranty ? h("span", { class: "tag ok" }, " \u0433\u0430\u0440\u0430\u043D\u0442\u0438\u044F") : null), h("td", { class: "small" }, r.partner || r.master || (r.performer === "own" ? "\u0441\u0432\u043E\u0439 \u043C\u0430\u0441\u0442\u0435\u0440" : "\u2014")),
        h("td", {}, r.due_on ? h("span", { class: r.overdue ? "tag bad" : "" }, date(r.due_on)) : "\u2014"), h("td", {}, rtag(r.status)), ME.can_see_cost ? h("td", { class: "n" }, money(r.total_cost)) : null))))
      : h("div", { class: "empty" }, "\u0417\u0430\u044F\u0432\u043E\u043A \u043D\u0435\u0442. \u0417\u0430\u044F\u0432\u043A\u0430 \u0441\u043E\u0437\u0434\u0430\u0451\u0442\u0441\u044F \u0438\u0437 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0438 \u0435\u0434\u0438\u043D\u0438\u0446\u044B \u0442\u0435\u0445\u043D\u0438\u043A\u0438 \u0438\u043B\u0438 \u043A\u043D\u043E\u043F\u043A\u043E\u0439 \xAB\u041D\u043E\u0432\u0430\u044F \u0437\u0430\u044F\u0432\u043A\u0430\xBB."));
  }
  [status, kind].forEach((x) => x.addEventListener("change", () => guard(null, draw)));
  await draw();
  return [head, bar, h("div", { class: "card" }, h("div", { class: "row" }, field("\u0421\u0442\u0430\u0442\u0443\u0441", status), field("\u0412\u0438\u0434", kind)), out)];
}
async function newRepairView(ref) {
  const [staff, partners] = await Promise.all([load("staff", "/api/core/v1/staff"), load("partners", "/api/core/v1/partners", true)]);
  let u = ref ? await get("/api/wh/v1/units/" + encodeURIComponent(ref)) : null;
  const unitIn = h("input", { type: "search", placeholder: "\u0418\u043D\u0432. \u0438\u043B\u0438 \u0441\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440", value: u ? u.inv_no : "" });
  const unitInfo = h("div", { class: "small" }, u ? [u.name, " \xB7 ", ctag(u.condition)] : "");
  const kind = h("select", {}, h("option", { value: "repair" }, "\u0420\u0435\u043C\u043E\u043D\u0442"), h("option", { value: "maintenance" }, "\u041F\u043B\u0430\u043D\u043E\u0432\u043E\u0435 \u0422\u041E"));
  const plan = h("select", {}); const fPlan = field("\u0412\u0438\u0434 \u0422\u041E", plan); fPlan.hidden = true;
  const problem = h("textarea", { rows: 3, placeholder: "\u0427\u0442\u043E \u0441\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C: \u043D\u0435 \u0432\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F, \u0442\u0435\u0447\u0451\u0442, \u0441\u043B\u043E\u043C\u0430\u043D\u043E \u043A\u043E\u043B\u0435\u0441\u043E" });
  const photo = h("input", { type: "file", accept: "image/*" }), due = h("input", { type: "date" });
  const who = performerFields(staff, partners);
  async function plans() {
    if (!u) return plan.replaceChildren();
    const ps = (await get("/api/wh/v1/maintenance/plans?item=" + encodeURIComponent(u.item_id))).filter((p) => p.active);
    plan.replaceChildren(...ps.map((p) => h("option", { value: p.id }, p.name)));
    if (kind.value === "maintenance" && !ps.length) toast("\u0414\u043B\u044F \u044D\u0442\u043E\u0439 \u0442\u0435\u0445\u043D\u0438\u043A\u0438 \u043D\u0435\u0442 \u0433\u0440\u0430\u0444\u0438\u043A\u043E\u0432 \u0422\u041E");
  }
  kind.addEventListener("change", () => guard(null, async () => { fPlan.hidden = kind.value !== "maintenance"; await plans(); }));
  unitIn.addEventListener("change", () => guard(null, async () => {
    const q = unitIn.value.trim(); if (!q) return;
    const found = await get("/api/wh/v1/units?q=" + encodeURIComponent(q));
    u = found.find((x) => x.inv_no === q || x.serial_no === q) || (found.length === 1 ? found[0] : null);
    if (u) u = await get("/api/wh/v1/units/" + u.id);
    unitInfo.replaceChildren(...(u ? [u.name, " \xB7 ", ctag(u.condition)] : [found.length ? "\u041D\u0430\u0439\u0434\u0435\u043D\u043E \u043D\u0435\u0441\u043A\u043E\u043B\u044C\u043A\u043E, \u0443\u0442\u043E\u0447\u043D\u0438\u0442\u0435 \u043D\u043E\u043C\u0435\u0440" : "\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E"]));
    await plans();
  }));
  const card = h("div", { class: "card" },
    h("div", { class: "row" }, field("\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0438", unitIn), field("\u0412\u0438\u0434 \u0437\u0430\u044F\u0432\u043A\u0438", kind), fPlan), unitInfo,
    field("\u041E\u043F\u0438\u0441\u0430\u043D\u0438\u0435", problem), h("div", { class: "row" }, field("\u0424\u043E\u0442\u043E (\u043D\u0435\u043E\u0431\u044F\u0437\u0430\u0442\u0435\u043B\u044C\u043D\u043E)", photo), field("\u0421\u0440\u043E\u043A \u0433\u043E\u0442\u043E\u0432\u043D\u043E\u0441\u0442\u0438", due), who.els),
    h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
      if (!u) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0435\u0434\u0438\u043D\u0438\u0446\u0443 \u0442\u0435\u0445\u043D\u0438\u043A\u0438");
      const b = { unit: u.id, kind: kind.value, problem: problem.value.trim() || undefined, due_on: due.value || undefined, ...who.value() };
      if (b.performer === null) delete b.performer;
      if (kind.value === "maintenance") b.plan_id = plan.value || undefined;
      if (photo.files[0]) b.photo = await resizeImage(photo.files[0], 800);
      const x = await post("/api/wh/v1/repairs", b); toast("\u0417\u0430\u044F\u0432\u043A\u0430 \u2116" + x.number + " \u0441\u043E\u0437\u0434\u0430\u043D\u0430"); go("#repair/" + x.id); }) }, "\u0421\u043E\u0437\u0434\u0430\u0442\u044C \u0437\u0430\u044F\u0432\u043A\u0443")));
  return [ph("\u041D\u043E\u0432\u0430\u044F \u0437\u0430\u044F\u0432\u043A\u0430", h("button", { class: "b", onclick: () => go("#repairs") }, "\u0412\u0441\u0435 \u0437\u0430\u044F\u0432\u043A\u0438")), card];
}
async function repairView(id) {
  const r = await get("/api/wh/v1/repairs/" + encodeURIComponent(id));
  const open = ["open", "in_work"].includes(r.status) && can("storekeeper");
  const info = h("div", { class: "card" }, h("table", {}, [
    ["\u0422\u0435\u0445\u043D\u0438\u043A\u0430", [h("a", { href: "#unit/" + encodeURIComponent(r.unit.inv_no) }, r.unit.inv_no), " ", r.unit.name, " ", ctag(r.unit.condition)]],
    r.unit.serial_no && ["\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440", r.unit.serial_no], r.plan && ["\u0412\u0438\u0434 \u0422\u041E", r.plan], ["\u0427\u0442\u043E \u0441\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C", r.problem],
    ["\u041A\u0442\u043E \u0447\u0438\u043D\u0438\u0442", r.partner ? "\u041F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A: " + r.partner : r.master ? "\u041C\u0430\u0441\u0442\u0435\u0440: " + r.master : r.performer === "own" ? "\u0421\u0432\u043E\u0439 \u043C\u0430\u0441\u0442\u0435\u0440" : "\u041D\u0435 \u043D\u0430\u0437\u043D\u0430\u0447\u0435\u043D"],
    ["\u0421\u0440\u043E\u043A", r.due_on ? date(r.due_on) : "\u2014"], ["\u0413\u0430\u0440\u0430\u043D\u0442\u0438\u044F", r.under_warranty ? h("span", { class: "tag ok" }, "\u043D\u0430 \u0433\u0430\u0440\u0430\u043D\u0442\u0438\u0438 \u0434\u043E " + date(r.unit.warranty_until)) : "\u043D\u0435\u0442"],
    ["\u0421\u0442\u0430\u0442\u0443\u0441", rtag(r.status)], ["\u0421\u043E\u0437\u0434\u0430\u043D\u0430", dt(r.created_at) + (r.created_by ? " \xB7 " + r.created_by : "")], r.started_at && ["\u0412 \u0440\u0430\u0431\u043E\u0442\u0435 \u0441", dt(r.started_at)],
    r.finished_at && [r.status === "cancelled" ? "\u041E\u0442\u043C\u0435\u043D\u0435\u043D\u0430" : "\u0412\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u0430", dt(r.finished_at)], r.result && ["\u0427\u0442\u043E \u0441\u0434\u0435\u043B\u0430\u043D\u043E", r.result],
    r.result_condition && ["\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043F\u043E\u0441\u043B\u0435", ctag(r.result_condition)], r.meter != null && ["\u0421\u0447\u0451\u0442\u0447\u0438\u043A", qty(r.meter)], r.cancel_reason && ["\u041F\u0440\u0438\u0447\u0438\u043D\u0430 \u043E\u0442\u043C\u0435\u043D\u044B", r.cancel_reason],
    r.labor_cost != null && ["\u0420\u0430\u0431\u043E\u0442\u0430", money(r.labor_cost)], r.parts_cost != null && ["\u0417\u0430\u043F\u0447\u0430\u0441\u0442\u0438", money(r.parts_cost)], r.total_cost != null && ["\u0418\u0442\u043E\u0433\u043E", h("b", {}, money(r.total_cost))],
  ].filter(Boolean).map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v)))),
    r.photo ? h("img", { src: r.photo, alt: "\u0444\u043E\u0442\u043E", style: "max-width:320px;border-radius:8px;margin-top:8px" }) : null);
  const parts = h("div", { class: "card" }, h("b", {}, "\u0417\u0430\u043F\u0447\u0430\u0441\u0442\u0438 \u0441\u043E \u0441\u043A\u043B\u0430\u0434\u0430"), r.parts.length ? h("table", { style: "margin-top:6px" }, r.parts.map((p) => h("tr", {},
    h("td", {}, h("a", { href: "#doc/" + p.doc_id }, "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435 \u2116" + p.doc_number), p.status !== "posted" ? h("span", { class: "tag" }, " \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u043E") : null),
    h("td", {}, p.name), h("td", { class: "n" }, qty(p.qty) + " " + p.unit), p.cost != null ? h("td", { class: "n" }, money(p.cost)) : null))) : h("div", { class: "muted small" }, "\u0417\u0430\u043F\u0447\u0430\u0441\u0442\u0438 \u043D\u0435 \u0441\u043F\u0438\u0441\u044B\u0432\u0430\u043B\u0438\u0441\u044C"));
  const blocks = [];
  if (open) {
    const [staff, partners, whs] = await Promise.all([load("staff", "/api/core/v1/staff"), load("partners", "/api/core/v1/partners", true), warehouses()]);
    if (r.status === "open") {
      const who = performerFields(staff, partners, r), due = h("input", { type: "date", value: r.due_on || "" });
      blocks.push(h("div", { class: "card" }, h("b", {}, "\u041E\u0442\u0434\u0430\u0442\u044C \u0432 \u0440\u0430\u0431\u043E\u0442\u0443"), h("div", { class: "row" }, who.els, field("\u0421\u0440\u043E\u043A \u0433\u043E\u0442\u043E\u0432\u043D\u043E\u0441\u0442\u0438", due)),
        h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
          const b = { ...who.value(), due_on: due.value || null }; if (!b.performer) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435, \u043A\u0442\u043E \u0447\u0438\u043D\u0438\u0442");
          await post("/api/wh/v1/repairs/" + r.id + "/start", b); toast("\u0417\u0430\u044F\u0432\u043A\u0430 \u0432 \u0440\u0430\u0431\u043E\u0442\u0435"); route(); }) }, "\u041E\u0442\u0434\u0430\u0442\u044C \u0432 \u0440\u0430\u0431\u043E\u0442\u0443"))));
    }
    const wh = whSelect(whs.filter((w) => w.kind !== "transit"), "", { required: true });
    const lines = []; const tbl = h("table", {});
    const drawLines = () => tbl.replaceChildren(...lines.map((l, i) => h("tr", {}, h("td", {}, l.it.name), h("td", {}, l.q), h("td", {}, h("button", { class: "b s", onclick: () => { lines.splice(i, 1); drawLines(); } }, "\u0423\u0431\u0440\u0430\u0442\u044C")))));
    const pick = itemPicker((it) => { if (it.track_units) return toast("\u0422\u0435\u0445\u043D\u0438\u043A\u0443 \u0441 \u043D\u043E\u043C\u0435\u0440\u0430\u043C\u0438 \u043D\u0435\u043B\u044C\u0437\u044F \u0441\u043F\u0438\u0441\u0430\u0442\u044C \u043A\u0430\u043A \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u044C"); const q = h("input", { inputmode: "decimal", value: "1", style: "width:90px" }); lines.push({ it, q }); drawLines(); }, "\u0417\u0430\u043F\u0447\u0430\u0441\u0442\u044C: \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u0438\u043B\u0438 \u043A\u043E\u0434");
    parts.append(h("div", { style: "margin-top:10px" }, h("div", { class: "row" }, field("\u0421\u043E \u0441\u043A\u043B\u0430\u0434\u0430", wh)), pick, tbl,
      h("div", { class: "actions" }, h("button", { class: "b", onclick: (e) => guard(e.target, async () => {
        if (!wh.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434"); if (!lines.length) throw new Error("\u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u0438");
        const x = await post("/api/wh/v1/repairs/" + r.id + "/parts", { warehouse_id: wh.value, lines: lines.map((l) => ({ item: l.it.id, qty: normQty(l.q.value) })) });
        toast("\u0421\u043F\u0438\u0441\u0430\u043D\u043E, \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u2116" + x.doc_number); route(); }) }, "\u0421\u043F\u0438\u0441\u0430\u0442\u044C \u0437\u0430\u043F\u0447\u0430\u0441\u0442\u0438"))));
    const result = h("input", { placeholder: r.kind === "maintenance" ? "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0437\u0430\u043C\u0435\u043D\u0438\u043B\u0438 \u043C\u0430\u0441\u043B\u043E \u0438 \u0444\u0438\u043B\u044C\u0442\u0440" : "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0437\u0430\u043C\u0435\u043D\u0438\u043B\u0438 \u0440\u0435\u043C\u0435\u043D\u044C" });
    const cond = h("select", {}, h("option", { value: "used" }, "\u0411/\u0443, \u0440\u0430\u0431\u043E\u0442\u0430\u0435\u0442"), h("option", { value: "new" }, "\u041A\u0430\u043A \u043D\u043E\u0432\u043E\u0435"), h("option", { value: "broken" }, "\u041D\u0435 \u043F\u043E\u0434\u043B\u0435\u0436\u0438\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0443"));
    if (r.kind === "maintenance" && ["new", "used"].includes(r.unit.condition)) cond.value = r.unit.condition;
    const labor = h("input", { inputmode: "decimal", placeholder: "0.00" }), meter = h("input", { inputmode: "decimal", placeholder: r.unit.meter != null ? String(r.unit.meter) : "" });
    blocks.push(h("div", { class: "card" }, h("b", {}, "\u0417\u0430\u043A\u0440\u044B\u0442\u044C \u0437\u0430\u044F\u0432\u043A\u0443"), h("div", { class: "row" }, field("\u0427\u0442\u043E \u0441\u0434\u0435\u043B\u0430\u043D\u043E", result), field("\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043F\u043E\u0441\u043B\u0435", cond),
      field("\u0421\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C \u0440\u0430\u0431\u043E\u0442\u044B, \u20BC", labor), field("\u0421\u0447\u0451\u0442\u0447\u0438\u043A \u0441\u0435\u0439\u0447\u0430\u0441", meter)),
      r.partner ? h("div", { class: "muted small" }, "\u0421\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C \u0440\u0430\u0431\u043E\u0442\u044B \u043F\u043E\u0434\u0440\u044F\u0434\u0447\u0438\u043A\u0430 \u0434\u043E\u0431\u0430\u0432\u0438\u0442\u0441\u044F \u0432 \u0434\u043E\u043B\u0433 \u043F\u0435\u0440\u0435\u0434 \u043D\u0438\u043C \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0438 \u0438 \u0434\u043E\u043B\u0433\u0438\xBB.") : null,
      h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
        const b = { result: result.value.trim() || undefined, condition: cond.value, labor_cost: toQepik(labor.value) ?? 0 };
        if (meter.value.trim()) b.meter = normQty(meter.value);
        await post("/api/wh/v1/repairs/" + r.id + "/finish", b); toast("\u0417\u0430\u044F\u0432\u043A\u0430 \u0437\u0430\u043A\u0440\u044B\u0442\u0430"); route(); }) }, "\u0417\u0430\u043A\u0440\u044B\u0442\u044C \u0437\u0430\u044F\u0432\u043A\u0443"))));
    const why = h("input", { placeholder: "\u041F\u0440\u0438\u0447\u0438\u043D\u0430 \u043E\u0442\u043C\u0435\u043D\u044B" });
    blocks.push(h("div", { class: "card" }, h("div", { class: "row", style: "align-items:flex-end" }, field("\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u044F\u0432\u043A\u0443", why),
      h("button", { class: "b d", onclick: (e) => guard(e.target, async () => { if (!why.value.trim()) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043F\u0440\u0438\u0447\u0438\u043D\u0443 \u043E\u0442\u043C\u0435\u043D\u044B");
        await post("/api/wh/v1/repairs/" + r.id + "/cancel", { reason: why.value.trim() }); toast("\u0417\u0430\u044F\u0432\u043A\u0430 \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430"); route(); }) }, "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C"))));
  }
  return [ph(rkind(r) + " \u2116" + r.number, h("button", { class: "b", onclick: () => go("#repairs") }, "\u0412\u0441\u0435 \u0437\u0430\u044F\u0432\u043A\u0438")), h("div", { class: "split" }, h("div", {}, info), h("div", {}, blocks, parts))];
}

// ---------- \u0432\u044B\u0434\u0430\u0447\u0430 \u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0442 ----------
const holderName = (x) => [x.user, x.site && "\u043E\u0431\u044A\u0435\u043A\u0442 " + x.site].filter(Boolean).join(", ");
const CLOSE = { returned: "\u0412\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u0430", transferred: "\u041F\u0435\u0440\u0435\u0434\u0430\u043D\u0430 \u0434\u0430\u043B\u044C\u0448\u0435", lost: "\u0423\u0442\u0435\u0440\u044F\u043D\u0430" };
async function issuesView(tab) {
  const [t0, arg] = (tab || "").split("/");
  const boss = can("storekeeper");
  tab = boss && ["holders", "list", "sites"].includes(t0) ? t0 : "hand";
  const bar = boss ? h("div", { class: "seg", style: "margin-bottom:12px" }, [["hand", "\u041D\u0430 \u0440\u0443\u043A\u0430\u0445", "#issues"], ["holders", "\u041A\u0442\u043E \u0447\u0442\u043E \u0434\u0435\u0440\u0436\u0438\u0442", "#issues/holders"],
    ["list", "\u0412\u0441\u0435 \u0432\u044B\u0434\u0430\u0447\u0438", "#issues/list"], ["sites", "\u041E\u0431\u044A\u0435\u043A\u0442\u044B", "#issues/sites"]].map(([k, t, href]) => h("button", { class: tab === k ? "on" : "", onclick: () => go(href) }, t))) : null;
  const head = ph(boss ? "\u0412\u044B\u0434\u0430\u0447\u0430 \u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0442" : "\u041C\u043E\u044F \u0442\u0435\u0445\u043D\u0438\u043A\u0430", boss ? h("button", { class: "b p", onclick: () => go("#newissue") }, "\u0412\u044B\u0434\u0430\u0442\u044C") : null);
  if (tab === "holders") {
    const rows = await get("/api/wh/v1/issues/holders");
    return [head, bar, h("div", { class: "card" }, rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A"), h("th", {}, "\u041E\u0431\u044A\u0435\u043A\u0442"), h("th", { class: "n" }, "\u0415\u0434\u0438\u043D\u0438\u0446"),
      h("th", { class: "n" }, "\u041F\u0440\u043E\u0441\u0440\u043E\u0447\u0435\u043D\u043E"), h("th", { class: "n" }, "\u041D\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043B"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C") : null, h("th", {}, "\u0421")),
      rows.map((r) => h("tr", { class: "click", onclick: () => go(r.user_id ? "#issues/user/" + r.user_id : "#issues/site/" + r.site_id) }, h("td", {}, r.user || "\u2014"), h("td", {}, r.site || "\u2014"),
        h("td", { class: "n" }, r.units), h("td", { class: "n" }, r.overdue ? h("span", { class: "tag bad" }, r.overdue) : "0"), h("td", { class: "n" }, r.not_ack ? h("span", { class: "tag warn" }, r.not_ack) : "0"),
        ME.can_see_cost ? h("td", { class: "n" }, money(r.cost)) : null, h("td", { class: "small" }, date(r.since))))))
      : h("div", { class: "empty" }, "\u0412\u0441\u044F \u0442\u0435\u0445\u043D\u0438\u043A\u0430 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435"))];
  }
  if (tab === "list") {
    const status = h("select", {}, h("option", { value: "open" }, "\u041E\u0442\u043A\u0440\u044B\u0442\u044B\u0435"), h("option", { value: "closed" }, "\u0417\u0430\u043A\u0440\u044B\u0442\u044B\u0435"), h("option", { value: "all" }, "\u0412\u0441\u0435"));
    const out = h("div", {});
    async function draw() {
      const rows = await get("/api/wh/v1/issues?status=" + status.value);
      out.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u2116"), h("th", {}, "\u041A\u043E\u043C\u0443"), h("th", {}, "\u041A\u043E\u0433\u0434\u0430"), h("th", {}, "\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E"), h("th", { class: "n" }, "\u041D\u0430 \u0440\u0443\u043A\u0430\u0445"), h("th", {}, "")),
        rows.map((r) => h("tr", { class: "click", onclick: () => go("#issue/" + r.id) }, h("td", {}, h("b", {}, "\u2116" + r.number)), h("td", {}, holderName(r)), h("td", { class: "small" }, dt(r.issued_at)),
          h("td", {}, r.due_back ? h("span", { class: r.overdue ? "tag bad" : "" }, date(r.due_back)) : "\u2014"), h("td", { class: "n" }, r.on_hand + " \u0438\u0437 " + r.units),
          h("td", {}, r.status === "closed" ? h("span", { class: "tag ok" }, "\u0437\u0430\u043A\u0440\u044B\u0442\u0430") : r.ack_at ? h("span", { class: "tag" }, "\u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u043E") : h("span", { class: "tag warn" }, "\u0436\u0434\u0451\u0442 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u0438\u044F"))))))
        : h("div", { class: "empty" }, "\u0412\u044B\u0434\u0430\u0447 \u043D\u0435\u0442"));
    }
    status.addEventListener("change", () => guard(null, draw)); await draw();
    return [head, bar, h("div", { class: "card" }, h("div", { class: "row" }, field("\u0421\u0442\u0430\u0442\u0443\u0441", status)), out)];
  }
  if (tab === "sites") {
    const rows = await get("/api/wh/v1/sites?all=1");
    const name = h("input", { placeholder: "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0416\u041A Seabreeze, \u043A\u043E\u0440\u043F\u0443\u0441 3" }), addr = h("input", { placeholder: "\u0410\u0434\u0440\u0435\u0441" });
    return [head, bar, h("div", { class: "card" }, h("b", {}, "\u041D\u043E\u0432\u044B\u0439 \u043E\u0431\u044A\u0435\u043A\u0442"), h("div", { class: "row" }, field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u043E\u0431\u044A\u0435\u043A\u0442\u0430", name), field("\u0410\u0434\u0440\u0435\u0441", addr)),
      h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => { await post("/api/wh/v1/sites", { name: name.value.trim(), address: addr.value.trim() || null }); cache.sites = null; toast("\u041E\u0431\u044A\u0435\u043A\u0442 \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D"); route(); }) }, "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u043E\u0431\u044A\u0435\u043A\u0442"))),
      h("div", { class: "card" }, rows.length ? h("table", {}, h("tr", {}, h("th", {}, "\u041E\u0431\u044A\u0435\u043A\u0442"), h("th", {}, "\u0410\u0434\u0440\u0435\u0441"), h("th", { class: "n" }, "\u0422\u0435\u0445\u043D\u0438\u043A\u0438 \u0442\u0430\u043C"), h("th", {}, "")),
        rows.map((x) => h("tr", {}, h("td", {}, x.on_site ? h("a", { href: "#issues/site/" + x.id }, x.name) : x.name, x.active ? null : h("span", { class: "tag" }, " \u0437\u0430\u043A\u0440\u044B\u0442")), h("td", { class: "small" }, x.address || ""),
          h("td", { class: "n" }, x.on_site), h("td", {}, h("button", { class: "b s", onclick: (e) => guard(e.target, async () => { await api("PATCH", "/api/wh/v1/sites/" + x.id, { active: !x.active }); cache.sites = null; route(); }) }, x.active ? "\u0417\u0430\u043A\u0440\u044B\u0442\u044C" : "\u041E\u0442\u043A\u0440\u044B\u0442\u044C \u0441\u043D\u043E\u0432\u0430")))))
        : h("div", { class: "empty" }, "\u041E\u0431\u044A\u0435\u043A\u0442\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))];
  }
  // \u043D\u0430 \u0440\u0443\u043A\u0430\u0445; \u0434\u043B\u044F \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430 \u2014 \u0442\u043E\u043B\u044C\u043A\u043E \u0441\u0432\u043E\u0451
  const q = new URLSearchParams();
  if (t0 === "user" && arg) q.set("user_id", arg); if (t0 === "site" && arg) q.set("site_id", arg);
  const overdue = h("input", { type: "checkbox" }), out = h("div", {});
  async function draw() {
    const qq = new URLSearchParams(q); if (overdue.checked) qq.set("overdue", "1");
    const rows = await get("/api/wh/v1/issues/on-hand?" + qq);
    out.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430"), boss ? h("th", {}, "\u0423 \u043A\u043E\u0433\u043E") : null, h("th", {}, "\u0412\u044B\u0434\u0430\u043D\u0430"), h("th", {}, "\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E"), h("th", {}, "")),
      rows.map((r) => h("tr", { class: "click", onclick: () => go("#issue/" + r.issue_id) }, h("td", {}, h("b", {}, r.inv_no), " ", r.name, r.serial_no ? h("div", { class: "muted small" }, "s/n " + r.serial_no) : null),
        boss ? h("td", {}, holderName(r)) : null, h("td", { class: "small" }, date(r.issued_at) + " \xB7 \u2116" + r.number), h("td", {}, r.due_back ? h("span", { class: r.overdue ? "tag bad" : "" }, date(r.due_back)) : "\u2014"),
        h("td", {}, r.ack_at ? null : h("span", { class: "tag warn" }, "\u043D\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u043E"))))))
      : h("div", { class: "empty" }, boss ? "\u0421\u0435\u0439\u0447\u0430\u0441 \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0432\u044B\u0434\u0430\u043D\u043E" : "\u0423 \u0432\u0430\u0441 \u0441\u0435\u0439\u0447\u0430\u0441 \u043D\u0435\u0442 \u0432\u044B\u0434\u0430\u043D\u043D\u043E\u0439 \u0442\u0435\u0445\u043D\u0438\u043A\u0438"));
  }
  overdue.addEventListener("change", () => guard(null, draw)); await draw();
  const who = t0 === "user" && arg ? h("div", { class: "msg warn" }, "\u041F\u043E\u043A\u0430\u0437\u0430\u043D\u043E \u0442\u043E\u043B\u044C\u043A\u043E \u0442\u043E, \u0447\u0442\u043E \u0447\u0438\u0441\u043B\u0438\u0442\u0441\u044F \u0437\u0430 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u043E\u043C. \u041F\u0435\u0440\u0435\u0434 \u0443\u0432\u043E\u043B\u044C\u043D\u0435\u043D\u0438\u0435\u043C \u0432\u0441\u0451 \u0438\u0437 \u044D\u0442\u043E\u0433\u043E \u0441\u043F\u0438\u0441\u043A\u0430 \u043D\u0443\u0436\u043D\u043E \u043F\u0440\u0438\u043D\u044F\u0442\u044C \u043D\u0430 \u0441\u043A\u043B\u0430\u0434.") : null;
  return [head, bar, who, h("div", { class: "card" }, h("label", { class: "row", style: "align-items:center;gap:6px" }, overdue, "\u0422\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u043E\u0441\u0440\u043E\u0447\u0435\u043D\u043D\u044B\u0435"), out)];
}
async function newIssueView(ref) {
  const [staff, sites] = await Promise.all([load("staff", "/api/core/v1/staff"), load("sites", "/api/wh/v1/sites")]);
  const user = h("select", {}, h("option", { value: "" }, "\u0411\u0435\u0437 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430"), staff.map((x) => h("option", { value: x.id }, x.name)));
  const site = h("select", {}, h("option", { value: "" }, "\u0411\u0435\u0437 \u043E\u0431\u044A\u0435\u043A\u0442\u0430"), sites.map((x) => h("option", { value: x.id }, x.name)));
  const due = h("input", { type: "date" }), note = h("input", { placeholder: "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0434\u0435\u043C\u043E\u043D\u0442\u0430\u0436 \u043D\u0430 3 \u044D\u0442\u0430\u0436\u0435" });
  const chosen = [];
  const box = h("div", {});
  const draw = () => box.replaceChildren(chosen.length ? h("table", {}, chosen.map((u, i) => h("tr", {}, h("td", {}, h("b", {}, u.inv_no)), h("td", {}, u.name, u.serial_no ? h("span", { class: "muted small" }, " s/n " + u.serial_no) : null),
    h("td", { class: "small" }, u.warehouse || ""), h("td", {}, h("button", { class: "b s", onclick: () => { chosen.splice(i, 1); draw(); } }, "\u0423\u0431\u0440\u0430\u0442\u044C"))))) : h("div", { class: "muted small" }, "\u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0443 \u043F\u043E \u043D\u043E\u043C\u0435\u0440\u0443 \u0438\u043B\u0438 \u0438\u0437 \u043F\u043E\u0438\u0441\u043A\u0430"));
  const add = (u) => { if (chosen.some((x) => x.id === u.id)) return toast(u.inv_no + " \u0443\u0436\u0435 \u0432 \u0441\u043F\u0438\u0441\u043A\u0435");
    if (!["new", "used"].includes(u.condition)) return toast(u.inv_no + ": \u0432 \u044D\u0442\u043E\u043C \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0438 \u0432\u044B\u0434\u0430\u0432\u0430\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F"); if (u.holder) return toast(u.inv_no + " \u0443\u0436\u0435 \u0432\u044B\u0434\u0430\u043D\u0430: " + u.holder);
    chosen.push(u); draw(); };
  const qIn = h("input", { type: "search", placeholder: "\u0418\u043D\u0432. \u043D\u043E\u043C\u0435\u0440, \u0441\u0435\u0440\u0438\u0439\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 \u0438\u043B\u0438 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", enterkeyhint: "search" }), found = h("div", {});
  let timer;
  async function search() {
    const term = qIn.value.trim(); if (!term) return found.replaceChildren();
    const rows = (await get("/api/wh/v1/units?condition=active&q=" + encodeURIComponent(term))).filter((u) => ["new", "used"].includes(u.condition) && !u.holder && !u.in_transit);
    found.replaceChildren(rows.length ? h("table", {}, rows.slice(0, 20).map((u) => h("tr", {}, h("td", {}, h("b", {}, u.inv_no)), h("td", {}, u.name), h("td", { class: "small" }, u.warehouse || ""),
      h("td", {}, h("button", { class: "b s", onclick: () => { add(u); qIn.value = ""; found.replaceChildren(); qIn.focus(); } }, "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C"))))) : h("div", { class: "muted small" }, "\u0421\u0432\u043E\u0431\u043E\u0434\u043D\u043E\u0439 \u0442\u0435\u0445\u043D\u0438\u043A\u0438 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E"));
    return rows;
  }
  qIn.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => guard(null, search), 250); });
  qIn.addEventListener("keydown", (e) => { if (e.key !== "Enter") return; e.preventDefault(); guard(null, async () => {
    const term = qIn.value.trim(); const rows = await search() || [];
    const hit = rows.find((u) => u.inv_no === term || u.serial_no === term) || (rows.length === 1 ? rows[0] : null);
    if (hit) { add(hit); qIn.value = ""; found.replaceChildren(); } }); });
  if (ref) { const u = await get("/api/wh/v1/units/" + encodeURIComponent(ref)); add({ ...u, holder: u.holder ? holderName(u.holder) : null }); }
  draw();
  const card = h("div", { class: "card" },
    h("div", { class: "row" }, field("\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A", user), field("\u041E\u0431\u044A\u0435\u043A\u0442", site), field("\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E", due), field("\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", note)),
    h("b", { style: "display:block;margin-top:10px" }, "\u0427\u0442\u043E \u0432\u044B\u0434\u0430\u0451\u043C"), field("\u041D\u0430\u0439\u0442\u0438 \u0442\u0435\u0445\u043D\u0438\u043A\u0443", qIn), found, box,
    h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
      if (!user.value && !site.value) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430 \u0438\u043B\u0438 \u043E\u0431\u044A\u0435\u043A\u0442");
      if (!chosen.length) throw new Error("\u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0443");
      const x = await post("/api/wh/v1/issues", { units: chosen.map((u) => u.id), user_id: user.value || null, site_id: site.value || null, due_back: due.value || null, note: note.value.trim() || null });
      toast("\u0412\u044B\u0434\u0430\u0447\u0430 \u2116" + x.number + " \u043E\u0444\u043E\u0440\u043C\u043B\u0435\u043D\u0430"); go("#issue/" + x.id); }) }, "\u041E\u0444\u043E\u0440\u043C\u0438\u0442\u044C \u0432\u044B\u0434\u0430\u0447\u0443")));
  return [ph("\u0412\u044B\u0434\u0430\u0442\u044C \u0442\u0435\u0445\u043D\u0438\u043A\u0443", h("button", { class: "b", onclick: () => go("#issues") }, "\u041D\u0430 \u0440\u0443\u043A\u0430\u0445")), card];
}
async function issueView(id) {
  const x = await get("/api/wh/v1/issues/" + encodeURIComponent(id));
  const openLines = x.lines.filter((l) => !l.closed_at);
  const info = h("div", { class: "card" }, h("table", {}, [
    ["\u041A\u043E\u043C\u0443", holderName(x)], ["\u0412\u044B\u0434\u0430\u043D\u0430", dt(x.issued_at) + (x.issued_by ? " \xB7 \u0432\u044B\u0434\u0430\u043B " + x.issued_by : "")],
    ["\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E", x.due_back ? h("span", { class: x.overdue ? "tag bad" : "" }, date(x.due_back) + (x.overdue ? " \xB7 \u043F\u0440\u043E\u0441\u0440\u043E\u0447\u0435\u043D\u043E" : "")) : "\u2014"],
    x.user && ["\u041F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435", x.ack_at ? h("span", { class: "tag ok" }, "\u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u043E " + dt(x.ack_at)) : h("span", { class: "tag warn" }, "\u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0435\u0449\u0451 \u043D\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043B")],
    x.from_issue_id && ["\u041F\u0435\u0440\u0435\u0434\u0430\u043D\u0430 \u0438\u0437", h("a", { href: "#issue/" + x.from_issue_id }, "\u0432\u044B\u0434\u0430\u0447\u0438 \u2116" + x.from_number)], x.note && ["\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", x.note],
    ["\u0421\u0442\u0430\u0442\u0443\u0441", x.status === "closed" ? h("span", { class: "tag ok" }, "\u0432\u0441\u0451 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0435\u043D\u043E") : openLines.length + " \u0438\u0437 " + x.lines.length + " \u043D\u0430 \u0440\u0443\u043A\u0430\u0445"],
  ].filter(Boolean).map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v)))),
    x.can_ack ? h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => { await post("/api/wh/v1/issues/" + x.id + "/ack"); toast("\u041F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u043E"); route(); }) }, "\u041F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044E \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0435")) : null);
  const manage = can("storekeeper") && openLines.length;
  const rows = x.lines.map((l) => {
    const r = { l, pick: h("input", { type: "checkbox", checked: true }), cond: h("select", {}, h("option", { value: "" }, "\u041A\u0430\u043A \u0431\u044B\u043B\u043E"), h("option", { value: "used" }, "\u0411/\u0443, \u0438\u0441\u043F\u0440\u0430\u0432\u043D\u0430"), h("option", { value: "new" }, "\u041A\u0430\u043A \u043D\u043E\u0432\u0430\u044F"),
      h("option", { value: "needs_repair" }, "\u0422\u0440\u0435\u0431\u0443\u0435\u0442 \u0440\u0435\u043C\u043E\u043D\u0442\u0430"), h("option", { value: "broken" }, "\u041D\u0435\u0440\u0430\u0431\u043E\u0447\u0430\u044F")), note: h("input", { placeholder: "\u0427\u0442\u043E \u0437\u0430\u043C\u0435\u0442\u0438\u043B\u0438 \u043F\u0440\u0438 \u043E\u0441\u043C\u043E\u0442\u0440\u0435" }) };
    return r;
  });
  const tbl = h("div", { class: "tw" }, h("table", {}, h("tr", {}, manage ? h("th", {}, "") : null, h("th", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430"), h("th", {}, "\u0421\u0435\u0439\u0447\u0430\u0441"), manage ? h("th", {}, "\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043F\u0440\u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0435") : null, manage ? h("th", {}, "\u041E\u0441\u043C\u043E\u0442\u0440") : null),
    rows.map(({ l, pick, cond, note }) => h("tr", {}, manage ? h("td", {}, l.closed_at ? null : pick) : null,
      h("td", {}, h("a", { href: "#unit/" + encodeURIComponent(l.inv_no) }, l.inv_no), " ", l.name, l.serial_no ? h("div", { class: "muted small" }, "s/n " + l.serial_no) : null),
      h("td", {}, l.closed_at ? [h("span", { class: "tag " + (l.close_kind === "lost" ? "bad" : "ok") }, CLOSE[l.close_kind]), h("div", { class: "small" }, dt(l.closed_at) + (l.closed_by ? " \xB7 " + l.closed_by : "")),
          l.return_condition ? h("div", { class: "small" }, ctag(l.return_condition)) : null, l.return_note ? h("div", { class: "small" }, l.return_note) : null,
          l.repair_id ? h("a", { href: "#repair/" + l.repair_id, class: "small" }, "\u0437\u0430\u044F\u0432\u043A\u0430 \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442 \u2116" + l.repair_number) : null, l.next_issue_id ? h("a", { href: "#issue/" + l.next_issue_id, class: "small" }, "\u043D\u043E\u0432\u0430\u044F \u0432\u044B\u0434\u0430\u0447\u0430") : null]
        : [h("span", { class: "tag warn" }, "\u043D\u0430 \u0440\u0443\u043A\u0430\u0445"), " ", ctag(l.condition)]),
      manage ? h("td", {}, l.closed_at ? null : cond) : null, manage ? h("td", {}, l.closed_at ? null : note) : null))));
  const blocks = [h("div", { class: "card" }, h("b", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430"), tbl)];
  if (manage) {
    const picked = () => { const p = rows.filter((r) => !r.l.closed_at && r.pick.checked); if (!p.length) throw new Error("\u041E\u0442\u043C\u0435\u0442\u044C\u0442\u0435 \u0442\u0435\u0445\u043D\u0438\u043A\u0443"); return p; };
    blocks[0].append(h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
      const lines = picked().map((r) => ({ unit: r.l.unit_id, condition: r.cond.value || undefined, note: r.note.value.trim() || undefined }));
      const res = await post("/api/wh/v1/issues/" + x.id + "/return", { lines });
      toast("\u041F\u0440\u0438\u043D\u044F\u0442\u043E: " + res.returned + (res.repairs.length ? ", \u043E\u0442\u043A\u0440\u044B\u0442\u043E \u0437\u0430\u044F\u0432\u043E\u043A \u043D\u0430 \u0440\u0435\u043C\u043E\u043D\u0442: " + res.repairs.length : "")); route(); }) }, "\u041F\u0440\u0438\u043D\u044F\u0442\u044C \u0432\u043E\u0437\u0432\u0440\u0430\u0442 \u043E\u0442\u043C\u0435\u0447\u0435\u043D\u043D\u043E\u0433\u043E")));
    const [staff, sites] = await Promise.all([load("staff", "/api/core/v1/staff"), load("sites", "/api/wh/v1/sites")]);
    const user = h("select", {}, h("option", { value: "" }, "\u0411\u0435\u0437 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430"), staff.map((s_) => h("option", { value: s_.id }, s_.name)));
    const site = h("select", {}, h("option", { value: "" }, "\u0411\u0435\u0437 \u043E\u0431\u044A\u0435\u043A\u0442\u0430"), sites.map((s_) => h("option", { value: s_.id }, s_.name)));
    const due = h("input", { type: "date", value: x.due_back || "" });
    blocks.push(h("div", { class: "card" }, h("b", {}, "\u041F\u0435\u0440\u0435\u0434\u0430\u0442\u044C \u0434\u0440\u0443\u0433\u043E\u043C\u0443, \u043D\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0430\u044F \u043D\u0430 \u0441\u043A\u043B\u0430\u0434"), h("div", { class: "row" }, field("\u041D\u043E\u0432\u044B\u0439 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A", user), field("\u041D\u043E\u0432\u044B\u0439 \u043E\u0431\u044A\u0435\u043A\u0442", site), field("\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u0434\u043E", due)),
      h("div", { class: "actions" }, h("button", { class: "b", onclick: (e) => guard(e.target, async () => {
        if (!user.value && !site.value) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430 \u0438\u043B\u0438 \u043E\u0431\u044A\u0435\u043A\u0442");
        const n = await post("/api/wh/v1/issues/" + x.id + "/transfer", { units: picked().map((r) => r.l.unit_id), user_id: user.value || null, site_id: site.value || null, due_back: due.value || null });
        toast("\u041E\u0444\u043E\u0440\u043C\u043B\u0435\u043D\u0430 \u0432\u044B\u0434\u0430\u0447\u0430 \u2116" + n.number); go("#issue/" + n.id); }) }, "\u041F\u0435\u0440\u0435\u0434\u0430\u0442\u044C \u043E\u0442\u043C\u0435\u0447\u0435\u043D\u043D\u043E\u0435"))));
    if (can("manager")) {
      const why = h("input", { placeholder: "\u0427\u0442\u043E \u0441\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C" });
      blocks.push(h("div", { class: "card" }, h("div", { class: "row", style: "align-items:flex-end" }, field("\u0423\u0442\u0435\u0440\u044F\u043D\u043E", why),
        h("button", { class: "b d", onclick: (e) => guard(e.target, async () => { if (!why.value.trim()) throw new Error("\u041E\u043F\u0438\u0448\u0438\u0442\u0435, \u0447\u0442\u043E \u0441\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C");
          if (!confirm("\u041E\u0442\u043C\u0435\u0442\u0438\u0442\u044C \u043E\u0442\u043C\u0435\u0447\u0435\u043D\u043D\u0443\u044E \u0442\u0435\u0445\u043D\u0438\u043A\u0443 \u0443\u0442\u0435\u0440\u044F\u043D\u043D\u043E\u0439? \u0415\u0451 \u043E\u0441\u0442\u0430\u043D\u0435\u0442\u0441\u044F \u0441\u043F\u0438\u0441\u0430\u0442\u044C.")) return;
          await post("/api/wh/v1/issues/" + x.id + "/lost", { units: picked().map((r) => r.l.unit_id), note: why.value.trim() }); toast("\u041E\u0442\u043C\u0435\u0447\u0435\u043D\u043E. \u0421\u043F\u0438\u0441\u0430\u0442\u044C \u043C\u043E\u0436\u043D\u043E \u0438\u0437 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0438 \u0435\u0434\u0438\u043D\u0438\u0446\u044B."); route(); }) }, "\u041E\u0442\u043C\u0435\u0442\u0438\u0442\u044C \u0443\u0442\u0435\u0440\u044F\u043D\u043D\u044B\u043C")),
        h("div", { class: "muted small" }, "\u0415\u0434\u0438\u043D\u0438\u0446\u0430 \u043E\u0441\u0442\u0430\u043D\u0435\u0442\u0441\u044F \u043D\u0430 \u043E\u0441\u0442\u0430\u0442\u043A\u0435 \u0441\u043A\u043B\u0430\u0434\u0430, \u043F\u043E\u043A\u0430 \u0435\u0451 \u043D\u0435 \u0441\u043F\u0438\u0448\u0443\u0442 \u0438\u0437 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0438.")));
    }
  }
  return [ph("\u0412\u044B\u0434\u0430\u0447\u0430 \u2116" + x.number, h("button", { class: "b", onclick: () => go("#issues") }, can("storekeeper") ? "\u041D\u0430 \u0440\u0443\u043A\u0430\u0445" : "\u041C\u043E\u044F \u0442\u0435\u0445\u043D\u0438\u043A\u0430")), h("div", { class: "split" }, h("div", {}, info), h("div", {}, blocks))];
}

// ---------- \u0436\u0443\u0440\u043D\u0430\u043B ----------
const ACTION = { create: "\u0441\u043E\u0437\u0434\u0430\u043B", post: "\u043F\u0440\u043E\u0432\u0451\u043B", cancel: "\u043E\u0442\u043C\u0435\u043D\u0438\u043B", receive: "\u043F\u0440\u0438\u043D\u044F\u043B \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435", return: "\u043E\u0444\u043E\u0440\u043C\u0438\u043B \u0432\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E \u0447\u0435\u043A\u0443", cancel_sale: "\u043E\u0442\u043C\u0435\u043D\u0438\u043B \u0447\u0435\u043A",
  post_held: "\u043F\u0440\u043E\u0432\u0451\u043B \u043E\u0442\u043B\u043E\u0436\u0435\u043D\u043D\u044B\u0439 \u0447\u0435\u043A", start: "\u043D\u0430\u0447\u0430\u043B", complete: "\u0437\u0430\u0432\u0435\u0440\u0448\u0438\u043B", put_recipe: "\u0438\u0437\u043C\u0435\u043D\u0438\u043B \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u0443", update: "\u0438\u0437\u043C\u0435\u043D\u0438\u043B", import: "\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u043B \u0444\u0430\u0439\u043B",
  close_period: "\u0437\u0430\u043A\u0440\u044B\u043B \u043F\u0435\u0440\u0438\u043E\u0434", closed: "\u0437\u0430\u043A\u0440\u044B\u043B", cancelled: "\u043E\u0442\u043C\u0435\u043D\u0438\u043B" };
const OBJ = { doc: "\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442", item: "\u0442\u043E\u0432\u0430\u0440", count: "\u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044E", user: "\u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430", company: "\u044E\u0440\u043B\u0438\u0446\u043E", purchase_order: "\u0437\u0430\u043A\u0430\u0437 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443", payment: "\u043E\u043F\u043B\u0430\u0442\u0443", file: "" };
async function journalView(tab) {
  tab = tab === "actions" && can("manager") ? "actions" : "moves";
  const whs = await warehouses();
  const weekAgo = (() => { const d = new Date(); d.setDate(d.getDate() - 7); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); })();
  const from = h("input", { type: "date", value: weekAgo }), to = h("input", { type: "date", value: today() });
  const bar = can("manager") ? h("div", { class: "seg", style: "margin-bottom:12px" }, h("button", { class: tab === "moves" ? "on" : "", onclick: () => go("#journal") }, "\u0414\u0432\u0438\u0436\u0435\u043D\u0438\u0435 \u0442\u043E\u0432\u0430\u0440\u043E\u0432"),
    h("button", { class: tab === "actions" ? "on" : "", onclick: () => go("#journal/actions") }, "\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u044F \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u043E\u0432")) : null;
  const out = h("div", {}); let last = null;
  if (tab === "moves") {
    const wh = whSelect(whs, "", { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" });
    const type = h("select", {}, h("option", { value: "" }, "\u0412\u0441\u0435 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438"), Object.entries(DOC).map(([k, v]) => h("option", { value: k }, v)));
    let item = null; const itemLbl = h("span", { class: "muted small" }, "\u0432\u0441\u0435 \u0442\u043E\u0432\u0430\u0440\u044B");
    const clearItem = h("button", { class: "b s", hidden: true, onclick: () => { item = null; itemLbl.textContent = "\u0432\u0441\u0435 \u0442\u043E\u0432\u0430\u0440\u044B"; clearItem.hidden = true; load_(false); } }, "\u0412\u0441\u0435 \u0442\u043E\u0432\u0430\u0440\u044B");
    const params = () => { const q = new URLSearchParams({ limit: "100" });
      if (wh.value) q.set("warehouse_id", wh.value); if (type.value) q.set("type", type.value); if (item) q.set("item", item.id);
      if (from.value) q.set("from", dayStart(from.value)); if (to.value) q.set("to", dayEnd(to.value)); return q; };
    async function load_(more) {
      const q = params(); if (more && last) q.set("before", last);
      const rows = await get("/api/wh/v1/moves?" + q);
      if (!more) out.replaceChildren();
      if (!rows.length && !more) return out.append(h("div", { class: "empty" }, "\u0417\u0430 \u044D\u0442\u043E\u0442 \u043F\u0435\u0440\u0438\u043E\u0434 \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u0439 \u043D\u0435\u0442"));
      last = rows.at(-1)?.move_id;
      out.querySelector(".more")?.remove();
      out.append(h("div", { class: "tw" }, h("table", {}, more ? null : h("tr", {}, h("th", {}, "\u041A\u043E\u0433\u0434\u0430"), h("th", {}, "\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F"), h("th", {}, "\u0422\u043E\u0432\u0430\u0440"), h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", { class: "n" }, "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0443\u043C\u043C\u0430") : null, h("th", {}, "\u041A\u0442\u043E")),
        rows.map((m) => { const plus = Number(m.qty) > 0;
          return h("tr", {}, h("td", { class: "small" }, dt(m.moved_at)),
            h("td", {}, h("a", { href: "#doc/" + m.doc_id }, (DOC[m.doc_type] || m.doc_type) + " \u2116" + m.doc_number), m.reversal ? h("span", { class: "tag bad", style: "margin-left:6px" }, "\u043E\u0442\u043C\u0435\u043D\u0430") : null,
              h("div", { class: "muted small" }, [m.route, m.partner, m.reason, m.source && m.external_id ? m.source + " \xB7 " + m.external_id : null, m.lot_no && "\u043F\u0430\u0440\u0442\u0438\u044F " + m.lot_no].filter(Boolean).join(" \xB7 "))),
            h("td", {}, h("a", { href: "#item/" + m.item_id }, m.name), h("div", { class: "muted small" }, m.code)), h("td", {}, m.warehouse),
            h("td", { class: "n" }, h("span", { style: "color:var(--" + (plus ? "ok" : "bad") + ")" }, (plus ? "+" : "") + qty(m.qty) + " " + m.unit)),
            ME.can_see_cost ? h("td", { class: "n" }, money(m.cost)) : null, h("td", { class: "small" }, m.user || (m.source ? "\u043A\u0430\u0441\u0441\u0430" : "\u2014"))); }))));
      if (rows.length === 100) out.append(h("div", { class: "actions more" }, h("button", { class: "b", onclick: (e) => guard(e.target, () => load_(true)) }, "\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0435\u0449\u0451")));
    }
    [wh, type, from, to].forEach((x) => x.addEventListener("change", () => guard(null, () => load_(false))));
    await load_(false);
    return [ph("\u0416\u0443\u0440\u043D\u0430\u043B \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u0439", h("button", { class: "b", onclick: (e) => guard(e.target, () => { const q = params(); q.set("limit", "2000"); q.set("format", "xlsx"); return download("/api/wh/v1/moves?" + q); }) }, "\u0421\u043A\u0430\u0447\u0430\u0442\u044C Excel")), bar,
      h("div", { class: "card" }, h("div", { class: "row" }, field("\u0421\u043A\u043B\u0430\u0434", wh), field("\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F", type), field("\u0421", from), field("\u041F\u043E", to)),
        h("div", { class: "row", style: "margin-top:10px;align-items:center" }, h("div", { style: "flex:1 1 260px" }, itemPicker((it) => { item = it; itemLbl.textContent = it.name; clearItem.hidden = false; guard(null, () => load_(false)); }, "\u0422\u043E\u043B\u044C\u043A\u043E \u043E\u0434\u0438\u043D \u0442\u043E\u0432\u0430\u0440")), itemLbl, clearItem)),
      h("div", { class: "card" }, h("p", { class: "muted small", style: "margin-top:0" }, "\u041A\u0430\u0436\u0434\u0430\u044F \u0441\u0442\u0440\u043E\u043A\u0430 \u2014 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u043E\u0441\u0442\u0430\u0442\u043A\u0430: \u043F\u043B\u044E\u0441 \u043F\u0440\u0438\u0448\u043B\u043E \u043D\u0430 \u0441\u043A\u043B\u0430\u0434, \u043C\u0438\u043D\u0443\u0441 \u0443\u0448\u043B\u043E. \u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435 \u0434\u0430\u0451\u0442 \u0434\u0432\u0435 \u0441\u0442\u0440\u043E\u043A\u0438: \u043C\u0438\u043D\u0443\u0441 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435-\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u0435 \u0438 \u043F\u043B\u044E\u0441 \u043D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435-\u043F\u043E\u043B\u0443\u0447\u0430\u0442\u0435\u043B\u0435 \u043F\u043E\u0441\u043B\u0435 \u043F\u0440\u0438\u0451\u043C\u0430."), out)];
  }
  const users = await get("/api/core/v1/users").catch(() => []);
  const user = h("select", {}, h("option", { value: "" }, "\u0412\u0441\u0435 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438"), users.map((u) => h("option", { value: u.id }, u.name)));
  const ot = h("select", {}, h("option", { value: "" }, "\u0412\u0441\u0451"), Object.entries(OBJ).filter(([k]) => k !== "file").map(([k, v]) => h("option", { value: k }, v[0].toUpperCase() + v.slice(1))));
  async function load_(more) {
    const q = new URLSearchParams({ limit: "100" }); if (user.value) q.set("user_id", user.value); if (ot.value) q.set("object_type", ot.value);
    if (from.value) q.set("from", dayStart(from.value)); if (to.value) q.set("to", dayEnd(to.value)); if (more && last) q.set("before", last);
    const rows = await get("/api/core/v1/audit?" + q);
    if (!more) out.replaceChildren();
    if (!rows.length && !more) return out.append(h("div", { class: "empty" }, "\u0417\u0430 \u044D\u0442\u043E\u0442 \u043F\u0435\u0440\u0438\u043E\u0434 \u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0439 \u043D\u0435\u0442"));
    last = rows.at(-1)?.id; out.querySelector(".more")?.remove();
    out.append(h("div", { class: "tw" }, h("table", {}, rows.map((a) => {
      const what = a.object_type === "doc" ? [(DOC[a.doc_type] || "\u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442") + (a.doc_number ? " \u2116" + a.doc_number : ""), a.object_id && "#doc/" + a.object_id]
        : a.object_type === "item" ? ["\u0442\u043E\u0432\u0430\u0440 \xAB" + (a.item || "") + "\xBB", a.object_id && "#item/" + a.object_id]
        : a.object_type === "purchase_order" ? ["\u0437\u0430\u043A\u0430\u0437 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443 \u2116" + (a.order_number || ""), a.object_id && "#order/" + a.object_id]
        : a.object_type === "payment" ? ["\u043E\u043F\u043B\u0430\u0442\u0443 " + (a.amount ? money(a.amount) : "") + (a.partner ? " \xB7 " + a.partner : ""), null]
        : a.object_type === "user" ? ["\u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0430 " + (a.name || "") + (a.new_role ? " (" + (ROLE[a.new_role] || a.new_role) + ")" : ""), null]
        : a.object_type === "file" ? [a.file_name || "\u0444\u0430\u0439\u043B", null] : [OBJ[a.object_type] || a.object_type, a.object_type === "count" && a.object_id ? "#count/" + a.object_id : null];
      return h("tr", {}, h("td", { class: "small", style: "white-space:nowrap" }, dt(a.at)), h("td", {}, h("b", {}, a.user || "\u2014"), h("div", { class: "muted small" }, ROLE[a.role] || "")),
        h("td", {}, (ACTION[a.action] || a.action) + " ", what[1] ? h("a", { href: what[1] }, what[0]) : what[0], a.partner && a.object_type !== "payment" ? h("span", { class: "muted small" }, " \xB7 " + a.partner) : null));
    }))));
    if (rows.length === 100) out.append(h("div", { class: "actions more" }, h("button", { class: "b", onclick: (e) => guard(e.target, () => load_(true)) }, "\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0435\u0449\u0451")));
  }
  [user, ot, from, to].forEach((x) => x.addEventListener("change", () => guard(null, () => load_(false))));
  await load_(false);
  return [ph("\u0416\u0443\u0440\u043D\u0430\u043B \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u0439"), bar, h("div", { class: "card" }, h("div", { class: "row" }, can("owner") ? field("\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A", user) : null, field("\u0427\u0442\u043E", ot), field("\u0421", from), field("\u041F\u043E", to))),
    h("div", { class: "card" }, h("p", { class: "muted small", style: "margin-top:0" }, "\u041A\u0442\u043E \u0447\u0442\u043E \u0441\u043E\u0437\u0434\u0430\u043B, \u043F\u0440\u043E\u0432\u0451\u043B \u0438 \u043E\u0442\u043C\u0435\u043D\u0438\u043B. \u0417\u0430\u043F\u0438\u0441\u0438 \u043D\u0435\u043B\u044C\u0437\u044F \u0438\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0438\u043B\u0438 \u0443\u0434\u0430\u043B\u0438\u0442\u044C."), out)];
}

// ---------- \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0438 \u0438 \u0434\u043E\u043B\u0433\u0438 ----------
const METHOD = { bank: "\u0411\u0430\u043D\u043A", cash: "\u041D\u0430\u043B\u0438\u0447\u043D\u044B\u0435", card: "\u041A\u0430\u0440\u0442\u0430" };
function paymentForm(partners, preset, onDone) {
  const p = h("select", {}, h("option", { value: "" }, "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u0430"), partners.map((x) => h("option", { value: x.id }, x.name)));
  p.value = preset || "";
  const amount = h("input", { inputmode: "decimal", placeholder: "0.00" }), method = h("select", {}, Object.entries(METHOD).map(([k, v]) => h("option", { value: k }, v)));
  const when = h("input", { type: "date", value: today(), max: today() }), note = h("input", { placeholder: "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0441\u0447\u0451\u0442 125" });
  return form([field("\u041A\u043E\u043C\u0443", p), field("\u0421\u0443\u043C\u043C\u0430, \u20BC", amount), field("\u041A\u0430\u043A", method), field("\u0414\u0430\u0442\u0430", when), field("\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", note)], "\u0417\u0430\u043F\u0438\u0441\u0430\u0442\u044C \u043E\u043F\u043B\u0430\u0442\u0443", async () => {
    if (!p.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u0430"); const a = toQepik(amount.value); if (!a) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0441\u0443\u043C\u043C\u0443");
    await post("/api/core/v1/payments", { partner_id: p.value, amount: a, method: method.value, paid_at: when.value === today() ? undefined : new Date(when.value + "T12:00:00").toISOString(), note: note.value.trim() || undefined });
    toast("\u041E\u043F\u043B\u0430\u0442\u0430 \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u0430"); onDone(); });
}
async function partnersView() {
  const rows = await get("/api/core/v1/partner-balances");
  const debt = rows.reduce((a, r) => a + Math.max(0, r.debt), 0);
  return [ph("\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0438 \u0438 \u0434\u043E\u043B\u0433\u0438"), h("div", { class: "tiles" }, tile("\u041C\u044B \u0434\u043E\u043B\u0436\u043D\u044B \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430\u043C", money(debt), { tone: debt ? "warn" : "ok" }), tile("\u041A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u043E\u0432", rows.length)),
    h("h2", {}, "\u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443"), paymentForm(rows, "", route),
    h("div", { class: "card" }, rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u041A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442"), h("th", { class: "n" }, "\u0417\u0430\u043A\u0443\u043F\u043B\u0435\u043D\u043E"), h("th", { class: "n" }, "\u0412\u043E\u0437\u0432\u0440\u0430\u0442\u044B"), h("th", { class: "n" }, "\u041E\u043F\u043B\u0430\u0447\u0435\u043D\u043E"), h("th", { class: "n" }, "\u0414\u043E\u043B\u0433"), h("th", {}, "\u041F\u043E\u0441\u043B\u0435\u0434\u043D\u0438\u0439 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442")),
      rows.map((r) => h("tr", { class: "click", onclick: () => go("#partner/" + r.id) }, h("td", {}, r.name, h("div", { class: "muted small" }, [r.voen && "V\xD6EN " + r.voen, r.open_orders && "\u0437\u0430\u043A\u0430\u0437\u043E\u0432: " + r.open_orders].filter(Boolean).join(" \xB7 "))),
        h("td", { class: "n" }, money(r.purchased)), h("td", { class: "n" }, money(r.returned)), h("td", { class: "n" }, money(r.paid)),
        h("td", { class: "n" }, h("span", { class: r.debt > 0 ? "tag warn" : r.debt < 0 ? "tag ok" : "" }, money(r.debt))), h("td", { class: "muted small" }, r.last_doc ? date(r.last_doc) : "\u2014"))))) : h("div", { class: "empty" }, "\u041A\u043E\u043D\u0442\u0440\u0430\u0433\u0435\u043D\u0442\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))];
}
async function partnerView(id) {
  const [l, all] = await Promise.all([get("/api/core/v1/partners/" + encodeURIComponent(id) + "/ledger"), get("/api/core/v1/partner-balances")]);
  const KINDS = { receipt: "\u041F\u0440\u0438\u0451\u043C\u043A\u0430", return: "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443", payment: "\u041E\u043F\u043B\u0430\u0442\u0430", repair: "\u0420\u0430\u0431\u043E\u0442\u0430 \u043F\u043E \u0437\u0430\u044F\u0432\u043A\u0435" };
  const p = l.partner;
  return [ph(p.name, h("button", { class: "b", onclick: () => go("#partners") }, "\u0412\u0441\u0435 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0438")),
    h("div", { class: "tiles" }, tile("\u0417\u0430\u043A\u0443\u043F\u043B\u0435\u043D\u043E", money(p.purchased)), tile("\u0412\u043E\u0437\u0432\u0440\u0430\u0442\u044B", money(p.returned)), p.services ? tile("\u0420\u0430\u0431\u043E\u0442\u044B \u0438 \u0440\u0435\u043C\u043E\u043D\u0442", money(p.services)) : null, tile("\u041E\u043F\u043B\u0430\u0447\u0435\u043D\u043E", money(p.paid)), tile(p.debt >= 0 ? "\u041C\u044B \u0434\u043E\u043B\u0436\u043D\u044B" : "\u041F\u0435\u0440\u0435\u043F\u043B\u0430\u0442\u0430", money(Math.abs(p.debt)), { tone: p.debt > 0 ? "warn" : "ok" })),
    paymentForm(all, p.id, route),
    h("div", { class: "card" }, h("b", {}, "\u0418\u0441\u0442\u043E\u0440\u0438\u044F"), l.entries.length ? h("div", { class: "tw" }, h("table", { style: "margin-top:6px" }, h("tr", {}, h("th", {}, "\u0414\u0430\u0442\u0430"), h("th", {}, "\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F"), h("th", { class: "n" }, "\u0421\u0443\u043C\u043C\u0430"), h("th", { class: "n" }, "\u0414\u043E\u043B\u0433 \u043F\u043E\u0441\u043B\u0435"), h("th", {})),
      l.entries.slice().reverse().map((e) => h("tr", {}, h("td", {}, date(e.at)), h("td", {}, e.kind === "payment" ? KINDS[e.kind] + (e.note ? " \xB7 " + (METHOD[e.note] || e.note) : "") : h("a", { href: (e.kind === "repair" ? "#repair/" : "#doc/") + e.id }, KINDS[e.kind] + " \u2116" + e.number + (e.note ? " \xB7 " + e.note : ""))),
        h("td", { class: "n" }, h("span", { class: e.amount < 0 ? "muted" : "" }, (e.amount > 0 ? "+" : "") + money(e.amount))), h("td", { class: "n" }, money(e.balance)),
        h("td", {}, e.kind === "payment" ? h("button", { class: "b s d", onclick: (ev) => { if (confirm("\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u044D\u0442\u0443 \u043E\u043F\u043B\u0430\u0442\u0443?")) guard(ev.target, async () => { await post("/api/core/v1/payments/" + e.id + "/cancel"); route(); }); } }, "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C") : null))))) : h("div", { class: "empty" }, "\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u0439 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))];
}

// ---------- \u043E\u0441\u0442\u0430\u0442\u043A\u0438 ----------
async function stockView() {
  const whs = await warehouses();
  const sel = whSelect(whs, sessionStorage.getItem("wh") || "", { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" });
  const filter = h("input", { type: "search", placeholder: "\u0424\u0438\u043B\u044C\u0442\u0440 \u043F\u043E \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044E \u0438\u043B\u0438 \u043A\u043E\u0434\u0443" });
  const out = h("div", {});
  let rows = [], items = {};
  async function loadRows() {
    sessionStorage.setItem("wh", sel.value);
    out.replaceChildren(h("div", { class: "muted" }, "\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430\u2026"));
    const [stock, its] = await Promise.all([get("/api/wh/v1/stock" + (sel.value ? "?warehouse_id=" + sel.value : "")), load("items", "/api/core/v1/items?limit=1000")]);
    items = Object.fromEntries(its.map((i) => [i.id, i])); rows = stock; draw();
  }
  function draw() {
    const f = filter.value.trim().toLowerCase();
    const whName = Object.fromEntries(whs.map((w) => [w.id, w.name]));
    const list = rows.filter((r) => !f || r.code.toLowerCase().includes(f) || (items[r.item_id]?.name || "").toLowerCase().includes(f));
    const total = list.reduce((s, r) => s + (r.cost || 0), 0), retail = list.reduce((s, r) => s + (r.retail || 0), 0);
    out.replaceChildren(
      h("div", { class: "tiles" }, tile("\u041F\u043E\u0437\u0438\u0446\u0438\u0439", list.length), ME.can_see_cost ? tile("\u041F\u043E \u0441\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u0438", money(total)) : null, tile("\u041F\u043E \u0446\u0435\u043D\u0430\u043C \u043F\u0440\u043E\u0434\u0430\u0436\u0438", money(retail)),
        ME.can_see_cost && retail && total ? tile("\u0412\u043E\u0437\u043C\u043E\u0436\u043D\u0430\u044F \u043D\u0430\u0446\u0435\u043D\u043A\u0430", money(retail - total), { tone: "ok" }) : null),
      list.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u043E\u0432\u0430\u0440"), sel.value ? null : h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", { class: "n" }, "\u041E\u0441\u0442\u0430\u0442\u043E\u043A"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C") : null, h("th", { class: "n" }, "\u041F\u043E \u0446\u0435\u043D\u0435 \u043F\u0440\u043E\u0434\u0430\u0436\u0438")),
        list.map((r) => { const it = items[r.item_id] || {}; const neg = Number(r.qty) < 0;
          return h("tr", { class: "click", onclick: () => go("#item/" + r.item_id) },
            h("td", {}, it.name || r.code, h("div", { class: "muted small" }, r.code)), sel.value ? null : h("td", {}, whName[r.warehouse_id] || ""),
            h("td", { class: "n" }, h("span", { class: neg ? "tag bad" : "" }, qty(r.qty) + " " + (it.base_uom || ""))), ME.can_see_cost ? h("td", { class: "n" }, money(r.cost)) : null,
            h("td", { class: "n" }, r.retail != null ? money(r.retail) : h("span", { class: "muted" }, "\u2014"))); })))
        : h("div", { class: "empty" }, rows.length ? "\u041D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E" : "\u041D\u0430 \u0441\u043A\u043B\u0430\u0434\u0435 \u043F\u043E\u043A\u0430 \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435\u0442"));
  }
  sel.addEventListener("change", () => guard(null, loadRows)); filter.addEventListener("input", draw);
  await loadRows();
  return [ph("\u041E\u0441\u0442\u0430\u0442\u043A\u0438"), h("div", { class: "card" }, h("div", { class: "row" }, field("\u0421\u043A\u043B\u0430\u0434", sel), field("\u041F\u043E\u0438\u0441\u043A", filter)), h("p", { class: "muted small" }, "\u041D\u0430\u0436\u043C\u0438\u0442\u0435 \u043D\u0430 \u0442\u043E\u0432\u0430\u0440, \u0447\u0442\u043E\u0431\u044B \u043E\u0442\u043A\u0440\u044B\u0442\u044C \u0435\u0433\u043E \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0443.")), h("div", { class: "card" }, out)];
}

// ---------- \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B ----------
const CREATE_TYPES = [["receipt", "storekeeper"], ["write_off", "storekeeper"], ["transfer", "storekeeper"], ["return_to_supplier", "storekeeper"], ["surplus", "storekeeper"], ["opening", "storekeeper"]];
async function docsView() {
  const whs = await warehouses();
  const fType = h("select", {}, h("option", { value: "" }, "\u0412\u0441\u0435 \u0442\u0438\u043F\u044B"), Object.entries(DOC).map(([k, v]) => h("option", { value: k }, v)));
  const fStatus = h("select", {}, h("option", { value: "" }, "\u0412\u0441\u0435 \u0441\u0442\u0430\u0442\u0443\u0441\u044B"), ["draft", "posted", "cancelled", "held"].map((k) => h("option", { value: k }, STATUS[k][0])));
  const fWh = whSelect(whs, "", { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" });
  const out = h("div", {}); let last = null;
  async function loadDocs(more) {
    const q = new URLSearchParams({ limit: "50" });
    if (fType.value) q.set("type", fType.value); if (fStatus.value) q.set("status", fStatus.value); if (fWh.value) q.set("warehouse_id", fWh.value);
    if (more && last) q.set("before", String(last));
    const rows = await get("/api/wh/v1/docs?" + q);
    if (!more) out.replaceChildren();
    if (!rows.length && !more) return out.append(h("div", { class: "empty" }, "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u043E\u0432 \u043D\u0435\u0442"));
    last = rows.at(-1)?.number;
    const tbl = h("table", {}, more ? null : h("tr", {}, h("th", {}, "\u2116"), h("th", {}, "\u0414\u0430\u0442\u0430"), h("th", {}, "\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442"), h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", {}, "\u0421\u0442\u0430\u0442\u0443\u0441"), ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0443\u043C\u043C\u0430") : null),
      rows.map((d) => h("tr", { class: "click", onclick: () => go("#doc/" + d.id) }, h("td", {}, d.number), h("td", {}, date(d.doc_date)),
        h("td", {}, DOC[d.type] || d.type, h("div", { class: "muted small" }, [d.partner, d.reason, d.external_id].filter(Boolean).join(" \xB7 "))),
        h("td", {}, [d.warehouse_from, d.warehouse_to].filter(Boolean).join(" \u2192 ")),
        h("td", {}, tag(d.status), d.type === "transfer" && d.status === "posted" ? h("div", { class: "small muted" }, d.received ? "\u043F\u0440\u0438\u043D\u044F\u0442\u043E" : "\u0432 \u043F\u0443\u0442\u0438") : null),
        ME.can_see_cost ? h("td", { class: "n" }, d.total != null ? money(d.total) : "") : null)));
    out.querySelector(".more")?.remove();
    out.append(h("div", { class: "tw" }, tbl));
    if (rows.length === 50) out.append(h("div", { class: "actions more" }, h("button", { class: "b", onclick: (e) => guard(e.target, () => loadDocs(true)) }, "\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0435\u0449\u0451")));
  }
  [fType, fStatus, fWh].forEach((s) => s.addEventListener("change", () => guard(null, () => loadDocs(false))));
  await loadDocs(false);
  return [ph("\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B"),
    can("storekeeper") ? h("div", { class: "card" }, h("div", { class: "actions", style: "margin-top:0" }, CREATE_TYPES.filter(([, r]) => can(r)).map(([t]) => h("button", { class: "b" + (t === "receipt" ? " p" : ""), onclick: () => go("#newdoc/" + t) }, DOC[t])))) : null,
    h("div", { class: "card" }, h("div", { class: "row" }, field("\u0422\u0438\u043F", fType), field("\u0421\u0442\u0430\u0442\u0443\u0441", fStatus), field("\u0421\u043A\u043B\u0430\u0434", fWh)), out)];
}

async function newDocView(type) {
  if (!DOC[type]) type = "receipt";
  const whs = await warehouses();
  const needFrom = ["write_off", "transfer", "return_to_supplier"].includes(type), needTo = ["receipt", "transfer", "surplus", "opening"].includes(type);
  const needPartner = type === "receipt" || type === "return_to_supplier", needReason = type === "write_off";
  const withPrice = ["receipt", "opening", "surplus"].includes(type), priceRequired = type === "receipt";
  const [partners, reasons] = await Promise.all([needPartner ? load("partners", "/api/core/v1/partners") : [], needReason ? load("reasons", "/api/wh/v1/reasons") : []]);
  const saved = sessionStorage.getItem("wh") || "";
  const from = needFrom ? whSelect(whs, saved, { required: true, name: "from" }) : null;
  const to = needTo ? whSelect(whs, type === "transfer" ? "" : saved, { required: true, name: "to" }) : null;
  const partner = needPartner ? h("select", {}, h("option", { value: "" }, "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430"), partners.map((p) => h("option", { value: p.id }, p.name))) : null;
  const reason = needReason ? h("select", {}, h("option", { value: "" }, "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u0440\u0438\u0447\u0438\u043D\u0443"), reasons.map((r) => h("option", { value: r.code }, r.name))) : null;
  const docDate = h("input", { type: "date", value: today(), max: today() });
  const orderRef = h("input", { placeholder: "\u041D\u043E\u043C\u0435\u0440 \u043D\u0430\u043A\u043B\u0430\u0434\u043D\u043E\u0439 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430" });
  const lines = []; const box = h("div", { class: "lines" }); const totalEl = h("div", { class: "muted" });
  function addLine(it, pack, q) {
    const ex = lines.find((l) => l.item.id === it.id && (l.pack?.id || null) === (pack?.id || null));
    if (ex && !q) { ex.qty.value = String(Number(normQty(ex.qty.value) || 0) + 1); ex.qty.focus(); recalc(); return; }
    const l = { item: it, pack, qty: h("input", { inputmode: "decimal", value: q ?? "1" }), price: h("input", { inputmode: "decimal", placeholder: priceRequired ? "\u043E\u0431\u044F\u0437\u0430\u0442\u0435\u043B\u044C\u043D\u043E" : "" }),
      packSel: h("select", {}, h("option", { value: "" }, it.base_uom), it.packs.map((p) => h("option", { value: p.id, selected: p.id === pack?.id }, p.name + " (" + qty(p.factor) + " " + it.base_uom + ")"))),
      lot: h("input", { placeholder: "\u041F\u0430\u0440\u0442\u0438\u044F" }), exp: h("input", { type: "date" }) };
    l.packSel.addEventListener("change", () => { l.pack = it.packs.find((p) => p.id === l.packSel.value); });
    [l.qty, l.price].forEach((x) => x.addEventListener("input", recalc));
    l.el = h("div", { class: "ln" }, h("div", { class: "nm" }, it.name, h("div", { class: "muted small" }, it.code)),
      field("\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E", l.qty), field("\u0415\u0434\u0438\u043D\u0438\u0446\u0430", l.packSel), withPrice ? field("\u0426\u0435\u043D\u0430 \u0437\u0430 \u0435\u0434., \u20BC", l.price) : h("span"),
      h("button", { type: "button", class: "b s d", title: "\u0423\u0431\u0440\u0430\u0442\u044C \u0441\u0442\u0440\u043E\u043A\u0443", onclick: () => { lines.splice(lines.indexOf(l), 1); l.el.remove(); recalc(); } }, "\xD7"),
      it.track_expiry && withPrice ? h("div", { class: "row", style: "grid-column:1/-1" }, field("\u041F\u0430\u0440\u0442\u0438\u044F", l.lot), field("\u0413\u043E\u0434\u0435\u043D \u0434\u043E", l.exp)) : null);
    if (it.track_units && needFrom) {
      l.qty.value = "0"; l.qty.readOnly = true; l.packSel.disabled = true; l.checks = [];
      const box2 = h("div", { style: "grid-column:1/-1" }, h("div", { class: "muted small" }, "\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u043D\u043E\u043C\u0435\u0440\u043E\u0432\u2026"));
      l.el.append(box2);
      (async () => {
        if (!from.value) { box2.replaceChildren(h("div", { class: "msg warn" }, "\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434, \u043F\u043E\u0442\u043E\u043C \u0434\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0442\u043E\u0432\u0430\u0440 \u0437\u0430\u043D\u043E\u0432\u043E")); return; }
        const us = await get("/api/wh/v1/units?condition=active&item=" + it.id + "&warehouse_id=" + from.value);
        if (!us.length) { box2.replaceChildren(h("div", { class: "msg warn" }, "\u041D\u0430 \u044D\u0442\u043E\u043C \u0441\u043A\u043B\u0430\u0434\u0435 \u043D\u0435\u0442 \u0435\u0434\u0438\u043D\u0438\u0446 \u044D\u0442\u043E\u0433\u043E \u0442\u043E\u0432\u0430\u0440\u0430")); return; }
        box2.replaceChildren(h("div", { class: "muted small" }, "\u041E\u0442\u043C\u0435\u0442\u044C\u0442\u0435, \u043A\u0430\u043A\u0438\u0435 \u0435\u0434\u0438\u043D\u0438\u0446\u044B:"), us.map((u) => { const cb = h("input", { type: "checkbox", onchange: () => { l.qty.value = String(l.checks.filter((c) => c.cb.checked).length); recalc(); } });
          l.checks.push({ u, cb }); return h("label", { class: "check" }, cb, u.inv_no + (u.serial_no ? " \xB7 s/n " + u.serial_no : "") + " \xB7 ", ctag(u.condition)); }));
      })().catch((e) => box2.replaceChildren(errBox(e)));
    } else if (it.track_units) {
      l.serials = h("textarea", { rows: 2, placeholder: "\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0435 \u043D\u043E\u043C\u0435\u0440\u0430, \u043F\u043E \u043E\u0434\u043D\u043E\u043C\u0443 \u0432 \u0441\u0442\u0440\u043E\u043A\u0435 (\u043C\u043E\u0436\u043D\u043E \u043D\u0435 \u0437\u0430\u043F\u043E\u043B\u043D\u044F\u0442\u044C)" });
      l.cond = h("select", {}, ACTIVE_COND.map((c) => h("option", { value: c }, COND[c][0])));
      l.el.append(h("div", { class: "row", style: "grid-column:1/-1" }, h("div", { style: "flex:3 1 240px" }, field("\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0435 \u043D\u043E\u043C\u0435\u0440\u0430", l.serials)), field("\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", l.cond),
        h("div", { class: "muted small", style: "flex:1 1 100%" }, "\u041A\u0430\u0436\u0434\u0430\u044F \u0448\u0442\u0443\u043A\u0430 \u043F\u043E\u043B\u0443\u0447\u0438\u0442 \u0441\u0432\u043E\u0439 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440.")));
    }
    lines.push(l); box.append(l.el); l.qty.focus(); l.qty.select(); recalc();
  }
  function recalc() {
    if (!withPrice) return totalEl.replaceChildren(lines.length ? "\u0421\u0442\u0440\u043E\u043A: " + lines.length : "");
    let sum = 0; for (const l of lines) { const p = Number(normQty(l.price.value)), q = Number(normQty(l.qty.value)); if (p && q) sum += p * q * 100; }
    totalEl.replaceChildren("\u0421\u0442\u0440\u043E\u043A: " + lines.length + (sum ? " \xB7 \u0421\u0443\u043C\u043C\u0430: " + money(Math.round(sum)) : ""));
  }
  const card = h("div", { class: "card" });
  async function save(postIt, btn) {
    await guard(btn, async () => {
      if (!lines.length) throw new Error("\u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0445\u043E\u0442\u044F \u0431\u044B \u043E\u0434\u0438\u043D \u0442\u043E\u0432\u0430\u0440");
      const body = { type, doc_date: docDate.value === today() ? undefined : new Date(docDate.value + "T12:00:00").toISOString(), lines: [] };
      if (from) { if (!from.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434-\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044C"); body.warehouse_from = from.value; }
      if (to) { if (!to.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434-\u043F\u043E\u043B\u0443\u0447\u0430\u0442\u0435\u043B\u044C"); body.warehouse_to = to.value; }
      if (partner) { if (!partner.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0430"); body.partner_id = partner.value; }
      if (reason) { if (!reason.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u0440\u0438\u0447\u0438\u043D\u0443 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F"); body.reason = reason.value; }
      if (orderRef.value.trim()) body.order_ref = orderRef.value.trim();
      for (const l of lines) {
        const line = { item: l.item.id, qty: normQty(l.qty.value) };
        if (!l.checks && (!line.qty || !(Number(line.qty) > 0))) throw new Error("\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0434\u043B\u044F \xAB" + l.item.name + "\xBB \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0443\u043B\u044F");
        if (l.pack) line.pack_id = l.pack.id;
        if (withPrice) { const p = toQepik(l.price.value); if (p === undefined && priceRequired) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443 \u0434\u043B\u044F \xAB" + l.item.name + "\xBB"); if (p !== undefined) line.price = p; }
        if (l.lot.value.trim()) line.lot_no = l.lot.value.trim(); if (l.exp.value) line.expires_at = l.exp.value;
        if (l.checks) { line.units = l.checks.filter((c) => c.cb.checked).map((c) => c.u.id); if (!line.units.length) throw new Error("\u041E\u0442\u043C\u0435\u0442\u044C\u0442\u0435 \u0435\u0434\u0438\u043D\u0438\u0446\u044B \xAB" + l.item.name + "\xBB"); line.qty = String(line.units.length); }
        if (l.serials) {
          const n = Number(line.qty); if (!Number.isInteger(n)) throw new Error("\xAB" + l.item.name + "\xBB \u0441\u0447\u0438\u0442\u0430\u0435\u0442\u0441\u044F \u0446\u0435\u043B\u044B\u043C\u0438 \u0448\u0442\u0443\u043A\u0430\u043C\u0438");
          const ser = l.serials.value.split(/\\r?\\n/).map((x) => x.trim()).filter(Boolean);
          if (ser.length > n) throw new Error("\u0421\u0435\u0440\u0438\u0439\u043D\u044B\u0445 \u043D\u043E\u043C\u0435\u0440\u043E\u0432 \u0431\u043E\u043B\u044C\u0448\u0435, \u0447\u0435\u043C \u0448\u0442\u0443\u043A: \xAB" + l.item.name + "\xBB");
          line.units = Array.from({ length: n }, (_, k) => ({ serial_no: ser[k] || undefined, condition: l.cond.value }));
        }
        body.lines.push(line);
      }
      const d = await post("/api/wh/v1/docs", body);
      if (postIt) { try { await post("/api/wh/v1/docs/" + d.id + "/post"); toast("\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u2116" + d.number + " \u043F\u0440\u043E\u0432\u0435\u0434\u0451\u043D"); }
        catch (e) { toast("\u0427\u0435\u0440\u043D\u043E\u0432\u0438\u043A \u0441\u043E\u0445\u0440\u0430\u043D\u0451\u043D, \u043D\u043E \u043D\u0435 \u043F\u0440\u043E\u0432\u0435\u0434\u0451\u043D"); go("#doc/" + d.id); throw e; } }
      else toast("\u0427\u0435\u0440\u043D\u043E\u0432\u0438\u043A \u2116" + d.number + " \u0441\u043E\u0445\u0440\u0430\u043D\u0451\u043D");
      if (from) sessionStorage.setItem("wh", from.value); else if (to && type !== "transfer") sessionStorage.setItem("wh", to.value);
      go("#doc/" + d.id);
    });
  }
  card.append(h("div", { class: "row" }, from ? field(type === "transfer" ? "\u041E\u0442\u043A\u0443\u0434\u0430" : "\u0421\u043A\u043B\u0430\u0434", from) : null, to ? field(type === "transfer" ? "\u041A\u0443\u0434\u0430" : "\u0421\u043A\u043B\u0430\u0434", to) : null,
      partner ? field("\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A", partner) : null, reason ? field("\u041F\u0440\u0438\u0447\u0438\u043D\u0430", reason) : null, field("\u0414\u0430\u0442\u0430", docDate), needPartner ? field("\u041D\u0430\u043A\u043B\u0430\u0434\u043D\u0430\u044F", orderRef) : null),
    needPartner && !partners.length ? h("div", { class: "msg warn" }, "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442. \u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0438\u0445 \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0421\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438\xBB.") : null,
    needReason && !reasons.length ? h("div", { class: "msg warn" }, "\u041F\u0440\u0438\u0447\u0438\u043D \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F \u043F\u043E\u043A\u0430 \u043D\u0435\u0442. \u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0438\u0445 \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0421\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438\xBB.") : null,
    h("h2", {}, "\u0422\u043E\u0432\u0430\u0440\u044B"), h("p", { class: "muted small" }, "\u041D\u0430\u0439\u0434\u0438\u0442\u0435 \u0442\u043E\u0432\u0430\u0440 \u043F\u043E \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044E \u0438\u043B\u0438 \u043E\u0442\u0441\u043A\u0430\u043D\u0438\u0440\u0443\u0439\u0442\u0435 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434: \u0441\u043A\u0430\u043D\u0435\u0440 \u0432\u0432\u043E\u0434\u0438\u0442 \u043A\u043E\u0434 \u0438 \u043D\u0430\u0436\u0438\u043C\u0430\u0435\u0442 Enter."),
    itemPicker(addLine), box, totalEl,
    h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => save(true, e.target) }, "\u041F\u0440\u043E\u0432\u0435\u0441\u0442\u0438"), h("button", { class: "b", onclick: (e) => save(false, e.target) }, "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C \u0447\u0435\u0440\u043D\u043E\u0432\u0438\u043A"),
      h("button", { class: "b", onclick: () => history.back() }, "\u041E\u0442\u043C\u0435\u043D\u0430")),
    type === "write_off" && !can("manager") ? h("p", { class: "muted small" }, "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442 \u0443\u043F\u0440\u0430\u0432\u043B\u044F\u044E\u0449\u0438\u0439 \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446. \u0412\u044B \u043C\u043E\u0436\u0435\u0442\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C \u0447\u0435\u0440\u043D\u043E\u0432\u0438\u043A.") : null);
  return [ph("\u041D\u043E\u0432\u044B\u0439 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442: " + DOC[type]), card];
}

async function docView(id) {
  const d = await get("/api/wh/v1/docs/" + encodeURIComponent(id));
  const card = h("div", { class: "card" });
  const info = [["\u0421\u0442\u0430\u0442\u0443\u0441", tag(d.status)], ["\u0414\u0430\u0442\u0430", dt(d.doc_date)], d.warehouse_from && ["\u041E\u0442\u043A\u0443\u0434\u0430", d.warehouse_from], d.warehouse_to && ["\u041A\u0443\u0434\u0430", d.warehouse_to],
    d.partner && ["\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A", d.partner], d.reason && ["\u041F\u0440\u0438\u0447\u0438\u043D\u0430", d.reason], d.order_ref && ["\u041D\u0430\u043A\u043B\u0430\u0434\u043D\u0430\u044F", d.order_ref], d.external_id && ["\u0427\u0435\u043A", d.source + " \xB7 " + d.external_id],
    d.created_by && ["\u0421\u043E\u0437\u0434\u0430\u043B", d.created_by], ME.can_see_cost && d.total != null && ["\u0421\u0443\u043C\u043C\u0430", money(d.total)]].filter(Boolean);
  card.append(h("div", { class: "tw" }, h("table", {}, info.map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v))))));
  const receiving = d.type === "transfer" && d.status === "posted" && !d.received && can("cashier");
  const recvInputs = [];
  const lines = h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u043E\u0432\u0430\u0440"), h("th", { class: "n" }, "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E"), receiving ? h("th", { class: "n" }, "\u041F\u0440\u0438\u043D\u044F\u0442\u043E") : null,
      ME.can_see_cost ? h("th", { class: "n" }, "\u0426\u0435\u043D\u0430") : null, ME.can_see_cost ? h("th", { class: "n" }, "\u0421\u0443\u043C\u043C\u0430") : null, ME.can_see_cost && d.status === "posted" ? h("th", { class: "n" }, "\u0421\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C") : null),
    d.lines.map((l) => h("tr", {}, h("td", {}, l.name, h("div", { class: "muted small" }, [l.code, l.lot_no && "\u043F\u0430\u0440\u0442\u0438\u044F " + l.lot_no, l.expires_at && "\u0434\u043E " + date(l.expires_at)].filter(Boolean).join(" \xB7 ")),
        l.units ? h("div", { class: "small" }, l.units.map((n, i) => [i ? ", " : "", h("a", { href: "#unit/" + encodeURIComponent(n) }, n)])) : null),
      h("td", { class: "n" }, qty(l.qty) + " " + (l.pack || l.base_uom), l.pack ? h("div", { class: "muted small" }, qty(l.qty_base) + " " + l.base_uom) : null),
      receiving ? h("td", { class: "n" }, (recvInputs[recvInputs.length] = { code: l.code, inp: h("input", { inputmode: "decimal", value: l.qty_base, style: "max-width:110px;text-align:right" }) }).inp) : null,
      ME.can_see_cost ? h("td", { class: "n" }, l.price != null ? money(l.price) : l.amount != null ? money(l.amount) : "") : null,
      ME.can_see_cost ? h("td", { class: "n" }, l.sum != null ? money(l.sum) : "") : null,
      ME.can_see_cost && d.status === "posted" ? h("td", { class: "n" }, money(Math.abs(l.cost))) : null))));
  const acts = h("div", { class: "actions" });
  if (d.status === "draft" && ["receipt", "write_off", "transfer", "return_to_supplier", "surplus", "opening"].includes(d.type) && can(d.type === "write_off" ? "manager" : "storekeeper"))
    acts.append(h("button", { class: "b p", onclick: (e) => guard(e.target, async () => { await post("/api/wh/v1/docs/" + d.id + "/post"); toast("\u041F\u0440\u043E\u0432\u0435\u0434\u0451\u043D"); route(); }) }, "\u041F\u0440\u043E\u0432\u0435\u0441\u0442\u0438"));
  if (receiving) acts.append(h("button", { class: "b p", onclick: (e) => guard(e.target, async () => {
    const r = await post("/api/wh/v1/transfers/" + d.id + "/receive", { lines: recvInputs.map(({ code, inp }) => ({ item: code, qty: normQty(inp.value) || "0" })) });
    toast(r.shortage_cost ? "\u041F\u0440\u0438\u043D\u044F\u0442\u043E, \u043D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0430 " + money(r.shortage_cost) : "\u041F\u0440\u0438\u043D\u044F\u0442\u043E \u043F\u043E\u043B\u043D\u043E\u0441\u0442\u044C\u044E"); route(); }) }, "\u041F\u0440\u0438\u043D\u044F\u0442\u044C \u043D\u0430 \u0441\u043A\u043B\u0430\u0434"));
  if (d.status !== "cancelled" && can("manager") && !["count_adjust", "transfer_receive", "sale", "sale_return"].includes(d.type))
    acts.append(h("button", { class: "b d", onclick: (e) => { if (confirm("\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u2116" + d.number + "? \u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u0432\u0435\u0440\u043D\u0443\u0442\u0441\u044F \u043A\u0430\u043A \u0431\u044B\u043B\u0438 \u0434\u043E \u043D\u0435\u0433\u043E.")) guard(e.target, async () => { await post("/api/wh/v1/docs/" + d.id + "/cancel"); toast("\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043E\u0442\u043C\u0435\u043D\u0451\u043D"); route(); }); } }, "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442"));
  acts.append(h("button", { class: "b", onclick: () => go("#docs") }, "\u041A \u0441\u043F\u0438\u0441\u043A\u0443"));
  card.append(h("h2", {}, "\u0421\u0442\u0440\u043E\u043A\u0438"), lines, receiving ? h("p", { class: "muted small" }, "\u041F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435, \u0441\u043A\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u0438\u0448\u043B\u043E \u043D\u0430 \u0441\u0430\u043C\u043E\u043C \u0434\u0435\u043B\u0435, \u0432 \u0431\u0430\u0437\u043E\u0432\u044B\u0445 \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u0445. \u0420\u0430\u0437\u043D\u0438\u0446\u0430 \u0443\u0439\u0434\u0451\u0442 \u0432 \u043D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0443.") : null, acts);
  return [ph(DOC[d.type] + " \u2116" + d.number), card];
}

// ---------- \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F ----------
async function countsView() {
  const whs = await warehouses();
  const list = await get("/api/wh/v1/counts?limit=50");
  const sel = whSelect(whs, sessionStorage.getItem("wh") || "", { required: true });
  const blind = h("input", { type: "checkbox" });
  return [ph("\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F"),
    can("storekeeper") ? h("div", { class: "card" }, h("h2", { style: "margin-top:0" }, "\u041D\u0430\u0447\u0430\u0442\u044C \u043D\u043E\u0432\u0443\u044E"), h("div", { class: "row" }, field("\u0421\u043A\u043B\u0430\u0434", sel), h("label", { class: "check" }, blind, "\u0421\u043B\u0435\u043F\u0430\u044F: \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438 \u043D\u0435 \u0432\u0438\u0434\u044F\u0442 \u0443\u0447\u0451\u0442\u043D\u044B\u0439 \u043E\u0441\u0442\u0430\u0442\u043E\u043A")),
      h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => guard(e.target, async () => { if (!sel.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434"); const c = await post("/api/wh/v1/counts", { warehouse_id: sel.value, blind: blind.checked }); go("#count/" + c.id); }) }, "\u041D\u0430\u0447\u0430\u0442\u044C"))) : null,
    h("div", { class: "card" }, list.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", {}, "\u041D\u0430\u0447\u0430\u0442\u0430"), h("th", {}, "\u0421\u0442\u0430\u0442\u0443\u0441"), h("th", { class: "n" }, "\u041F\u043E\u0437\u0438\u0446\u0438\u0439")),
      list.map((c) => h("tr", { class: "click", onclick: () => go("#count/" + c.id) }, h("td", {}, c.warehouse, c.blind ? h("div", { class: "muted small" }, "\u0441\u043B\u0435\u043F\u0430\u044F") : null), h("td", {}, dt(c.started_at)), h("td", {}, tag(c.status)), h("td", { class: "n" }, c.counted_items))))) : h("div", { class: "empty" }, "\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0439 \u0435\u0449\u0451 \u043D\u0435 \u0431\u044B\u043B\u043E"))];
}
async function countView(id) {
  const [c, its] = await Promise.all([get("/api/wh/v1/counts/" + encodeURIComponent(id)), load("items", "/api/core/v1/items?limit=1000", true)]);
  const items = Object.fromEntries(its.map((i) => [i.id, i]));
  const open = c.status === "open";
  const pending = new Map();
  const box = h("div", {});
  const showBook = c.lines.some((l) => l.book_qty !== undefined);
  function draw() {
    const rows = c.lines.map((l) => ({ ...l, counted_qty: pending.has(l.item_id) ? pending.get(l.item_id).qty : l.counted_qty }));
    for (const [itemId, p] of pending) if (!rows.some((r) => r.item_id === itemId)) rows.unshift({ item_id: itemId, code: p.item.code, counted_qty: p.qty });
    box.replaceChildren(rows.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0422\u043E\u0432\u0430\u0440"), h("th", { class: "n" }, "\u041F\u043E\u0441\u0447\u0438\u0442\u0430\u043D\u043E"), showBook ? h("th", { class: "n" }, "\u041F\u043E \u0443\u0447\u0451\u0442\u0443") : null, showBook ? h("th", { class: "n" }, "\u0420\u0430\u0437\u043D\u0438\u0446\u0430") : null),
      rows.map((r) => { const it = items[r.item_id] || {}; const diff = r.book_qty !== undefined ? Number(r.counted_qty) - Number(r.book_qty) : null;
        return h("tr", {}, h("td", {}, it.name || r.code, h("div", { class: "muted small" }, r.code), pending.has(r.item_id) ? h("span", { class: "tag warn" }, "\u043D\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E") : null),
          h("td", { class: "n" }, open ? h("input", { inputmode: "decimal", value: r.counted_qty, style: "max-width:110px;text-align:right", oninput: (e) => { pending.set(r.item_id, { item: it.id ? it : { id: r.item_id, code: r.code }, qty: normQty(e.target.value) }); } }) : qty(r.counted_qty) + " " + (it.base_uom || "")),
          showBook ? h("td", { class: "n" }, r.book_qty !== undefined ? qty(r.book_qty) : "\u2014") : null,
          showBook ? h("td", { class: "n" }, diff == null || pending.has(r.item_id) ? "" : h("span", { class: diff < 0 ? "tag bad" : diff > 0 ? "tag ok" : "" }, (diff > 0 ? "+" : "") + qty(diff))) : null); }))) : h("div", { class: "empty" }, "\u041F\u043E\u043A\u0430 \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u043F\u043E\u0441\u0447\u0438\u0442\u0430\u043D\u043E"));
  }
  async function saveLines(btn) {
    await guard(btn, async () => {
      if (!pending.size) return toast("\u041D\u0435\u0442 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0439");
      const lines = [...pending.values()].map((p) => { if (p.qty === "" || !(Number(p.qty) >= 0)) throw new Error("\u041F\u043E\u0441\u0447\u0438\u0442\u0430\u043D\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u2014 \u0447\u0438\u0441\u043B\u043E \u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 \u043D\u0443\u043B\u044F"); return { item: p.item.id, counted_qty: p.qty }; });
      await put("/api/wh/v1/counts/" + c.id + "/lines", { lines }); pending.clear(); toast("\u0421\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E"); route();
    });
  }
  draw();
  const acts = h("div", { class: "actions" });
  if (open) {
    acts.append(h("button", { class: "b p", onclick: (e) => saveLines(e.target) }, "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C \u043F\u043E\u0434\u0441\u0447\u0451\u0442"));
    if (can("manager")) acts.append(h("button", { class: "b", onclick: (e) => { if (pending.size) return toast("\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0441\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u0435 \u043F\u043E\u0434\u0441\u0447\u0451\u0442"); if (confirm("\u0417\u0430\u0432\u0435\u0440\u0448\u0438\u0442\u044C \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044E? \u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u043F\u043E \u043F\u043E\u0441\u0447\u0438\u0442\u0430\u043D\u043D\u044B\u043C \u0442\u043E\u0432\u0430\u0440\u0430\u043C \u0441\u0442\u0430\u043D\u0443\u0442 \u0440\u0430\u0432\u043D\u044B \u043F\u043E\u0434\u0441\u0447\u0451\u0442\u0443.")) guard(e.target, async () => {
      const r = await post("/api/wh/v1/counts/" + c.id + "/complete"); toast("\u0417\u0430\u0432\u0435\u0440\u0448\u0435\u043D\u043E: \u043D\u0435\u0434\u043E\u0441\u0442\u0430\u0447\u0430 " + money(r.shortage_cost) + ", \u0438\u0437\u043B\u0438\u0448\u0435\u043A " + money(r.surplus_cost)); route(); }); } }, "\u0417\u0430\u0432\u0435\u0440\u0448\u0438\u0442\u044C \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044E"));
  }
  acts.append(h("button", { class: "b", onclick: () => go("#counts") }, "\u041A \u0441\u043F\u0438\u0441\u043A\u0443"));
  return [ph("\u0418\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u044F"), h("div", { class: "card" }, h("div", { class: "row" }, h("div", {}, tag(c.status), c.blind ? h("span", { class: "tag", style: "margin-left:6px" }, "\u0441\u043B\u0435\u043F\u0430\u044F") : null)),
    open ? [h("h2", {}, "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0442\u043E\u0432\u0430\u0440"), itemPicker((it, pack, q) => { const cur = pending.get(it.id)?.qty ?? c.lines.find((l) => l.item_id === it.id)?.counted_qty; pending.set(it.id, { item: it, qty: q ?? cur ?? "" }); draw(); setTimeout(() => box.querySelector("input")?.focus(), 0); })] : null,
    h("h2", {}, "\u041F\u043E\u0434\u0441\u0447\u0451\u0442"), box, open ? h("p", { class: "muted small" }, "\u041C\u043E\u0436\u043D\u043E \u0441\u043E\u0445\u0440\u0430\u043D\u044F\u0442\u044C \u043F\u043E \u0447\u0430\u0441\u0442\u044F\u043C. \u0423\u0447\u0451\u0442\u043D\u044B\u0439 \u043E\u0441\u0442\u0430\u0442\u043E\u043A \u0431\u0435\u0440\u0451\u0442\u0441\u044F \u043D\u0430 \u043C\u043E\u043C\u0435\u043D\u0442 \u043F\u043E\u0434\u0441\u0447\u0451\u0442\u0430 \u043A\u0430\u0436\u0434\u043E\u0439 \u043F\u043E\u0437\u0438\u0446\u0438\u0438.") : null, acts)];
}

// ---------- \u043E\u0442\u0447\u0451\u0442\u044B ----------
const REPORTS = [
  ["turnover", "\u041E\u0431\u043E\u0440\u043E\u0442\u043D\u0430\u044F \u0432\u0435\u0434\u043E\u043C\u043E\u0441\u0442\u044C", "storekeeper", ["warehouse!", "period"]],
  ["plan-fact", "\u041F\u043B\u0430\u043D-\u0444\u0430\u043A\u0442 \u0440\u0430\u0441\u0445\u043E\u0434\u0430", "storekeeper", ["warehouse!", "period"]],
  ["margin", "\u041C\u0430\u0440\u0436\u0430", "manager", ["period", "group"]],
  ["write-offs", "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u044F \u043F\u043E \u043F\u0440\u0438\u0447\u0438\u043D\u0430\u043C", "storekeeper", ["warehouse", "period"]],
  ["count-results", "\u0418\u0442\u043E\u0433\u0438 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0439", "storekeeper", ["warehouse", "period"]],
  ["below-min", "\u041D\u0438\u0436\u0435 \u043C\u0438\u043D\u0438\u043C\u0443\u043C\u0430", "cashier", ["warehouse"]],
  ["expiring", "\u0418\u0441\u0442\u0435\u043A\u0430\u044E\u0449\u0438\u0435 \u0441\u0440\u043E\u043A\u0438", "cashier", ["warehouse", "days"]],
  ["item-card", "\u041A\u0430\u0440\u0442\u043E\u0447\u043A\u0430 \u0442\u043E\u0432\u0430\u0440\u0430", "storekeeper", ["item!", "warehouse", "period?"]],
];
async function reportsView(arg) {
  const [name0, qs] = (arg || "").split("?");
  const avail = REPORTS.filter((r) => can(r[2]));
  const name = avail.some((r) => r[0] === name0) ? name0 : avail[0]?.[0];
  const preset = new URLSearchParams(qs || "");
  const whs = await warehouses();
  const rep = REPORTS.find((r) => r[0] === name);
  if (!rep) return [ph("\u041E\u0442\u0447\u0451\u0442\u044B"), h("div", { class: "empty" }, "\u0414\u043B\u044F \u0432\u0430\u0448\u0435\u0439 \u0440\u043E\u043B\u0438 \u043E\u0442\u0447\u0451\u0442\u043E\u0432 \u043D\u0435\u0442")];
  const pick = h("select", { onchange: (e) => go("#reports/" + e.target.value) }, avail.map((r) => h("option", { value: r[0], selected: r[0] === name }, r[1])));
  const f = {}; const fields = [];
  const monthAgo = (() => { const d = new Date(); d.setDate(d.getDate() - 30); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); })();
  for (const p of rep[3]) {
    const key = p.replace(/[!?]/, "");
    if (key === "warehouse") fields.push(field("\u0421\u043A\u043B\u0430\u0434", f.warehouse_id = whSelect(whs, preset.get("warehouse_id") || sessionStorage.getItem("wh") || "", p.endsWith("!") ? { required: true } : { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" })));
    if (key === "period") { fields.push(field("\u0421", f.from = h("input", { type: "date", value: p.endsWith("?") ? "" : monthAgo }))); fields.push(field("\u041F\u043E", f.to = h("input", { type: "date", value: p.endsWith("?") ? "" : today() }))); }
    if (key === "group") fields.push(field("\u0413\u0440\u0443\u043F\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C", f.group = h("select", {}, [["item", "\u041F\u043E \u0442\u043E\u0432\u0430\u0440\u0430\u043C"], ["location", "\u041F\u043E \u0442\u043E\u0447\u043A\u0430\u043C"], ["channel", "\u041F\u043E \u043A\u0430\u043D\u0430\u043B\u0430\u043C \u043F\u0440\u043E\u0434\u0430\u0436"]].map(([v, t]) => h("option", { value: v }, t)))));
    if (key === "days") fields.push(field("\u0421\u0440\u043E\u043A \u0438\u0441\u0442\u0435\u043A\u0430\u0435\u0442 \u0432 \u0442\u0435\u0447\u0435\u043D\u0438\u0435, \u0434\u043D\u0435\u0439", f.days = h("input", { type: "number", min: 0, max: 365, value: 3 })));
    if (key === "item") { f.item = h("input", { value: preset.get("item") || "", placeholder: "\u041A\u043E\u0434 \u0442\u043E\u0432\u0430\u0440\u0430" }); fields.push(h("div", { style: "flex:1 1 260px" }, field("\u0422\u043E\u0432\u0430\u0440", f.item), itemPicker((it) => { f.item.value = it.code; }, "\u041D\u0430\u0439\u0442\u0438 \u0442\u043E\u0432\u0430\u0440"))); }
  }
  function params() {
    const q = new URLSearchParams();
    if (f.warehouse_id?.value) q.set("warehouse_id", f.warehouse_id.value);
    if (f.from?.value) q.set("from", dayStart(f.from.value)); if (f.to?.value) q.set("to", dayEnd(f.to.value));
    if (f.group) q.set("group", f.group.value); if (f.days) q.set("days", f.days.value); if (f.item?.value) q.set("item", f.item.value.trim());
    return q;
  }
  const out = h("div", {});
  async function run(btn) {
    await guard(btn, async () => {
      const rows = await get("/api/wh/v1/reports/" + name + "?" + params());
      if (!rows.length) return out.replaceChildren(h("div", { class: "empty" }, "\u0417\u0430 \u0432\u044B\u0431\u0440\u0430\u043D\u043D\u044B\u0439 \u043F\u0435\u0440\u0438\u043E\u0434 \u0434\u0430\u043D\u043D\u044B\u0445 \u043D\u0435\u0442"));
      const keys = Object.keys(rows[0]).filter((k) => !k.endsWith("_id") || k === "count_id").filter((k) => k !== "count_id");
      const money_ = new Set(META.money), num = (v) => typeof v === "number" || (typeof v === "string" && /^-?\\d+(\\.\\d+)?$/.test(v));
      out.replaceChildren(h("div", { class: "muted small" }, "\u0421\u0442\u0440\u043E\u043A: " + rows.length), h("div", { class: "tw" }, h("table", {}, h("tr", {}, keys.map((k) => h("th", { class: num(rows[0][k]) ? "n" : "" }, META.titles[k] || k))),
        rows.map((r) => h("tr", {}, keys.map((k) => { const v = r[k];
          const txt = v == null ? "" : money_.has(k) ? money(v) : typeof v === "boolean" ? (v ? "\u0434\u0430" : "\u043D\u0435\u0442") : (/_at$|moved_at|expires_at/.test(k) ? (k === "expires_at" ? date(v) : dt(v)) : k === "doc_type" ? (DOC[v] || v) : num(v) && !/code|number|key|lot/.test(k) ? qty(v) : String(v));
          return h("td", { class: num(v) ? "n" : "" }, txt); }))))));
    });
  }
  const card = h("div", { class: "card" }, h("div", { class: "row" }, field("\u041E\u0442\u0447\u0451\u0442", pick)), h("div", { class: "row", style: "margin-top:10px" }, fields),
    h("div", { class: "actions" }, h("button", { class: "b p", onclick: (e) => run(e.target) }, "\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C"),
      h("button", { class: "b", onclick: (e) => guard(e.target, () => download("/api/wh/v1/reports/" + name + "?format=xlsx&" + params())) }, "\u0421\u043A\u0430\u0447\u0430\u0442\u044C Excel"),
      h("button", { class: "b", onclick: (e) => guard(e.target, () => download("/api/wh/v1/reports/" + name + "?format=csv&" + params())) }, "CSV")));
  if (!rep[3].some((p) => p.endsWith("!")) || preset.get("item")) setTimeout(() => run(null), 0);
  return [ph("\u041E\u0442\u0447\u0451\u0442\u044B"), card, h("div", { class: "card" }, out)];
}

// ---------- \u0441\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438 ----------
async function catalogView(tab) {
  const tabs = [["items", "\u0422\u043E\u0432\u0430\u0440\u044B"], ["warehouses", "\u0421\u043A\u043B\u0430\u0434\u044B"], ["partners", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0438"], ["reasons", "\u041F\u0440\u0438\u0447\u0438\u043D\u044B \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F"], ["minmax", "\u041C\u0438\u043D\u0438\u043C\u0443\u043C\u044B"], ["locations", "\u0422\u043E\u0447\u043A\u0438 \u0438 \u044E\u0440\u043B\u0438\u0446\u0430"]];
  tab = tabs.some((t) => t[0] === tab) ? tab : "items";
  const bar = h("div", { class: "actions", style: "margin:0 0 12px" }, tabs.map(([k, t]) => h("button", { class: "b s" + (k === tab ? " p" : ""), onclick: () => go("#catalog/" + k) }, t)));
  const body = await ({ items: catItems, warehouses: catWarehouses, partners: catPartners, reasons: catReasons, minmax: catMinMax, locations: catLocations })[tab]();
  return [ph("\u0421\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A\u0438"), bar, body].flat();
}
function form(fields, submitText, onSubmit) {
  const card = h("div", { class: "card" });
  const btn = h("button", { class: "b p", type: "submit" }, submitText);
  card.append(h("form", { onsubmit: (e) => { e.preventDefault(); guard(btn, () => onSubmit(card)); } }, h("div", { class: "row" }, fields), h("div", { class: "actions" }, btn)));
  return card;
}
async function catItems() {
  const list = await load("items", "/api/core/v1/items?limit=1000", true);
  const filter = h("input", { type: "search", placeholder: "\u0424\u0438\u043B\u044C\u0442\u0440" });
  const tbl = h("div", { class: "tw" });
  const recipeBox = h("div", {});
  async function showRecipe(it) {
    const r = await get("/api/core/v1/items/" + it.id + "/recipe");
    recipeBox.replaceChildren(h("div", { class: "card" }, h("h2", { style: "margin-top:0" }, "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u0430: " + it.name),
      r ? [h("p", { class: "muted small" }, "\u0414\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 \u0441 " + date(r.valid_from) + ", \u0432\u044B\u0445\u043E\u0434 " + qty(r.yield_qty) + " " + it.base_uom),
        h("table", {}, h("tr", {}, h("th", {}, "\u041A\u043E\u043C\u043F\u043E\u043D\u0435\u043D\u0442"), h("th", { class: "n" }, "\u041D\u0435\u0442\u0442\u043E"), h("th", { class: "n" }, "\u0411\u0440\u0443\u0442\u0442\u043E")),
          r.lines.map((l) => h("tr", {}, h("td", {}, l.name, h("div", { class: "muted small" }, l.code)), h("td", { class: "n" }, qty(l.qty_net) + " " + l.base_uom), h("td", { class: "n" }, qty(l.qty_gross) + " " + l.base_uom))))]
        : h("p", { class: "muted" }, "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B \u043D\u0435\u0442. \u0415\u0451 \u043C\u043E\u0436\u043D\u043E \u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044C \u0438\u0437 Excel."))); recipeBox.scrollIntoView({ behavior: "smooth" });
  }
  function draw() {
    const q = filter.value.trim().toLowerCase();
    const rows = list.filter((i) => !q || i.name.toLowerCase().includes(q) || i.code.toLowerCase().includes(q) || i.barcodes.includes(q));
    tbl.replaceChildren(rows.length ? h("table", {}, h("tr", {}, h("th", {}, "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435"), h("th", {}, "\u0412\u0438\u0434"), h("th", {}, "\u0415\u0434."), h("th", {}, "\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0438"), h("th", {}, "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u044B")),
      rows.map((i) => h("tr", { class: i.has_recipe ? "click" : "", onclick: i.has_recipe ? () => guard(null, () => showRecipe(i)) : null },
        h("td", {}, i.name, h("div", { class: "muted small" }, i.code, i.has_recipe ? " \xB7 \u0435\u0441\u0442\u044C \u0442\u0435\u0445. \u043A\u0430\u0440\u0442\u0430" : "", i.is_alcohol ? " \xB7 \u0430\u043B\u043A\u043E\u0433\u043E\u043B\u044C" : "")),
        h("td", {}, KIND[i.kind] || i.kind), h("td", {}, i.base_uom), h("td", { class: "small" }, i.packs.map((p) => p.name + " = " + qty(p.factor)).join(", ")), h("td", { class: "small" }, i.barcodes.join(", "))))) : h("div", { class: "empty" }, list.length ? "\u041D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E" : "\u0422\u043E\u0432\u0430\u0440\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442. \u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u0432\u0440\u0443\u0447\u043D\u0443\u044E \u0438\u043B\u0438 \u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u0435 \u0438\u0437 Excel."));
  }
  filter.addEventListener("input", draw); draw();
  const inp = { code: h("input", { required: true }), name: h("input", { required: true }), kind: h("select", {}, Object.entries(KIND).map(([k, v]) => h("option", { value: k }, v))),
    unit: h("select", {}, [["pcs", "\u0448\u0442"], ["kg", "\u043A\u0433"], ["l", "\u043B"], ["g", "\u0433"], ["ml", "\u043C\u043B"], ["pack", "\u0443\u043F\u0430\u043A"]].map(([v, t]) => h("option", { value: v }, t))),
    packName: h("input", { placeholder: "\u041D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u041A\u0435\u0433 30 \u043B" }), packFactor: h("input", { inputmode: "decimal", placeholder: "30" }), barcode: h("input", { inputmode: "numeric" }),
    alcohol: h("input", { type: "checkbox" }), expiry: h("input", { type: "checkbox" }), units: h("input", { type: "checkbox" }) };
  const create = can("manager") ? form([field("\u041A\u043E\u0434", inp.code), field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", inp.name), field("\u0412\u0438\u0434", inp.kind), field("\u0411\u0430\u0437\u043E\u0432\u0430\u044F \u0435\u0434\u0438\u043D\u0438\u0446\u0430", inp.unit), field("\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434", inp.barcode),
      field("\u0423\u043F\u0430\u043A\u043E\u0432\u043A\u0430", inp.packName), field("\u0421\u043A\u043E\u043B\u044C\u043A\u043E \u0432 \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0435", inp.packFactor), h("label", { class: "check" }, inp.alcohol, "\u0410\u043B\u043A\u043E\u0433\u043E\u043B\u044C"), h("label", { class: "check" }, inp.expiry, "\u0423\u0447\u0438\u0442\u044B\u0432\u0430\u0442\u044C \u0441\u0440\u043E\u043A\u0438 \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438"), h("label", { class: "check" }, inp.units, "\u0423\u0447\u0451\u0442 \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C: \u0443 \u043A\u0430\u0436\u0434\u043E\u0439 \u0448\u0442\u0443\u043A\u0438 \u0441\u0432\u043E\u0439 \u043D\u043E\u043C\u0435\u0440 \u0438 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 (\u0442\u0435\u0445\u043D\u0438\u043A\u0430, \u043C\u0435\u0431\u0435\u043B\u044C, \u0438\u043D\u0441\u0442\u0440\u0443\u043C\u0435\u043D\u0442)")],
    "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0442\u043E\u0432\u0430\u0440", async () => {
      const b = { code: inp.code.value.trim(), name: inp.name.value.trim(), kind: inp.kind.value, base_uom: inp.unit.value, is_alcohol: inp.alcohol.checked, track_batches: inp.expiry.checked, track_expiry: inp.expiry.checked, track_units: inp.units.checked };
      if (b.track_units && b.track_expiry) throw new Error("\u0423\u0447\u0451\u0442 \u043F\u043E \u0435\u0434\u0438\u043D\u0438\u0446\u0430\u043C \u0438 \u0441\u0440\u043E\u043A\u0438 \u0433\u043E\u0434\u043D\u043E\u0441\u0442\u0438 \u0432\u043C\u0435\u0441\u0442\u0435 \u043D\u0435 \u0432\u0435\u0434\u0443\u0442\u0441\u044F");
      if (inp.barcode.value.trim()) b.barcodes = [inp.barcode.value.trim()];
      if (inp.packName.value.trim() || inp.packFactor.value.trim()) { if (!inp.packName.value.trim() || !normQty(inp.packFactor.value)) throw new Error("\u0414\u043B\u044F \u0443\u043F\u0430\u043A\u043E\u0432\u043A\u0438 \u043D\u0443\u0436\u043D\u044B \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u0438 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E"); b.packs = [{ name: inp.packName.value.trim(), factor: normQty(inp.packFactor.value) }]; }
      await post("/api/core/v1/items", b); toast("\u0422\u043E\u0432\u0430\u0440 \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D"); route(); }) : null;
  return [create ? [h("h2", {}, "\u041D\u043E\u0432\u044B\u0439 \u0442\u043E\u0432\u0430\u0440"), create] : null, h("div", { class: "card" }, field("\u041F\u043E\u0438\u0441\u043A", filter), h("div", { style: "margin-top:10px" }, tbl)), recipeBox];
}
async function catWarehouses() {
  const [list, comps, locs] = await Promise.all([warehouses(true), load("companies", "/api/core/v1/companies", true), load("locations", "/api/core/v1/locations", true)]);
  const inp = { name: h("input", { required: true }), kind: h("select", {}, Object.entries(WH_KIND).filter(([k]) => k !== "transit").map(([k, v]) => h("option", { value: k }, v))),
    company: h("select", {}, comps.map((c) => h("option", { value: c.id }, c.name))), location: h("select", {}, h("option", { value: "" }, "\u0411\u0435\u0437 \u0442\u043E\u0447\u043A\u0438"), locs.map((l) => h("option", { value: l.id }, l.name + " \xB7 " + l.company))),
    sales: h("input", { type: "checkbox" }) };
  const create = can("manager") ? (comps.length ? form([field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", inp.name), field("\u0412\u0438\u0434", inp.kind), field("\u042E\u0440\u043B\u0438\u0446\u043E", inp.company), field("\u0422\u043E\u0447\u043A\u0430", inp.location), h("label", { class: "check" }, inp.sales, "\u0421 \u044D\u0442\u043E\u0433\u043E \u0441\u043A\u043B\u0430\u0434\u0430 \u0441\u043F\u0438\u0441\u044B\u0432\u0430\u044E\u0442\u0441\u044F \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u043A\u0430\u0441\u0441\u044B \u0442\u043E\u0447\u043A\u0438")],
    "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0441\u043A\u043B\u0430\u0434", async () => { await post("/api/wh/v1/warehouses", { name: inp.name.value.trim(), kind: inp.kind.value, company_id: inp.company.value, location_id: inp.location.value || undefined, sales_default: inp.sales.checked }); cache.wh = null; toast("\u0421\u043A\u043B\u0430\u0434 \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D"); route(); })
    : h("div", { class: "msg warn" }, "\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0434\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u044E\u0440\u043B\u0438\u0446\u043E \u043D\u0430 \u0432\u043A\u043B\u0430\u0434\u043A\u0435 \xAB\u0422\u043E\u0447\u043A\u0438 \u0438 \u044E\u0440\u043B\u0438\u0446\u0430\xBB.")) : null;
  return [create ? [h("h2", {}, "\u041D\u043E\u0432\u044B\u0439 \u0441\u043A\u043B\u0430\u0434"), create] : null, h("div", { class: "card" }, list.length ? h("div", { class: "tw" }, h("table", {}, h("tr", {}, h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", {}, "\u0412\u0438\u0434"), h("th", {}, "\u0422\u043E\u0447\u043A\u0430"), h("th", {}, "\u042E\u0440\u043B\u0438\u0446\u043E")),
    list.map((w) => h("tr", {}, h("td", {}, w.name, w.sales_default ? h("div", { class: "muted small" }, "\u0441\u043A\u043B\u0430\u0434 \u043F\u0440\u043E\u0434\u0430\u0436") : null), h("td", {}, WH_KIND[w.kind] || w.kind), h("td", {}, w.location || "\u2014"), h("td", {}, w.company))))) : h("div", { class: "empty" }, "\u0421\u043A\u043B\u0430\u0434\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))];
}
async function catPartners() {
  const list = await load("partners", "/api/core/v1/partners", true);
  const inp = { name: h("input", { required: true }), voen: h("input", { inputmode: "numeric" }), kind: h("select", {}, [["supplier", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A"], ["customer", "\u041F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044C"], ["both", "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A \u0438 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044C"]].map(([v, t]) => h("option", { value: v }, t))) };
  const create = can("manager") ? form([field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", inp.name), field("V\xD6EN", inp.voen), field("\u0412\u0438\u0434", inp.kind)], "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C", async () => { await post("/api/core/v1/partners", { name: inp.name.value.trim(), voen: inp.voen.value.trim() || undefined, kind: inp.kind.value }); toast("\u0414\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u043E"); route(); }) : null;
  return [create, h("div", { class: "card" }, list.length ? h("table", {}, h("tr", {}, h("th", {}, "\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435"), h("th", {}, "V\xD6EN")), list.map((p) => h("tr", {}, h("td", {}, p.name), h("td", {}, p.voen || "")))) : h("div", { class: "empty" }, "\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))];
}
async function catReasons() {
  const list = await load("reasons", "/api/wh/v1/reasons", true);
  const inp = { code: h("input", { required: true, placeholder: "foam" }), name: h("input", { required: true, placeholder: "\u041F\u0435\u043D\u0430 \u043F\u0440\u0438 \u043D\u0430\u043B\u0438\u0432\u0435" }) };
  const create = can("manager") ? form([field("\u041A\u043E\u0434", inp.code), field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", inp.name)], "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C", async () => { await post("/api/wh/v1/reasons", { code: inp.code.value.trim(), name: inp.name.value.trim() }); toast("\u0414\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u043E"); route(); }) : null;
  return [create, h("div", { class: "card" }, list.length ? h("table", {}, h("tr", {}, h("th", {}, "\u041F\u0440\u0438\u0447\u0438\u043D\u0430"), h("th", {}, "\u041A\u043E\u0434")), list.map((r) => h("tr", {}, h("td", {}, r.name), h("td", { class: "muted" }, r.code)))) : h("div", { class: "empty" }, "\u041F\u0440\u0438\u0447\u0438\u043D \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"))];
}
async function catMinMax() {
  const whs = await warehouses();
  const sel = whSelect(whs, sessionStorage.getItem("wh") || "", { all: "\u0412\u0441\u0435 \u0441\u043A\u043B\u0430\u0434\u044B" });
  const box = h("div", {});
  async function draw() { const rows = await get("/api/wh/v1/stock-rules" + (sel.value ? "?warehouse_id=" + sel.value : ""));
    box.replaceChildren(rows.length ? h("table", {}, h("tr", {}, h("th", {}, "\u0422\u043E\u0432\u0430\u0440"), h("th", {}, "\u0421\u043A\u043B\u0430\u0434"), h("th", { class: "n" }, "\u041C\u0438\u043D\u0438\u043C\u0443\u043C"), h("th", { class: "n" }, "\u041C\u0430\u043A\u0441\u0438\u043C\u0443\u043C")),
      rows.map((r) => h("tr", {}, h("td", {}, r.name, h("div", { class: "muted small" }, r.code)), h("td", {}, r.warehouse), h("td", { class: "n" }, qty(r.min_qty)), h("td", { class: "n" }, qty(r.max_qty))))) : h("div", { class: "empty" }, "\u041C\u0438\u043D\u0438\u043C\u0443\u043C\u044B \u043D\u0435 \u0437\u0430\u0434\u0430\u043D\u044B")); }
  sel.addEventListener("change", () => guard(null, draw)); await draw();
  let chosen = null; const label = h("div", { class: "muted small" }, "\u0422\u043E\u0432\u0430\u0440 \u043D\u0435 \u0432\u044B\u0431\u0440\u0430\u043D");
  const wh2 = whSelect(whs, sessionStorage.getItem("wh") || "", { required: true }); const min = h("input", { inputmode: "decimal" }), max = h("input", { inputmode: "decimal" });
  const create = can("manager") ? form([h("div", { style: "flex:1 1 260px" }, h("label", {}, "\u0422\u043E\u0432\u0430\u0440"), itemPicker((it) => { chosen = it; label.replaceChildren(it.name + " \xB7 " + it.code); }), label), field("\u0421\u043A\u043B\u0430\u0434", wh2), field("\u041C\u0438\u043D\u0438\u043C\u0443\u043C", min), field("\u041C\u0430\u043A\u0441\u0438\u043C\u0443\u043C", max)],
    "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C", async () => { if (!chosen) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0442\u043E\u0432\u0430\u0440"); if (!wh2.value) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043A\u043B\u0430\u0434");
      await put("/api/wh/v1/stock-rules", { warehouse_id: wh2.value, item_id: chosen.id, min_qty: normQty(min.value) || null, max_qty: normQty(max.value) || null }); toast("\u0421\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u043E"); await draw(); }) : null;
  return [create, h("div", { class: "card" }, field("\u0421\u043A\u043B\u0430\u0434", sel), h("div", { style: "margin-top:10px", class: "tw" }, box))];
}
async function catLocations() {
  const [comps, locs] = await Promise.all([load("companies", "/api/core/v1/companies", true), load("locations", "/api/core/v1/locations", true)]);
  const c = { name: h("input", { required: true }), voen: h("input", { inputmode: "numeric" }) };
  const l = { code: h("input", { required: true, placeholder: "narimanov" }), name: h("input", { required: true }), company: h("select", {}, comps.map((x) => h("option", { value: x.id }, x.name))) };
  return [
    can("owner") ? [h("h2", {}, "\u041D\u043E\u0432\u043E\u0435 \u044E\u0440\u043B\u0438\u0446\u043E"), form([field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", c.name), field("V\xD6EN", c.voen)], "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u044E\u0440\u043B\u0438\u0446\u043E", async () => { await post("/api/core/v1/companies", { name: c.name.value.trim(), voen: c.voen.value.trim() || undefined }); toast("\u0414\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u043E"); route(); })] : null,
    can("manager") && comps.length ? [h("h2", {}, "\u041D\u043E\u0432\u0430\u044F \u0442\u043E\u0447\u043A\u0430"), form([field("\u041A\u043E\u0434 (\u0435\u0433\u043E \u043F\u0435\u0440\u0435\u0434\u0430\u0451\u0442 \u043A\u0430\u0441\u0441\u0430)", l.code), field("\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", l.name), field("\u042E\u0440\u043B\u0438\u0446\u043E", l.company)], "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0442\u043E\u0447\u043A\u0443", async () => { await post("/api/core/v1/locations", { code: l.code.value.trim(), name: l.name.value.trim(), company_id: l.company.value }); toast("\u0414\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u043E"); route(); })] : null,
    h("div", { class: "card" }, h("h2", { style: "margin-top:0" }, "\u042E\u0440\u043B\u0438\u0446\u0430"), comps.length ? h("table", {}, comps.map((x) => h("tr", {}, h("td", {}, x.name), h("td", { class: "muted" }, x.voen || ""), h("td", { class: "small muted" }, x.closed_until ? "\u043F\u0435\u0440\u0438\u043E\u0434 \u0437\u0430\u043A\u0440\u044B\u0442 \u043F\u043E " + date(x.closed_until) : "")))) : h("div", { class: "empty" }, "\u042E\u0440\u043B\u0438\u0446 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442"),
      h("h2", {}, "\u0422\u043E\u0447\u043A\u0438"), locs.length ? h("table", {}, h("tr", {}, h("th", {}, "\u0422\u043E\u0447\u043A\u0430"), h("th", {}, "\u041A\u043E\u0434"), h("th", {}, "\u042E\u0440\u043B\u0438\u0446\u043E")), locs.map((x) => h("tr", {}, h("td", {}, x.name), h("td", { class: "muted" }, x.code), h("td", {}, x.company)))) : h("div", { class: "empty" }, "\u0422\u043E\u0447\u0435\u043A \u043F\u043E\u043A\u0430 \u043D\u0435\u0442")),
  ];
}

// ---------- \u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u0438\u0437 Excel ----------
async function importView() {
  const whs = await warehouses();
  const fileIn = h("input", { type: "file", accept: ".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" });
  const sheet = h("select", {}, h("option", { value: "items" }, "\u0422\u043E\u0432\u0430\u0440\u044B"), h("option", { value: "recipes" }, "\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B"), h("option", { value: "stock" }, "\u041E\u0441\u0442\u0430\u0442\u043A\u0438"));
  const wh = whSelect(whs, sessionStorage.getItem("wh") || "", { all: "\u041D\u0435 \u043D\u0443\u0436\u0435\u043D (\u0431\u0435\u0437 \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432)" });
  const date_ = h("input", { type: "date", value: today() });
  const again = h("input", { type: "checkbox" });
  const out = h("div", {});
  let checked = null;
  async function body() {
    const f = fileIn.files[0]; if (!f) throw new Error("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0444\u0430\u0439\u043B");
    if (f.size > 700_000) throw new Error("\u0424\u0430\u0439\u043B \u0431\u043E\u043B\u044C\u0448\u0435 700 \u041A\u0411. \u0420\u0430\u0437\u0431\u0435\u0439\u0442\u0435 \u0435\u0433\u043E \u043D\u0430 \u0447\u0430\u0441\u0442\u0438.");
    const buf = new Uint8Array(await f.arrayBuffer()); let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const b = { file: btoa(bin), file_name: f.name, add_to_existing: again.checked, doc_date: date_.value === today() ? undefined : date_.value };
    if (wh.value) b.warehouse_id = wh.value; if (/\\.csv$/i.test(f.name)) b.sheet = sheet.value;
    return b;
  }
  const summary = (s) => h("div", { class: "kpi" }, [["\u041D\u043E\u0432\u044B\u0445 \u0442\u043E\u0432\u0430\u0440\u043E\u0432", s.items_created], ["\u0423\u0436\u0435 \u0431\u044B\u043B\u0438", s.items_skipped], ["\u0422\u0435\u0445. \u043A\u0430\u0440\u0442", s.recipes], ["\u0421\u0442\u0440\u043E\u043A \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432", s.stock_lines]].map(([t, v]) => h("div", {}, h("span", { class: "muted small" }, t), h("b", {}, v))));
  const doBtn = h("button", { class: "b p", disabled: true, onclick: (e) => guard(e.target, async () => {
    const r = await post("/api/core/v1/import", checked); out.replaceChildren(h("div", { class: "msg ok" }, "\u0417\u0430\u0433\u0440\u0443\u0436\u0435\u043D\u043E."), summary(r.summary)); doBtn.disabled = true; for (const k in cache) delete cache[k]; toast("\u0417\u0430\u0433\u0440\u0443\u0436\u0435\u043D\u043E"); }) }, "\u0417\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044C");
  const checkBtn = h("button", { class: "b", onclick: (e) => guard(e.target, async () => {
    out.replaceChildren(); doBtn.disabled = true; checked = null;
    const b = await body(); const r = await post("/api/core/v1/import", { ...b, dry_run: true });
    checked = b; doBtn.disabled = false; out.replaceChildren(h("div", { class: "msg ok" }, "\u041E\u0448\u0438\u0431\u043E\u043A \u043D\u0435\u0442. \u0412\u043E\u0442 \u0447\u0442\u043E \u0431\u0443\u0434\u0435\u0442 \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D\u043E:"), summary(r.summary));
  }) }, "\u041F\u0440\u043E\u0432\u0435\u0440\u0438\u0442\u044C \u0444\u0430\u0439\u043B");
  fileIn.addEventListener("change", () => { doBtn.disabled = true; checked = null; out.replaceChildren(); });
  return [ph("\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u0438\u0437 Excel"), h("div", { class: "card" },
    h("p", { class: "small" }, "\u0412 \u043E\u0434\u043D\u043E\u043C \u0444\u0430\u0439\u043B\u0435 \u043C\u043E\u0433\u0443\u0442 \u0431\u044B\u0442\u044C \u043B\u0438\u0441\u0442\u044B \xAB\u0422\u043E\u0432\u0430\u0440\u044B\xBB, \xAB\u0422\u0435\u0445. \u043A\u0430\u0440\u0442\u044B\xBB \u0438 \xAB\u041E\u0441\u0442\u0430\u0442\u043A\u0438\xBB. \u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0444\u0430\u0439\u043B \u043F\u0440\u043E\u0432\u0435\u0440\u044F\u0435\u0442\u0441\u044F \u0446\u0435\u043B\u0438\u043A\u043E\u043C: \u0435\u0441\u043B\u0438 \u0432 \u043A\u0430\u043A\u043E\u0439-\u0442\u043E \u0441\u0442\u0440\u043E\u043A\u0435 \u043E\u0448\u0438\u0431\u043A\u0430, \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0441\u043E\u0445\u0440\u0430\u043D\u044F\u0435\u0442\u0441\u044F, \u0430 \u043F\u0440\u043E\u0433\u0440\u0430\u043C\u043C\u0430 \u043F\u043E\u043A\u0430\u0436\u0435\u0442 \u043B\u0438\u0441\u0442 \u0438 \u043D\u043E\u043C\u0435\u0440 \u0441\u0442\u0440\u043E\u043A\u0438."),
    h("div", { class: "actions", style: "margin-top:0" }, h("button", { class: "b s", onclick: (e) => guard(e.target, () => download("/api/core/v1/import/template")) }, "\u0421\u043A\u0430\u0447\u0430\u0442\u044C \u0448\u0430\u0431\u043B\u043E\u043D \u0441 \u043F\u0440\u0438\u043C\u0435\u0440\u0430\u043C\u0438")),
    h("div", { class: "row", style: "margin-top:12px" }, field("\u0424\u0430\u0439\u043B Excel \u0438\u043B\u0438 CSV", fileIn), field("\u041B\u0438\u0441\u0442 \u0434\u043B\u044F CSV", sheet), field("\u0421\u043A\u043B\u0430\u0434 \u0434\u043B\u044F \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432", wh), field("\u0414\u0430\u0442\u0430 \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u0432", date_)),
    h("label", { class: "check" }, again, "\u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u043D\u0430 \u044D\u0442\u043E\u0442 \u0441\u043A\u043B\u0430\u0434 \u0443\u0436\u0435 \u0432\u0432\u043E\u0434\u0438\u043B\u0438\u0441\u044C, \u0434\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0435\u0449\u0451"),
    h("div", { class: "actions" }, checkBtn, doBtn), out)];
}

// ---------- \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438 ----------
async function usersView() {
  const [list, hold] = await Promise.all([get("/api/core/v1/users"), get("/api/wh/v1/issues/holders").catch(() => [])]);
  const onHand = (id) => hold.filter((x) => x.user_id === id).reduce((a, x) => a + x.units, 0);
  const name = h("input", { required: true }), role = h("select", {}, ["cashier", "storekeeper", "manager", "device", "owner"].map((r) => h("option", { value: r }, ROLE[r])));
  const out = h("div", {});
  const create = form([field("\u0418\u043C\u044F", name), field("\u0420\u043E\u043B\u044C", role)], "\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0438 \u043F\u043E\u043B\u0443\u0447\u0438\u0442\u044C \u0442\u043E\u043A\u0435\u043D", async () => {
    const r = await post("/api/core/v1/users", { name: name.value.trim(), role: role.value });
    const tok = h("input", { value: r.token, readonly: true });
    out.replaceChildren(h("div", { class: "msg warn" }, "\u0422\u043E\u043A\u0435\u043D \u043F\u043E\u043A\u0430\u0437\u044B\u0432\u0430\u0435\u0442\u0441\u044F \u043E\u0434\u0438\u043D \u0440\u0430\u0437. \u041F\u0435\u0440\u0435\u0434\u0430\u0439\u0442\u0435 \u0435\u0433\u043E \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0443 \u043B\u0438\u0447\u043D\u043E, \u043E\u043D \u043D\u0443\u0436\u0435\u043D \u0434\u043B\u044F \u0432\u0445\u043E\u0434\u0430.", h("div", { class: "row", style: "margin-top:8px" }, h("div", { style: "flex:1" }, tok),
      h("button", { class: "b s", type: "button", onclick: async () => { try { await navigator.clipboard.writeText(r.token); toast("\u0421\u043A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u043D\u043E"); } catch { tok.select(); } } }, "\u041A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C"))));
    name.value = ""; cache.users = null; listBox.replaceChildren(table(await get("/api/core/v1/users")));
  });
  const table = (rows) => h("table", {}, h("tr", {}, h("th", {}, "\u0418\u043C\u044F"), h("th", {}, "\u0422\u0435\u0445\u043D\u0438\u043A\u0430 \u043D\u0430 \u0440\u0443\u043A\u0430\u0445"), h("th", {}, "\u0420\u043E\u043B\u044C")), rows.map((u) => h("tr", {}, h("td", {}, u.name, u.id === ME.user_id ? h("span", { class: "muted small" }, " (\u0432\u044B)") : null),
    h("td", {}, onHand(u.id) ? h("a", { href: "#issues/user/" + u.id }, onHand(u.id) + " \u0435\u0434.") : "\u2014"), h("td", {}, ROLE[u.role] || u.role))));
  const listBox = h("div", {}, table(list));
  return [ph("\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438"), h("p", { class: "muted small" }, "\u041A\u0430\u0441\u0441\u0438\u0440 \u0432\u0438\u0434\u0438\u0442 \u043E\u0441\u0442\u0430\u0442\u043A\u0438 \u0438 \u043F\u0440\u0438\u043D\u0438\u043C\u0430\u0435\u0442 \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u044F, \u043A\u043B\u0430\u0434\u043E\u0432\u0449\u0438\u043A \u0432\u0435\u0434\u0451\u0442 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044B \u0438 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438, \u0443\u043F\u0440\u0430\u0432\u043B\u044F\u044E\u0449\u0438\u0439 \u043F\u0440\u043E\u0432\u043E\u0434\u0438\u0442 \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u044F \u0438 \u0432\u0438\u0434\u0438\u0442 \u043C\u0430\u0440\u0436\u0443. \u041F\u0440\u0430\u0432\u0430 \u043F\u0440\u043E\u0432\u0435\u0440\u044F\u0435\u0442 \u0441\u0435\u0440\u0432\u0435\u0440."),
    create, out, h("div", { class: "card" }, listBox)];
}

render();
</script>
</body>
</html>
`;

// src/http.ts
var appHtml = app_default;
var routes = [];
var r = (m, path, h, status) => routes.push([m, new RegExp("^" + path.replace(/:[a-z_]+/g, "([^/]+)") + "$"), h, status]);
r("POST", "/api/core/v1/users", ({ sql, ctx, body }) => createUser(sql, ctx, body), 201);
r("POST", "/api/core/v1/companies", ({ sql, ctx, body }) => createCompany(sql, ctx, body), 201);
r("PUT", "/api/core/v1/companies/:id/closed-until", ({ sql, ctx, body, p }) => closePeriod(sql, ctx, p[0], body));
r("POST", "/api/core/v1/locations", ({ sql, ctx, body }) => createLocation(sql, ctx, body), 201);
r("POST", "/api/core/v1/partners", ({ sql, ctx, body }) => createPartner(sql, ctx, body), 201);
r("POST", "/api/core/v1/items", ({ sql, ctx, body }) => createItem(sql, ctx, body), 201);
r("PUT", "/api/core/v1/settings/:key", ({ sql, ctx, body, p }) => putSetting(sql, ctx, p[0], body?.value));
r("POST", "/api/core/v1/webhooks", ({ sql, ctx, body }) => createWebhook(sql, ctx, body), 201);
var W = "/api/wh/v1";
r("POST", `${W}/warehouses`, ({ sql, ctx, body }) => createWarehouse(sql, ctx, body), 201);
r("POST", `${W}/reasons`, ({ sql, ctx, body }) => createReason(sql, ctx, body), 201);
r("PUT", `${W}/stock-rules`, ({ sql, ctx, body }) => putStockRule(sql, ctx, body));
r("PUT", `${W}/recipes/:item`, ({ sql, ctx, body, p }) => putRecipe(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/sales`, ({ sql, ctx, body }) => recordSale(sql, ctx, body), 201);
r("POST", `${W}/sales/:source/:ext/returns`, ({ sql, ctx, body, p }) => returnSale(sql, ctx, p[0], decodeURIComponent(p[1]), body), 201);
r("POST", `${W}/sales/:source/:ext/post`, ({ sql, ctx, p }) => postHeldSale(sql, ctx, p[0], decodeURIComponent(p[1])));
r("DELETE", `${W}/sales/:source/:ext`, ({ sql, ctx, p }) => cancelSale(sql, ctx, p[0], decodeURIComponent(p[1])));
r("GET", `${W}/stock`, ({ sql, ctx, q }) => getStock(sql, ctx, q));
r("GET", `${W}/barcodes/:code`, ({ sql, ctx, p }) => lookupBarcode(sql, ctx, decodeURIComponent(p[0])));
r("POST", `${W}/docs`, ({ sql, ctx, body }) => createDraft(sql, ctx, body), 201);
r("POST", `${W}/docs/:id/post`, ({ sql, ctx, p }) => postDoc(sql, ctx, p[0]));
r("POST", `${W}/docs/:id/cancel`, ({ sql, ctx, p }) => cancelDoc(sql, ctx, p[0]));
r("POST", `${W}/transfers/:id/receive`, ({ sql, ctx, body, p }) => receiveTransfer(sql, ctx, p[0], body?.lines), 201);
r("POST", `${W}/counts`, ({ sql, ctx, body }) => startCount(sql, ctx, body), 201);
r("PUT", `${W}/counts/:id/lines`, ({ sql, ctx, body, p }) => putCountLines(sql, ctx, p[0], body?.lines));
r("GET", `${W}/counts/:id`, ({ sql, ctx, p }) => getCount(sql, ctx, p[0]));
r("POST", `${W}/counts/:id/complete`, ({ sql, ctx, p }) => completeCount(sql, ctx, p[0]));
r("GET", `${W}/reports/:name`, async ({ sql, ctx, p, q }) => {
  const name = p[0];
  const fn = name === "turnover" ? turnover : REPORTS[name];
  if (!fn)
    throw new HttpError(404, "not_found", "\u041D\u0435\u0442 \u0442\u0430\u043A\u043E\u0433\u043E \u043E\u0442\u0447\u0451\u0442\u0430");
  const rows = await fn(sql, ctx, q);
  const format = q.get("format") ?? "json";
  if (format === "json")
    return rows;
  if (format !== "xlsx" && format !== "csv")
    throw new HttpError(400, "bad_format", "format: json, xlsx \u0438\u043B\u0438 csv");
  return exportRows(name, rows, format);
});
r("GET", "/api/core/v1/me", ({ sql, ctx }) => me(sql, ctx));
r("GET", "/api/core/v1/companies", ({ sql, ctx }) => companies(sql, ctx));
r("GET", "/api/core/v1/locations", ({ sql, ctx }) => locations(sql, ctx));
r("GET", "/api/core/v1/partners", ({ sql, ctx }) => partners(sql, ctx));
r("GET", "/api/core/v1/users", ({ sql, ctx }) => users(sql, ctx));
r("GET", "/api/core/v1/items", ({ sql, ctx, q }) => items(sql, ctx, q));
r("GET", "/api/core/v1/items/:id/recipe", ({ sql, ctx, p }) => recipe(sql, ctx, p[0]));
r("GET", `${W}/warehouses`, ({ sql, ctx }) => warehouses(sql, ctx));
r("GET", `${W}/reasons`, ({ sql, ctx }) => reasons(sql, ctx));
r("GET", `${W}/stock-rules`, ({ sql, ctx, q }) => stockRules(sql, ctx, q));
r("GET", `${W}/docs`, ({ sql, ctx, q }) => docList(sql, ctx, q));
r("GET", `${W}/docs/:id`, ({ sql, ctx, p }) => docGet(sql, ctx, p[0]));
r("GET", `${W}/counts`, ({ sql, ctx, q }) => countList(sql, ctx, q));
r("GET", `${W}/reports-meta`, async () => ({ titles: TITLES, money: [...MONEY] }));
r("GET", "/api/core/v1/items/:id", ({ sql, ctx, p }) => itemDetail(sql, ctx, p[0]));
r("PATCH", "/api/core/v1/items/:id", ({ sql, ctx, body, p }) => updateItem(sql, ctx, p[0], body));
r("GET", `${W}/dashboard`, ({ sql, ctx, q }) => dashboard(sql, ctx, q));
r("POST", `${W}/purchase-orders`, ({ sql, ctx, body }) => createOrder(sql, ctx, body), 201);
r("GET", `${W}/purchase-orders`, ({ sql, ctx, q }) => listOrders(sql, ctx, q));
r("GET", `${W}/purchase-orders/:id`, ({ sql, ctx, p }) => getOrder(sql, ctx, p[0]));
r("POST", `${W}/purchase-orders/:id/receive`, ({ sql, ctx, body, p }) => receiveOrder(sql, ctx, p[0], body), 201);
r("POST", `${W}/purchase-orders/:id/close`, ({ sql, ctx, p }) => setOrderStatus(sql, ctx, p[0], "closed"));
r("POST", `${W}/purchase-orders/:id/cancel`, ({ sql, ctx, p }) => setOrderStatus(sql, ctx, p[0], "cancelled"));
r("GET", "/api/core/v1/partner-balances", ({ sql, ctx }) => partnerBalances(sql, ctx));
r("GET", "/api/core/v1/partners/:id/ledger", ({ sql, ctx, p }) => partnerLedger(sql, ctx, p[0]));
r("POST", "/api/core/v1/payments", ({ sql, ctx, body }) => createPayment(sql, ctx, body), 201);
r("POST", "/api/core/v1/payments/:id/cancel", ({ sql, ctx, p }) => cancelPayment(sql, ctx, p[0]));
r("GET", `${W}/moves`, async ({ sql, ctx, q }) => {
  const rows = await moves(sql, ctx, q);
  const f = q.get("format") ?? "json";
  if (f === "json")
    return rows;
  if (f !== "xlsx" && f !== "csv")
    throw new HttpError(400, "bad_format", "format: json, xlsx \u0438\u043B\u0438 csv");
  const RU = {
    receipt: "\u041F\u0440\u0438\u0451\u043C\u043A\u0430",
    write_off: "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435",
    transfer: "\u041F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u0435",
    transfer_receive: "\u041F\u0440\u0438\u0451\u043C \u043F\u0435\u0440\u0435\u043C\u0435\u0449\u0435\u043D\u0438\u044F",
    return_to_supplier: "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443",
    surplus: "\u0418\u0437\u043B\u0438\u0448\u043A\u0438",
    opening: "\u041D\u0430\u0447\u0430\u043B\u044C\u043D\u044B\u0435 \u043E\u0441\u0442\u0430\u0442\u043A\u0438",
    sale: "\u041F\u0440\u043E\u0434\u0430\u0436\u0430",
    sale_return: "\u0412\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F",
    count_adjust: "\u0418\u0442\u043E\u0433 \u0438\u043D\u0432\u0435\u043D\u0442\u0430\u0440\u0438\u0437\u0430\u0446\u0438\u0438",
    posted: "\u043F\u0440\u043E\u0432\u0435\u0434\u0451\u043D",
    cancelled: "\u043E\u0442\u043C\u0435\u043D\u0451\u043D",
    draft: "\u0447\u0435\u0440\u043D\u043E\u0432\u0438\u043A",
    held: "\u043E\u0442\u043B\u043E\u0436\u0435\u043D"
  };
  return exportRows("moves", rows.map(({ move_id, doc_id, item_id, ...r }) => ({ ...r, doc_type: RU[r.doc_type] ?? r.doc_type, doc_status: RU[r.doc_status] ?? r.doc_status, reversal: r.reversal ? "\u0434\u0430" : "" })), f);
});
r("GET", `${W}/units`, ({ sql, ctx, q }) => listUnits(sql, ctx, q));
r("GET", `${W}/units/:id`, ({ sql, ctx, p }) => getUnit(sql, ctx, decodeURIComponent(p[0])));
r("PATCH", `${W}/units/:id`, ({ sql, ctx, body, p }) => updateUnit(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/units/:id/condition`, ({ sql, ctx, body, p }) => changeCondition(sql, ctx, decodeURIComponent(p[0]), body));
r("POST", `${W}/units/:id/write-off`, ({ sql, ctx, body, p }) => writeOffUnit(sql, ctx, decodeURIComponent(p[0]), body), 201);
r("GET", `${W}/units/:id/events/:ev/photo`, ({ sql, ctx, p }) => eventPhoto(sql, ctx, decodeURIComponent(p[0]), p[1]));
r("POST", `${W}/units/:id/meter`, ({ sql, ctx, body, p }) => setMeter(sql, ctx, decodeURIComponent(p[0]), body));
r("GET", "/api/core/v1/staff", ({ sql, ctx }) => staff(sql, ctx));
r("GET", `${W}/repairs`, ({ sql, ctx, q }) => listRepairs(sql, ctx, q));
r("GET", `${W}/repairs/stats`, ({ sql, ctx, q }) => repairStats(sql, ctx, q));
r("POST", `${W}/repairs`, ({ sql, ctx, body }) => createRepair(sql, ctx, body), 201);
r("GET", `${W}/repairs/:id`, ({ sql, ctx, p }) => getRepair(sql, ctx, p[0]));
r("PATCH", `${W}/repairs/:id`, ({ sql, ctx, body, p }) => updateRepair(sql, ctx, p[0], body));
r("POST", `${W}/repairs/:id/start`, ({ sql, ctx, body, p }) => startRepair(sql, ctx, p[0], body));
r("POST", `${W}/repairs/:id/parts`, ({ sql, ctx, body, p }) => addParts(sql, ctx, p[0], body), 201);
r("POST", `${W}/repairs/:id/finish`, ({ sql, ctx, body, p }) => finishRepair(sql, ctx, p[0], body));
r("POST", `${W}/repairs/:id/cancel`, ({ sql, ctx, body, p }) => cancelRepair(sql, ctx, p[0], body));
r("GET", `${W}/maintenance/plans`, ({ sql, ctx, q }) => listPlans(sql, ctx, q));
r("POST", `${W}/maintenance/plans`, ({ sql, ctx, body }) => createPlan(sql, ctx, body), 201);
r("PATCH", `${W}/maintenance/plans/:id`, ({ sql, ctx, body, p }) => updatePlan(sql, ctx, p[0], body));
r("GET", `${W}/maintenance/due`, ({ sql, ctx, q }) => maintenanceDue(sql, ctx, q));
r("GET", `${W}/sites`, ({ sql, ctx, q }) => listSites(sql, ctx, q));
r("POST", `${W}/sites`, ({ sql, ctx, body }) => createSite(sql, ctx, body), 201);
r("PATCH", `${W}/sites/:id`, ({ sql, ctx, body, p }) => updateSite(sql, ctx, p[0], body));
r("GET", `${W}/issues`, ({ sql, ctx, q }) => listIssues(sql, ctx, q));
r("GET", `${W}/issues/on-hand`, ({ sql, ctx, q }) => onHand(sql, ctx, q));
r("GET", `${W}/issues/holders`, ({ sql, ctx }) => holders(sql, ctx));
r("POST", `${W}/issues`, ({ sql, ctx, body }) => createIssue(sql, ctx, body), 201);
r("GET", `${W}/issues/:id`, ({ sql, ctx, p }) => getIssue(sql, ctx, p[0]));
r("POST", `${W}/issues/:id/return`, ({ sql, ctx, body, p }) => returnUnits(sql, ctx, p[0], body));
r("POST", `${W}/issues/:id/transfer`, ({ sql, ctx, body, p }) => transferIssue(sql, ctx, p[0], body), 201);
r("POST", `${W}/issues/:id/lost`, ({ sql, ctx, body, p }) => markLost(sql, ctx, p[0], body));
r("POST", `${W}/issues/:id/ack`, ({ sql, ctx, p }) => ackIssue(sql, ctx, p[0]));
r("GET", "/api/core/v1/audit", ({ sql, ctx, q }) => actions(sql, ctx, q));
r("POST", "/api/core/v1/import", ({ sql, ctx, body }) => importFile(sql, ctx, body));
r("GET", "/api/core/v1/import/template", async () => file(importTemplate(), "qr-erp-import.xlsx"));
var XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
var file = (data, name) => new Response(data, { headers: {
  "content-type": typeof data === "string" ? "text/csv; charset=utf-8" : XLSX,
  "content-disposition": `attachment; filename="${name}"`
} });
function exportRows(name, rows, format) {
  const keys = rows.length ? Object.keys(rows[0]).filter((k) => !k.endsWith("_id") || k === "count_id") : [];
  const table = [keys.map((k) => TITLES[k] ?? k)];
  for (const row of rows)
    table.push(keys.map((k) => {
      const v = row[k];
      return MONEY.has(k) && typeof v === "number" ? v / 100 : v;
    }));
  const stamp = new Date().toISOString().slice(0, 10);
  return format === "csv" ? file(writeCsv(table), `${name}-${stamp}.csv`) : file(writeXlsx([{ name, rows: table }]), `${name}-${stamp}.xlsx`);
}
var page = () => new Response(appHtml, { headers: {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
} });
var json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
var buildId = null;
var getBuildId = () => buildId ??= Bun.file(Bun.main).bytes().then((b) => new Bun.CryptoHasher("sha256").update(b).digest("hex").slice(0, 16)).catch(() => "unknown");
function makeHandler(sql) {
  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/health")
      return json(200, { ok: true, build: await getBuildId() });
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/app"))
      return page();
    try {
      const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (!route)
        return json(404, { error: "not_found", message: "\u041D\u0435\u0442 \u0442\u0430\u043A\u043E\u0433\u043E \u043C\u0435\u0442\u043E\u0434\u0430" });
      const ctx = await authenticate(sql, req.headers.get("authorization"));
      let body = undefined;
      if (req.method !== "GET" && req.method !== "DELETE") {
        const text = await req.text();
        if (text.length > 1e6)
          throw new HttpError(413, "too_large", "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
        try {
          body = text ? JSON.parse(text) : {};
        } catch {
          throw new HttpError(400, "bad_json", "\u0422\u0435\u043B\u043E \u0437\u0430\u043F\u0440\u043E\u0441\u0430 \u043D\u0435 JSON");
        }
      }
      const p = url.pathname.match(route[1]).slice(1);
      const res = await route[2]({ sql, ctx, body, p, q: url.searchParams });
      return res instanceof Response ? res : json(route[3] ?? 200, res);
    } catch (e) {
      if (e instanceof HttpError)
        return json(e.status, { error: e.code, message: e.message, ...e.details ? { details: e.details } : {} });
      if (e?.errno === "23505" || e?.code === "23505")
        return json(409, { error: "conflict", message: "\u0417\u0430\u043F\u0438\u0441\u044C \u0443\u0436\u0435 \u0435\u0441\u0442\u044C" });
      console.error(e);
      return json(500, { error: "internal", message: "\u0412\u043D\u0443\u0442\u0440\u0435\u043D\u043D\u044F\u044F \u043E\u0448\u0438\u0431\u043A\u0430" });
    }
  };
}

// src/core/webhooks.ts
async function sign(secret, body) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Buffer.from(sig).toString("hex");
}
async function deliverDue(sql, fetchImpl = fetch, limit = 100) {
  const due = await sql`
    select d.outbox_id, d.webhook_id, d.attempts, o.event, o.payload, o.created_at, w.url, w.secret
    from core.outbox_deliveries d
    join core.outbox o on o.id = d.outbox_id
    join core.webhooks w on w.id = d.webhook_id
    where d.delivered_at is null and d.next_attempt_at <= now()
    order by o.created_at limit ${limit}`;
  let delivered = 0;
  for (const d of due) {
    const body = JSON.stringify({ id: d.outbox_id, event: d.event, created_at: d.created_at, data: d.payload });
    let error = null;
    try {
      const res = await fetchImpl(d.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-qr-event-id": d.outbox_id,
          "x-qr-signature": await sign(d.secret, body)
        },
        body,
        signal: AbortSignal.timeout(1e4)
      });
      if (!res.ok)
        error = `HTTP ${res.status}`;
    } catch (e) {
      error = String(e?.message ?? e);
    }
    if (error === null) {
      await sql`update core.outbox_deliveries set delivered_at = now(), attempts = attempts + 1, last_error = null
                where outbox_id = ${d.outbox_id} and webhook_id = ${d.webhook_id}`;
      delivered++;
    } else {
      const wait = Math.min(3600, 2 ** Math.min(d.attempts + 1, 12));
      await sql`update core.outbox_deliveries
                set attempts = attempts + 1, last_error = ${error},
                    next_attempt_at = now() + make_interval(secs => ${wait})
                where outbox_id = ${d.outbox_id} and webhook_id = ${d.webhook_id}`;
    }
  }
  return { attempted: due.length, delivered };
}

// src/selfcheck.ts
async function runSmoke(BASE, TOKEN, log = console.log) {
  BASE = BASE.replace(/\/$/, "");
  const s = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  const W = "/api/wh/v1", C = "/api/core/v1";
  let fails = 0;
  async function call(method, path, body) {
    const r = await fetch(BASE + path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: r.status, data };
  }
  async function ok(method, path, body) {
    const r = await call(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path} \u2192 ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }
  function check(name, got, want) {
    const pass = JSON.stringify(got) === JSON.stringify(want);
    if (!pass)
      fails++;
    log(`${pass ? "OK  " : "FAIL"} ${name}: ${JSON.stringify(got)}${pass ? "" : " \u043E\u0436\u0438\u0434\u0430\u043B\u043E\u0441\u044C " + JSON.stringify(want)}`);
  }
  const stockOf = async (wh, item) => {
    const rows = await ok("GET", `${W}/stock?warehouse_id=${wh}&item=${item}`);
    return rows.length ? { qty: rows[0].qty, cost: Number(rows[0].cost) } : { qty: "0.000", cost: 0 };
  };
  const health = (await call("GET", "/health")).data;
  check("health", health.ok, true);
  log(`     \u0441\u0431\u043E\u0440\u043A\u0430 ${health.build}`);
  check("\u0431\u0435\u0437 \u0442\u043E\u043A\u0435\u043D\u0430 401", (await fetch(BASE + `${W}/stock`)).status, 401);
  const co = await ok("POST", `${C}/companies`, { name: `Smoke ${s}` });
  const loc = await ok("POST", `${C}/locations`, { company_id: co.id, code: `loc-${s}`, name: `\u0422\u043E\u0447\u043A\u0430 ${s}` });
  const wh = await ok("POST", `${W}/warehouses`, { company_id: co.id, location_id: loc.id, name: `\u0421\u043A\u043B\u0430\u0434 ${s}`, kind: "store", sales_default: true });
  const sup = await ok("POST", `${C}/partners`, { name: `\u041F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A ${s}` });
  await ok("POST", `${C}/items`, { code: `keg-${s}`, name: "\u041F\u0438\u0432\u043E \u0440\u0430\u0437\u043B\u0438\u0432\u043D\u043E\u0435", kind: "goods", base_uom: "l", is_alcohol: true });
  await ok("POST", `${C}/items`, { code: `b05-${s}`, name: "\u041F\u0438\u0432\u043E 0,5", kind: "dish", base_uom: "pcs" });
  await ok("PUT", `${W}/recipes/b05-${s}`, { valid_from: "2026-01-01T00:00:00Z", yield_qty: 1, lines: [{ item: `keg-${s}`, qty_net: "0.5", qty_gross: "0.52" }] });
  check("\u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u044F \u043E\u0431 \u043E\u0448\u0438\u0431\u043A\u0430\u0445 \u043F\u043E-\u0440\u0443\u0441\u0441\u043A\u0438", (await call("POST", `${W}/docs`, { type: "write_off" })).data.message, "\u0412 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u0435 \u043D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A");
  const d = await ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh.id, partner_id: sup.id, lines: [{ item: `keg-${s}`, qty: 30, price: 300 }] });
  await ok("POST", `${W}/docs/${d.id}/post`);
  check("\u043F\u0440\u0438\u0451\u043C\u043A\u0430 30 \u043B \u043F\u043E 3 \u043C\u0430\u043D", await stockOf(wh.id, `keg-${s}`), { qty: "30.000", cost: 9000 });
  const sale = { source: "pos", external_id: `S-${s}`, location_id: `loc-${s}`, lines: [{ product_id: `b05-${s}`, qty: 2 }] };
  await ok("POST", `${W}/sales`, sale);
  check("\u043F\u0440\u043E\u0434\u0430\u0436\u0430 2 \xD7 0,5 (1,04 \u043B \u0441 \u043F\u0435\u043D\u043E\u0439)", await stockOf(wh.id, `keg-${s}`), { qty: "28.960", cost: 8688 });
  const again = await call("POST", `${W}/sales`, sale);
  check("\u043F\u043E\u0432\u0442\u043E\u0440 \u0442\u043E\u0433\u043E \u0436\u0435 \u0447\u0435\u043A\u0430 \u043D\u0435 \u0441\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u0442 \u0432\u0442\u043E\u0440\u043E\u0439 \u0440\u0430\u0437", [again.status < 300, await stockOf(wh.id, `keg-${s}`)], [true, { qty: "28.960", cost: 8688 }]);
  check("\u0442\u043E\u0442 \u0436\u0435 \u043D\u043E\u043C\u0435\u0440 \u0447\u0435\u043A\u0430 \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0441\u0442\u0440\u043E\u043A\u0430\u043C\u0438 \u2014 409", (await call("POST", `${W}/sales`, { ...sale, lines: [{ product_id: `b05-${s}`, qty: 3 }] })).status, 409);
  await ok("POST", `${W}/sales/pos/S-${s}/returns`, { external_id: `R-${s}`, lines: [{ product_id: `b05-${s}`, qty: 1 }] });
  check("\u0432\u043E\u0437\u0432\u0440\u0430\u0442 1 \u0448\u0442.", await stockOf(wh.id, `keg-${s}`), { qty: "29.480", cost: 8844 });
  check("\u043E\u0442\u043C\u0435\u043D\u0430 \u0447\u0435\u043A\u0430 \u0441 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u043E\u043C \u2014 409", (await call("DELETE", `${W}/sales/pos/S-${s}`)).status, 409);
  const sale2 = { ...sale, external_id: `S2-${s}` };
  await ok("POST", `${W}/sales`, sale2);
  await ok("DELETE", `${W}/sales/pos/S2-${s}`);
  check("\u043F\u0440\u043E\u0434\u0430\u0436\u0430 \u0438 \u0435\u0451 \u043E\u0442\u043C\u0435\u043D\u0430 \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0430\u044E\u0442 \u043E\u0441\u0442\u0430\u0442\u043E\u043A", await stockOf(wh.id, `keg-${s}`), { qty: "29.480", cost: 8844 });
  const today = new Date().toISOString().slice(0, 10);
  const period = `from=${today}T00:00:00Z&to=${today}T23:59:59Z`;
  check("\u043C\u0430\u0440\u0436\u0430 \u0437\u0430 \u0441\u0435\u0433\u043E\u0434\u043D\u044F", (await ok("GET", `${W}/reports/margin?${period}`)).length > 0, true);
  check("\u043F\u043B\u0430\u043D-\u0444\u0430\u043A\u0442 \u0437\u0430 \u0441\u0435\u0433\u043E\u0434\u043D\u044F", (await ok("GET", `${W}/reports/plan-fact?warehouse_id=${wh.id}&${period}`))[0]?.plan_qty, "0.520");
  const tpl = await fetch(BASE + `${C}/import/template`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const file = Buffer.from(await tpl.arrayBuffer()).toString("base64");
  const dry = await call("POST", `${C}/import`, { file, dry_run: true, warehouse_id: wh.id });
  check("\u043F\u0440\u043E\u0431\u043D\u044B\u0439 \u0438\u043C\u043F\u043E\u0440\u0442 \u0448\u0430\u0431\u043B\u043E\u043D\u0430", [dry.status, dry.data?.dry_run], [200, true]);
  const xl = await fetch(BASE + `${W}/reports/write-offs?${period}&format=xlsx`, { headers: { authorization: `Bearer ${TOKEN}` } });
  check("\u0432\u044B\u0433\u0440\u0443\u0437\u043A\u0430 \u0432 Excel", xl.headers.get("content-type")?.includes("spreadsheetml"), true);
  const pageRes = await fetch(BASE + "/");
  const pageHtml = await pageRes.text();
  check("\u044D\u043A\u0440\u0430\u043D\u044B \u043E\u0442\u043A\u0440\u044B\u0432\u0430\u044E\u0442\u0441\u044F", [pageRes.status, pageHtml.includes("<title>\u0421\u043A\u043B\u0430\u0434 QR ERP</title>")], [200, true]);
  const docsList = (await call("GET", `${W}/docs?warehouse_id=${wh.id}&type=receipt`)).data;
  check("\u0441\u043F\u0438\u0441\u043E\u043A \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u043E\u0432 \u0434\u043B\u044F \u044D\u043A\u0440\u0430\u043D\u0430", Array.isArray(docsList) && docsList.length === 1 && docsList[0].status === "posted", true);
  const po = await ok("POST", `${W}/purchase-orders`, { partner_id: sup.id, warehouse_id: wh.id, lines: [{ item: `keg-${s}`, qty: 10, price: 300 }] });
  const got = await ok("POST", `${W}/purchase-orders/${po.id}/receive`, { lines: [{ item: `keg-${s}`, qty: 4 }] });
  check("\u0437\u0430\u043A\u0430\u0437 \u043F\u043E\u0441\u0442\u0430\u0432\u0449\u0438\u043A\u0443 \u043F\u0440\u0438\u043D\u044F\u0442 \u0447\u0430\u0441\u0442\u0438\u0447\u043D\u043E", [got.state, await stockOf(wh.id, `keg-${s}`)], ["partial", { qty: "33.480", cost: 10044 }]);
  const dash = await ok("GET", `${W}/dashboard?warehouse_id=${wh.id}`);
  check("\u0433\u043B\u0430\u0432\u043D\u0430\u044F \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0430", [dash.days.length, dash.tiles.open_orders], [14, 1]);
  const mv = await ok("GET", `${W}/moves?warehouse_id=${wh.id}&limit=1`);
  check("\u0436\u0443\u0440\u043D\u0430\u043B \u0434\u0432\u0438\u0436\u0435\u043D\u0438\u0439", [mv.length, mv[0]?.doc_type], [1, "receipt"]);
  await ok("POST", "/api/core/v1/items", { code: `tool-${s}`, name: `Smoke \u043F\u0435\u0440\u0444\u043E\u0440\u0430\u0442\u043E\u0440 ${s}`, kind: "goods", base_uom: "pcs", track_units: true });
  const ud = await ok("POST", `${W}/docs`, {
    type: "receipt",
    warehouse_to: wh.id,
    partner_id: sup.id,
    lines: [{ item: `tool-${s}`, qty: 1, price: 250, units: [{ serial_no: `SN-${s}` }] }]
  });
  await ok("POST", `${W}/docs/${ud.id}/post`);
  const [unit] = await ok("GET", `${W}/units?q=SN-${s}`);
  await ok("POST", `${W}/units/${unit.id}/condition`, { condition: "needs_repair", reason: "\u0441\u0430\u043C\u043E\u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0430" });
  const known = await ok("GET", `${W}/reasons`);
  if (!known.length)
    await ok("POST", `${W}/reasons`, { code: "damage", name: "\u041F\u043E\u043B\u043E\u043C\u043A\u0430" });
  const reason = known[0]?.code ?? "damage";
  const wo = await call("POST", `${W}/units/${unit.id}/write-off`, { reason });
  const back = await ok("GET", `${W}/units/${unit.id}`);
  check("\u0435\u0434\u0438\u043D\u0438\u0446\u0430 \u0442\u0435\u0445\u043D\u0438\u043A\u0438: \u043F\u0440\u0438\u0451\u043C\u043A\u0430, \u0440\u0435\u043C\u043E\u043D\u0442, \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u0435", [unit.condition, wo.status, back.condition, back.events.map((e) => e.kind), await stockOf(wh.id, `tool-${s}`)], ["new", 201, "written_off", ["written_off", "condition", "created"], { qty: "0.000", cost: 0 }]);
  const rd = await ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh.id, partner_id: sup.id, lines: [{ item: `tool-${s}`, qty: 1, price: 250, units: [{ serial_no: `SN2-${s}` }] }] });
  await ok("POST", `${W}/docs/${rd.id}/post`);
  const [u2] = await ok("GET", `${W}/units?q=SN2-${s}`);
  const rep = await ok("POST", `${W}/repairs`, { unit: u2.id, problem: "\u0441\u0430\u043C\u043E\u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0430 \u0440\u0435\u043C\u043E\u043D\u0442\u0430" });
  const cond1 = (await ok("GET", `${W}/units/${u2.id}`)).condition;
  await ok("POST", `${W}/repairs/${rep.id}/start`, { performer: "own" });
  await ok("POST", `${W}/repairs/${rep.id}/finish`, { result: "\u043F\u0440\u043E\u0432\u0435\u0440\u0435\u043D\u043E", condition: "used" });
  const plan = await ok("POST", `${W}/maintenance/plans`, { item: `tool-${s}`, name: "Smoke \u0422\u041E", every_days: 1, warn_days: 5 });
  const due = await ok("GET", `${W}/maintenance/due`);
  await ok("PATCH", `${W}/maintenance/plans/${plan.id}`, { active: false });
  check("\u0440\u0435\u043C\u043E\u043D\u0442 \u0438 \u0422\u041E: \u0437\u0430\u044F\u0432\u043A\u0430, \u0437\u0430\u043A\u0440\u044B\u0442\u0438\u0435, \u043A\u043E\u043C\u0443 \u043F\u043E\u0440\u0430 \u043D\u0430 \u0422\u041E", [
    cond1,
    (await ok("GET", `${W}/units/${u2.id}`)).condition,
    (await ok("GET", `${W}/repairs/${rep.id}`)).status,
    due.some((d) => d.unit_id === u2.id && d.plan === "Smoke \u0422\u041E")
  ], ["needs_repair", "used", "done", true]);
  const site = await ok("POST", `${W}/sites`, { name: `Smoke \u043E\u0431\u044A\u0435\u043A\u0442 ${s}` });
  const iss = await ok("POST", `${W}/issues`, { units: [u2.id], site_id: site.id, due_back: "2000-01-01" });
  const heldBy = (await ok("GET", `${W}/units/${u2.id}`)).holder?.site;
  const overdueNow = (await ok("GET", `${W}/issues/on-hand?site_id=${site.id}&overdue=1`)).length;
  const ret = await ok("POST", `${W}/issues/${iss.id}/return`, { lines: [{ unit: u2.id, condition: "used" }] });
  await ok("PATCH", `${W}/sites/${site.id}`, { active: false });
  check("\u0432\u044B\u0434\u0430\u0447\u0430 \u043D\u0430 \u043E\u0431\u044A\u0435\u043A\u0442 \u0438 \u0432\u043E\u0437\u0432\u0440\u0430\u0442", [heldBy, overdueNow, ret.returned, (await ok("GET", `${W}/units/${u2.id}`)).holder, (await ok("GET", `${W}/issues/${iss.id}`)).status], [`Smoke \u043E\u0431\u044A\u0435\u043A\u0442 ${s}`, 1, 1, null, "closed"]);
  return fails;
}

// src/server.ts
var sql = connect();
await migrate(sql);
var bootToken = process.env.ERP_BOOTSTRAP_TOKEN;
if (bootToken) {
  if (await bootstrapIfEmpty(sql, process.env.ERP_TENANT_NAME ?? "QR ERP test", process.env.ERP_OWNER_NAME ?? "\u0412\u043B\u0430\u0434\u0435\u043B\u0435\u0446", bootToken)) {
    console.log("bootstrap: tenant created");
  }
}
var server = Bun.serve({ port: Number(process.env.PORT ?? 3000), maxRequestBodySize: 1e6, fetch: makeHandler(sql) });
console.log(`QR ERP listening on ${server.port}`);
if (process.env.SELF_CHECK === "1" && bootToken) {
  runSmoke(`http://127.0.0.1:${server.port}`, bootToken, (l) => console.log(`self-check ${l}`)).then((f) => console.log(`self-check \u0418\u0422\u041E\u0413: ${f ? f + " \u043F\u0440\u043E\u0432\u0435\u0440\u043E\u043A \u043D\u0435 \u043F\u0440\u043E\u0448\u043B\u0438" : "\u0432\u0441\u0435 \u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0438 \u043F\u0440\u043E\u0448\u043B\u0438"}`)).catch((e) => console.log(`self-check \u0418\u0422\u041E\u0413: \u043E\u0448\u0438\u0431\u043A\u0430 ${String(e?.message ?? e)}`));
}
var busy = false;
setInterval(async () => {
  if (busy)
    return;
  busy = true;
  try {
    await deliverDue(sql);
  } catch (e) {
    console.error("webhooks", e);
  } finally {
    busy = false;
  }
}, 2000);
