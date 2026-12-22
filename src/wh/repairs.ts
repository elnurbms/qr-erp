// Ремонт и плановое обслуживание (ТО) техники.
// Заявка ведёт единицу по состояниям: требует ремонта → в ремонте → итог (новое, б/у или нерабочее).
// Запчасти списываются со склада обычным документом списания, работа мастера или подрядчика — сумма в заявке.
// Работа подрядчика попадает в долг перед ним рядом с поставками.
import { inTx, type Sql } from "../db";
import { audit } from "../core/events";
import { requireRole, canSeeCost, type Ctx } from "../core/auth";
import { HttpError } from "../qty";
import { createDraft, postDoc, getWarehouse } from "./docs";
import { ACTIVE } from "./units";

const TZ = process.env.ERP_TZ ?? "Asia/Baku";
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const OPEN = ["open", "in_work"];
const RESULT = ["new", "used", "broken"];
const METER = /^\d{1,12}(\.\d)?$/;

function photoOf(p: unknown) {
  if (p === undefined || p === null) return null;
  if (typeof p !== "string" || p.length > 400_000 || !PHOTO.test(p)) throw new HttpError(400, "bad_photo", "Фото: JPEG, PNG или WebP до 300 КБ");
  return p;
}
function text(v: unknown, name: string, max: number, required = false) {
  if (v === undefined || v === null || (typeof v === "string" && !v.trim())) {
    if (required) throw new HttpError(400, "no_" + name, name === "problem" ? "Опишите неисправность или работу" : "Заполните поле " + name);
    return null;
  }
  if (typeof v !== "string" || v.length > max) throw new HttpError(400, "bad_" + name, `Поле ${name}: текст до ${max} знаков`);
  return v.trim();
}
function meterOf(v: unknown) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim().replace(",", ".");
  if (!METER.test(s)) throw new HttpError(400, "bad_meter", "Показание счётчика: число, например 1250 или 1250.5");
  return s;
}
const day = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ?? null);
const num = (v: any) => (v == null ? null : Number(v));

async function unitFor(tx: Sql, tenantId: string, ref: unknown, lock = false) {
  if (typeof ref !== "string" || !ref) throw new HttpError(400, "no_unit", "Не указана единица техники");
  const [u] = isUuid(ref)
    ? (lock ? await tx`select * from wh.units where tenant_id = ${tenantId} and id = ${ref} for update`
            : await tx`select * from wh.units where tenant_id = ${tenantId} and id = ${ref}`)
    : (lock ? await tx`select * from wh.units where tenant_id = ${tenantId} and inv_no = ${ref} for update`
            : await tx`select * from wh.units where tenant_id = ${tenantId} and inv_no = ${ref}`);
  if (!u || u.condition === "voided") throw new HttpError(404, "not_found", "Единица не найдена");
  return u;
}

async function nextNumber(tx: Sql, tenantId: string) {
  const [c] = await tx`insert into core.counters (tenant_id, key, value) values (${tenantId}, 'repair', 1)
    on conflict (tenant_id, key) do update set value = core.counters.value + 1 returning value`;
  return Number(c.value);
}

async function unitEvent(tx: Sql, ctx: Ctx, unitId: string, repairId: string, e: { kind: string; from?: string | null; to?: string | null; reason: string; photo?: string | null }) {
  await tx`insert into wh.unit_events (tenant_id, unit_id, kind, from_condition, to_condition, reason, photo, user_id, repair_id)
    values (${ctx.tenantId}, ${unitId}, ${e.kind}, ${e.from ?? null}, ${e.to ?? null}, ${e.reason}, ${e.photo ?? null}, ${ctx.userId}, ${repairId})`;
}

/** Меняет состояние единицы в рамках заявки и пишет событие в историю */
async function setCondition(tx: Sql, ctx: Ctx, u: any, repairId: string, to: string, reason: string, photo?: string | null) {
  if (u.condition === to) { await unitEvent(tx, ctx, u.id, repairId, { kind: "repair", reason, photo }); return; }
  await tx`update wh.units set condition = ${to} where id = ${u.id}`;
  await unitEvent(tx, ctx, u.id, repairId, { kind: "repair", from: u.condition, to, reason, photo });
  u.condition = to;
}

async function performerOf(tx: Sql, ctx: Ctx, b: any) {
  const performer = b?.performer ?? null;
  if (performer === null) return { performer: null, master_id: null, partner_id: null };
  if (!["own", "contractor"].includes(performer)) throw new HttpError(400, "bad_performer", "Кто чинит: свой мастер или подрядчик");
  if (performer === "own") {
    if (b.master_id == null) return { performer, master_id: null, partner_id: null };
    if (!isUuid(b.master_id)) throw new HttpError(400, "bad_master", "Мастер не найден");
    const [m] = await tx`select id from core.users where tenant_id = ${ctx.tenantId} and id = ${b.master_id}`;
    if (!m) throw new HttpError(400, "bad_master", "Мастер не найден");
    return { performer, master_id: m.id, partner_id: null };
  }
  if (!isUuid(b.partner_id)) throw new HttpError(400, "no_partner", "Укажите подрядчика");
  const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
  if (!p) throw new HttpError(400, "no_partner", "Подрядчик не найден");
  return { performer, master_id: null, partner_id: p.id };
}

async function lockRepair(tx: Sql, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Заявка не найдена");
  const [r] = await tx`select * from wh.repairs where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
  if (!r) throw new HttpError(404, "not_found", "Заявка не найдена");
  return r;
}

/** Открытая заявка мешает списать или вернуть единицу */
export async function openRepairOf(tx: Sql, unitId: string) {
  const [r] = await tx`select number from wh.repairs where unit_id = ${unitId} and status in ('open','in_work')`;
  return r ? Number(r.number) : null;
}

// ---------- заявки ----------

export async function createRepair(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, (tx) => createRepairTx(tx, ctx, b));
}

/** Создание заявки внутри чужой транзакции (например, при возврате сломанной техники) */
export async function createRepairTx(tx: Sql, ctx: Ctx, b: any) {
  const kind = b?.kind ?? "repair";
  if (!["repair", "maintenance"].includes(kind)) throw new HttpError(400, "bad_kind", "Вид заявки: ремонт или ТО");
  const photo = photoOf(b?.photo);
  if (b?.due_on != null && !isDate(b.due_on)) throw new HttpError(400, "bad_date", "Срок: ГГГГ-ММ-ДД");
  {
    const u = await unitFor(tx, ctx.tenantId, b?.unit, true);
    if (!ACTIVE.includes(u.condition)) throw new HttpError(409, "unit_gone", `${u.inv_no} списана или возвращена`);
    const busy = await openRepairOf(tx, u.id);
    if (busy) throw new HttpError(409, "repair_open", `По ${u.inv_no} уже открыта заявка №${busy}`);
    let plan: any = null;
    if (kind === "maintenance") {
      if (!isUuid(b?.plan_id)) throw new HttpError(400, "no_plan", "Выберите вид ТО из графика");
      [plan] = await tx`select * from wh.maint_plans where tenant_id = ${ctx.tenantId} and id = ${b.plan_id}`;
      if (!plan || plan.item_id !== u.item_id) throw new HttpError(400, "no_plan", "Этот вид ТО не относится к этой технике");
      if (!plan.active) throw new HttpError(409, "plan_off", "Этот вид ТО выключен");
    } else if (b?.plan_id != null) throw new HttpError(400, "bad_plan", "График ТО указывается только у заявки на ТО");
    const problem = text(b?.problem, "problem", 2000, kind === "repair") ?? plan.name;
    const who = await performerOf(tx, ctx, b);
    const [w] = await tx`select (${u.warranty_until}::date >= (now() at time zone ${TZ})::date) as ok`;
    const number = await nextNumber(tx, ctx.tenantId);
    const [r] = await tx`insert into wh.repairs (tenant_id, number, unit_id, kind, plan_id, problem, photo, performer, master_id, partner_id, due_on,
        under_warranty, prev_condition, created_by)
      values (${ctx.tenantId}, ${number}, ${u.id}, ${kind}, ${plan?.id ?? null}, ${problem}, ${photo}, ${who.performer}, ${who.master_id}, ${who.partner_id},
        ${b?.due_on ?? null}, ${!!w?.ok}, ${u.condition}, ${ctx.userId}) returning id`;
    const label = (kind === "repair" ? "Заявка на ремонт №" : "Заявка на ТО №") + number + ": " + problem;
    if (kind === "repair" && !["needs_repair", "in_repair", "broken"].includes(u.condition)) await setCondition(tx, ctx, u, r.id, "needs_repair", label, photo);
    else await unitEvent(tx, ctx, u.id, r.id, { kind: "repair", reason: label, photo });
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "repair", objectId: r.id,
                      after: { number, unit: u.inv_no, kind, problem } });
    return { id: r.id, number, under_warranty: !!w?.ok };
  }
}

/** Отдать в работу: кто чинит и до какого числа. Единица переходит в «в ремонте» */
export async function startRepair(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (b?.due_on != null && !isDate(b.due_on)) throw new HttpError(400, "bad_date", "Срок: ГГГГ-ММ-ДД");
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (r.status !== "open") throw new HttpError(409, "bad_status", r.status === "in_work" ? "Заявка уже в работе" : "Заявка закрыта");
    const who = b?.performer !== undefined ? await performerOf(tx, ctx, b) : { performer: r.performer, master_id: r.master_id, partner_id: r.partner_id };
    if (!who.performer) throw new HttpError(400, "no_performer", "Укажите, кто чинит: свой мастер или подрядчик");
    await tx`update wh.repairs set status = 'in_work', started_at = now(), performer = ${who.performer}, master_id = ${who.master_id},
      partner_id = ${who.partner_id}, due_on = ${b?.due_on ?? day(r.due_on)} where id = ${r.id}`;
    const [u] = await tx`select * from wh.units where id = ${r.unit_id} for update`;
    const [p] = who.partner_id ? await tx`select name from core.partners where id = ${who.partner_id}` : [null];
    const [m] = who.master_id ? await tx`select name from core.users where id = ${who.master_id}` : [null];
    const label = `Заявка №${r.number} в работе: ${p ? "подрядчик " + p.name : m ? "мастер " + m.name : "свой мастер"}`;
    if (r.kind === "repair") await setCondition(tx, ctx, u, r.id, "in_repair", label);
    else await unitEvent(tx, ctx, u.id, r.id, { kind: "repair", reason: label });
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "start", objectType: "repair", objectId: r.id,
                      after: { performer: who.performer, partner_id: who.partner_id, master_id: who.master_id } });
    return { id: r.id, status: "in_work" };
  });
}

/** Запчасти на ремонт: документ списания со склада, привязанный к заявке */
export async function addParts(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (!Array.isArray(b?.lines) || !b.lines.length) throw new HttpError(400, "no_lines", "Укажите запчасти");
  if (b.lines.length > 100) throw new HttpError(400, "too_many_lines", "Больше 100 строк");
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status)) throw new HttpError(409, "bad_status", "Заявка закрыта");
    const w = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
    if (!w || w.kind === "transit") throw new HttpError(400, "bad_warehouse", "Укажите склад, откуда берутся запчасти");
    for (const l of b.lines) {
      const ref = l?.item;
      const [it] = isUuid(ref) ? await tx`select code, track_units from core.items where tenant_id = ${ctx.tenantId} and id = ${ref}`
                               : await tx`select code, track_units from core.items where tenant_id = ${ctx.tenantId} and code = ${String(ref ?? "")}`;
      if (it?.track_units) throw new HttpError(400, "part_is_unit", `${it.code}: технику с номерами нельзя списать как запчасть`);
    }
    await tx`insert into wh.reasons (tenant_id, code, name) values (${ctx.tenantId}, 'repair', 'Запчасти на ремонт') on conflict (tenant_id, code) do nothing`;
    const [u] = await tx`select inv_no from wh.units where id = ${r.unit_id}`;
    const d = await createDraft(tx, ctx, { type: "write_off", warehouse_from: w.id, reason: "repair", order_ref: `Ремонт №${r.number}, ${u.inv_no}`,
      lines: b.lines.map((l: any) => ({ item: l.item, qty: l.qty, pack_id: l.pack_id })) });
    await postDoc(tx, ctx, d.id);
    await tx`insert into wh.repair_parts (repair_id, doc_id) values (${r.id}, ${d.id})`;
    return { id: r.id, doc_id: d.id, doc_number: d.number };
  });
}

/** Закрыть заявку: что сделано, в каком состоянии единица, сколько стоила работа, показание счётчика */
export async function finishRepair(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  const result = text(b?.result, "result", 2000, false);
  const cond = b?.condition ?? "used";
  if (!RESULT.includes(cond)) throw new HttpError(400, "bad_condition", "После ремонта: новое, б/у или нерабочее");
  const labor = b?.labor_cost ?? 0;
  if (!Number.isSafeInteger(labor) || labor < 0) throw new HttpError(400, "bad_amount", "Стоимость работы — целое число гяпиков, не меньше нуля");
  const meter = meterOf(b?.meter);
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status)) throw new HttpError(409, "bad_status", "Заявка уже закрыта");
    if (labor > 0 && r.performer === null) throw new HttpError(400, "no_performer", "Укажите, кто делал работу");
    const [u] = await tx`select * from wh.units where id = ${r.unit_id} for update`;
    if (meter !== null && u.meter !== null && Number(meter) < Number(u.meter))
      throw new HttpError(400, "meter_back", `Показание меньше прежнего (${Number(u.meter)})`);
    await tx`update wh.repairs set status = 'done', finished_at = now(), started_at = coalesce(started_at, now()), labor_cost = ${labor},
      result = ${result}, result_condition = ${cond}, meter = ${meter} where id = ${r.id}`;
    if (meter !== null) await tx`update wh.units set meter = ${meter} where id = ${u.id}`;
    const label = `Заявка №${r.number} выполнена` + (result ? ": " + result : "");
    // ТО не меняет исправную технику, если не сказано иное
    const to = r.kind === "maintenance" && b?.condition === undefined && ["new", "used"].includes(u.condition) ? u.condition : cond;
    await setCondition(tx, ctx, u, r.id, to, label);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "complete", objectType: "repair", objectId: r.id,
                      after: { condition: to, labor_cost: labor, meter } });
    return { id: r.id, status: "done", condition: to };
  });
}

/** Отменить заявку (ошибка, передумали). Состояние возвращается прежнее, если с тех пор его не меняли вручную */
export async function cancelRepair(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  const reason = text(b?.reason, "reason", 500, true);
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status)) throw new HttpError(409, "bad_status", "Заявка уже закрыта");
    const [parts] = await tx`select count(*)::int as n from wh.repair_parts p join wh.docs d on d.id = p.doc_id where p.repair_id = ${r.id} and d.status = 'posted'`;
    if (parts.n) throw new HttpError(409, "has_parts", "По заявке списаны запчасти: сначала отмените документ списания или закройте заявку");
    await tx`update wh.repairs set status = 'cancelled', finished_at = now(), cancel_reason = ${reason} where id = ${r.id}`;
    const [u] = await tx`select * from wh.units where id = ${r.unit_id} for update`;
    const [manual] = await tx`select 1 from wh.unit_events where unit_id = ${u.id} and kind = 'condition'
      and id > (select min(id) from wh.unit_events where repair_id = ${r.id})`;
    const label = `Заявка №${r.number} отменена: ${reason}`;
    if (!manual && ACTIVE.includes(u.condition) && r.prev_condition && ACTIVE.includes(r.prev_condition)) await setCondition(tx, ctx, u, r.id, r.prev_condition, label);
    else await unitEvent(tx, ctx, u.id, r.id, { kind: "repair", reason: label });
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "cancel", objectType: "repair", objectId: r.id, after: { reason } });
    return { id: r.id, status: "cancelled" };
  });
}

/** Обновить заявку, пока она открыта: описание, срок, кто чинит */
export async function updateRepair(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (b?.due_on != null && !isDate(b.due_on)) throw new HttpError(400, "bad_date", "Срок: ГГГГ-ММ-ДД");
  return inTx(sql, async (tx) => {
    const r = await lockRepair(tx, ctx, id);
    if (!OPEN.includes(r.status)) throw new HttpError(409, "bad_status", "Заявка закрыта");
    const problem = b?.problem !== undefined ? text(b.problem, "problem", 2000, true) : r.problem;
    const who = b?.performer !== undefined ? await performerOf(tx, ctx, b) : { performer: r.performer, master_id: r.master_id, partner_id: r.partner_id };
    if (r.status === "in_work" && !who.performer) throw new HttpError(400, "no_performer", "У заявки в работе должен быть исполнитель");
    await tx`update wh.repairs set problem = ${problem}, performer = ${who.performer}, master_id = ${who.master_id}, partner_id = ${who.partner_id},
      due_on = ${b?.due_on !== undefined ? b.due_on : day(r.due_on)} where id = ${r.id}`;
    return { id: r.id };
  });
}

const costSql = (sql: Sql) => sql`coalesce((select -sum(m.cost) from wh.repair_parts p join wh.docs d on d.id = p.doc_id join wh.moves m on m.doc_id = d.id
      where p.repair_id = r.id and d.status = 'posted' and m.reverses is null), 0)`;

export async function listRepairs(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const status = q.get("status"), unitRef = q.get("unit"), kind = q.get("kind"), partner = q.get("partner_id");
  if (status && ![...OPEN, "done", "cancelled", "active"].includes(status)) throw new HttpError(400, "bad_status", "Неизвестный статус");
  if (kind && !["repair", "maintenance"].includes(kind)) throw new HttpError(400, "bad_kind", "Вид: repair или maintenance");
  if (partner && !isUuid(partner)) throw new HttpError(400, "bad_partner", "Подрядчик не найден");
  let unitId: string | null = null;
  if (unitRef) unitId = (await unitFor(sql, ctx.tenantId, unitRef)).id;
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
  return rows.map((r: any) => ({
    id: r.id, number: Number(r.number), kind: r.kind, status: r.status, problem: r.problem, performer: r.performer, partner: r.partner, master: r.master,
    plan: r.plan, due_on: day(r.due_on), overdue: r.overdue, under_warranty: r.under_warranty, created_at: r.created_at, started_at: r.started_at,
    finished_at: r.finished_at, result_condition: r.result_condition, unit_id: r.unit_id, inv_no: r.inv_no, serial_no: r.serial_no, condition: r.condition,
    name: r.name, code: r.code,
    ...(seeCost ? { labor_cost: Number(r.labor_cost), parts_cost: Number(r.parts_cost), total_cost: Number(r.labor_cost) + Number(r.parts_cost) } : {}),
  }));
}

export async function getRepair(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "cashier");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Заявка не найдена");
  const [r] = await sql`
    select r.*, u.inv_no, u.serial_no, u.condition, u.meter as unit_meter, u.warranty_until, i.name, i.code, i.meter_unit,
      p.name as partner, us.name as master, cu.name as created_by_name, mp.name as plan, ${costSql(sql)} as parts_cost
    from wh.repairs r join wh.units u on u.id = r.unit_id join core.items i on i.id = u.item_id
      left join core.partners p on p.id = r.partner_id left join core.users us on us.id = r.master_id
      left join core.users cu on cu.id = r.created_by left join wh.maint_plans mp on mp.id = r.plan_id
    where r.tenant_id = ${ctx.tenantId} and r.id = ${id}`;
  if (!r) throw new HttpError(404, "not_found", "Заявка не найдена");
  const seeCost = canSeeCost(ctx);
  const parts = await sql`
    select d.id as doc_id, d.number as doc_number, d.status, w.name as warehouse, i.code, i.name, i.base_uom, l.qty_base,
      (select -sum(m.cost) from wh.moves m where m.doc_id = d.id and m.item_id = l.item_id and m.reverses is null) as cost
    from wh.repair_parts rp join wh.docs d on d.id = rp.doc_id join wh.doc_lines l on l.doc_id = d.id join core.items i on i.id = l.item_id
      left join wh.warehouses w on w.id = d.warehouse_from
    where rp.repair_id = ${r.id} order by d.number, l.line_no`;
  return {
    id: r.id, number: Number(r.number), kind: r.kind, status: r.status, problem: r.problem, photo: r.photo, performer: r.performer,
    master_id: r.master_id, master: r.master, partner_id: r.partner_id, partner: r.partner, plan_id: r.plan_id, plan: r.plan,
    due_on: day(r.due_on), under_warranty: r.under_warranty, created_at: r.created_at, created_by: r.created_by_name,
    started_at: r.started_at, finished_at: r.finished_at, result: r.result, result_condition: r.result_condition,
    meter: num(r.meter), cancel_reason: r.cancel_reason,
    unit: { id: r.unit_id, inv_no: r.inv_no, serial_no: r.serial_no, condition: r.condition, name: r.name, code: r.code,
            meter: num(r.unit_meter), meter_unit: r.meter_unit, warranty_until: day(r.warranty_until) },
    parts: parts.map((p: any) => ({ doc_id: p.doc_id, doc_number: Number(p.doc_number), status: p.status, warehouse: p.warehouse, code: p.code,
      name: p.name, unit: p.base_uom, qty: p.qty_base, ...(seeCost ? { cost: p.status === "posted" ? Number(p.cost ?? 0) : 0 } : {}) })),
    ...(seeCost ? { labor_cost: Number(r.labor_cost), parts_cost: Number(r.parts_cost), total_cost: Number(r.labor_cost) + Number(r.parts_cost) } : {}),
  };
}

/** Статистика по моделям: сколько раз чинили, сколько дней в ремонте, во что обошлось */
export async function repairStats(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "storekeeper");
  const from = q.get("from"), to = q.get("to");
  if ((from && Number.isNaN(Date.parse(from))) || (to && Number.isNaN(Date.parse(to)))) throw new HttpError(400, "bad_date", "Неверный период");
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
  return rows.map((r: any) => ({ item_id: r.id, code: r.code, name: r.name, units: Number(r.units), repairs: Number(r.repairs),
    maintenance: Number(r.maintenance), units_repaired: Number(r.units_repaired), avg_days: r.avg_days == null ? null : Math.round(Number(r.avg_days) * 10) / 10,
    unrepairable: Number(r.unrepairable), labor_cost: Number(r.labor ?? 0), parts_cost: Number(r.parts ?? 0), total_cost: Number(r.labor ?? 0) + Number(r.parts ?? 0) }));
}

// ---------- графики ТО и счётчики ----------

function planFields(b: any, partial: boolean) {
  const out: any = {};
  if (!partial || b?.name !== undefined) out.name = text(b?.name, "name", 200, true);
  for (const k of ["every_days", "warn_days"]) if (b?.[k] !== undefined) {
    if (b[k] !== null && (!Number.isSafeInteger(b[k]) || b[k] < (k === "warn_days" ? 0 : 1) || b[k] > 3650)) throw new HttpError(400, "bad_" + k, k === "every_days" ? "Интервал в днях: от 1 до 3650" : "Предупредить за: от 0 до 365 дней");
    if (k === "warn_days" && b[k] === null) throw new HttpError(400, "bad_warn_days", "Предупредить за: от 0 до 365 дней");
    out[k] = b[k];
  }
  if (b?.every_meter !== undefined) out.every_meter = b.every_meter === null ? null : meterOf(b.every_meter);
  if (out.every_meter !== undefined && out.every_meter !== null && Number(out.every_meter) <= 0) throw new HttpError(400, "bad_meter", "Интервал по счётчику больше нуля");
  if (b?.active !== undefined) { if (typeof b.active !== "boolean") throw new HttpError(400, "bad_active", "active: да или нет"); out.active = b.active; }
  return out;
}

export async function createPlan(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "manager");
  const f = planFields(b, false);
  if (f.every_days == null && f.every_meter == null) throw new HttpError(400, "no_interval", "Укажите интервал: дни или показание счётчика");
  return inTx(sql, async (tx) => {
    const ref = b?.item;
    const [it] = isUuid(ref) ? await tx`select id, track_units from core.items where tenant_id = ${ctx.tenantId} and id = ${ref}`
                             : await tx`select id, track_units from core.items where tenant_id = ${ctx.tenantId} and code = ${String(ref ?? "")}`;
    if (!it) throw new HttpError(404, "not_found", "Товар не найден");
    if (!it.track_units) throw new HttpError(400, "not_unit_item", "График ТО ставится на технику с учётом по единицам");
    if (b?.meter_unit !== undefined) {
      if (b.meter_unit !== null && !["h", "km", "cycles"].includes(b.meter_unit)) throw new HttpError(400, "bad_meter_unit", "Счётчик: моточасы, км или циклы");
      await tx`update core.items set meter_unit = ${b.meter_unit} where id = ${it.id}`;
    }
    const [p] = await tx`insert into wh.maint_plans (tenant_id, item_id, name, every_days, every_meter, warn_days)
      values (${ctx.tenantId}, ${it.id}, ${f.name}, ${f.every_days ?? null}, ${f.every_meter ?? null}, ${f.warn_days ?? 7}) returning id`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "maint_plan", objectId: p.id, after: { ...f, item_id: it.id } });
    return { id: p.id };
  });
}

export async function updatePlan(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "manager");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "График не найден");
  const f = planFields(b, true);
  return inTx(sql, async (tx) => {
    const [p] = await tx`select * from wh.maint_plans where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!p) throw new HttpError(404, "not_found", "График не найден");
    const n = { name: f.name ?? p.name, every_days: "every_days" in f ? f.every_days : p.every_days, every_meter: "every_meter" in f ? f.every_meter : p.every_meter,
                warn_days: f.warn_days ?? p.warn_days, active: f.active ?? p.active };
    if (n.every_days == null && n.every_meter == null) throw new HttpError(400, "no_interval", "Укажите интервал: дни или показание счётчика");
    await tx`update wh.maint_plans set name = ${n.name}, every_days = ${n.every_days}, every_meter = ${n.every_meter}, warn_days = ${n.warn_days},
      active = ${n.active} where id = ${p.id}`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "update", objectType: "maint_plan", objectId: p.id,
                      before: { name: p.name, every_days: p.every_days, every_meter: p.every_meter, active: p.active }, after: n });
    return { id: p.id };
  });
}

export async function listPlans(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const item = q.get("item");
  const rows = await sql`select p.id, p.name, p.every_days, p.every_meter, p.warn_days, p.active, p.item_id, i.code, i.name as item_name, i.meter_unit,
      (select count(*) from wh.units u where u.item_id = p.item_id and u.condition = any(${ACTIVE})) as units
    from wh.maint_plans p join core.items i on i.id = p.item_id
    where p.tenant_id = ${ctx.tenantId} and (${item}::text is null or i.code = ${item}::text or i.id::text = ${item}::text)
    order by p.active desc, i.name, p.name`;
  return rows.map((r: any) => ({ id: r.id, name: r.name, every_days: r.every_days, every_meter: num(r.every_meter), warn_days: r.warn_days, active: r.active,
    item_id: r.item_id, code: r.code, item_name: r.item_name, meter_unit: r.meter_unit, units: Number(r.units) }));
}

/**
 * Кому пора на ТО. Отсчёт идёт от последнего выполненного ТО этого вида, а если его не было — от поступления единицы
 * (по счётчику — от нуля). Статусы: overdue — срок прошёл, soon — в пределах «предупредить за», in_work — заявка уже открыта, ok.
 */
export async function maintenanceDue(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id"), only = q.get("all") === "1" ? null : "due";
  if (wid && !isUuid(wid)) throw new HttpError(400, "bad_warehouse", "Склад не найден");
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
  const order: Record<string, number> = { overdue: 0, soon: 1, in_work: 2, ok: 3 };
  return rows
    .filter((r: any) => !only || r.state !== "ok")
    .sort((a: any, b: any) => order[a.state] - order[b.state])
    .map((r: any) => ({ plan_id: r.plan_id, plan: r.plan, unit_id: r.unit_id, inv_no: r.inv_no, serial_no: r.serial_no, condition: r.condition,
      name: r.name, code: r.code, warehouse: r.warehouse, state: r.state, due_date: day(r.due_date), due_meter: num(r.due_meter), meter: num(r.meter),
      meter_unit: r.meter_unit, last_done: r.last_at, open_repair_id: r.open_repair, open_repair_number: r.open_number == null ? null : Number(r.open_number) }));
}

/** Показание счётчика (моточасы, пробег, циклы) — только вперёд */
export async function setMeter(sql: Sql, ctx: Ctx, ref: string, b: any) {
  requireRole(ctx, "storekeeper");
  const v = meterOf(b?.value);
  if (v === null) throw new HttpError(400, "bad_meter", "Укажите показание счётчика");
  return inTx(sql, async (tx) => {
    const u = await unitFor(tx, ctx.tenantId, ref, true);
    if (!ACTIVE.includes(u.condition)) throw new HttpError(409, "unit_gone", "Единица списана или возвращена");
    if (u.meter !== null && Number(v) < Number(u.meter)) throw new HttpError(400, "meter_back", `Показание меньше прежнего (${Number(u.meter)})`);
    await tx`update wh.units set meter = ${v} where id = ${u.id}`;
    await tx`insert into wh.unit_events (tenant_id, unit_id, kind, reason, user_id)
      values (${ctx.tenantId}, ${u.id}, 'meter', ${"Счётчик: " + (u.meter === null ? "" : Number(u.meter) + " → ") + Number(v)}, ${ctx.userId})`;
    return { id: u.id, meter: Number(v) };
  });
}

/** Для главной страницы: сколько в ремонте и сколько просрочено ТО */
export async function dashboardCounts(sql: Sql, ctx: Ctx, wid: string | null) {
  const [t] = await sql`select
      (select count(*) from wh.repairs r join wh.units u on u.id = r.unit_id where r.tenant_id = ${ctx.tenantId} and r.status in ('open','in_work')
         and (${wid}::uuid is null or u.warehouse_id = ${wid}::uuid)) as open_repairs,
      (select count(*) from wh.repairs r join wh.units u on u.id = r.unit_id where r.tenant_id = ${ctx.tenantId} and r.status in ('open','in_work')
         and r.due_on < (now() at time zone ${TZ})::date and (${wid}::uuid is null or u.warehouse_id = ${wid}::uuid)) as late_repairs`;
  const due = await maintenanceDue(sql, ctx, new URLSearchParams(wid ? { warehouse_id: wid } : {}));
  return { open_repairs: Number(t.open_repairs), late_repairs: Number(t.late_repairs), maint_overdue: due.filter((d: any) => d.state === "overdue").length };
}
