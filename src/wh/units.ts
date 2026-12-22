// Учёт по единицам: у каждой единицы техники, мебели или инструмента свой инвентарный номер, состояние, место и история.
// Количество по-прежнему считает журнал движений; единицы двигаются теми же документами и в той же транзакции.
import { inTx, type Sql } from "../db";
import { audit } from "../core/events";
import { requireRole, canSeeCost, type Ctx } from "../core/auth";
import { HttpError, toMilli } from "../qty";
import { holderOfUnit } from "./issues";

const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
export const ACTIVE = ["new", "used", "needs_repair", "in_repair", "broken"];
const GONE = ["written_off", "returned", "voided"];
const IN_TYPES = ["receipt", "opening", "surplus"], OUT_TYPES = ["write_off", "return_to_supplier", "transfer"];

/** Сколько штук в строке; для учёта по единицам только целое число */
function wholeCount(qtyBase: string, code: string) {
  const m = toMilli(qtyBase);
  if (m % 1000 !== 0) throw new HttpError(400, "units_whole", `${code}: техника с номерами учитывается только целыми штуками`);
  return m / 1000;
}

/** Проверка строк документа при создании черновика. Возвращает то, что сохраняется в doc_lines.units */
export async function checkDraftUnits(tx: Sql, ctx: Ctx, type: string, item: { id: string; code: string }, qtyBase: string,
                                      warehouseFrom: string | null, given: unknown): Promise<unknown | null> {
  const [it] = await tx`select track_units from core.items where id = ${item.id}`;
  if (!it?.track_units) {
    if (given !== undefined && given !== null) throw new HttpError(400, "not_unit_item", `${item.code}: у товара нет учёта по единицам`);
    return null;
  }
  const n = wholeCount(qtyBase, item.code);
  if (IN_TYPES.includes(type)) {
    const specs = given === undefined || given === null ? [] : given;
    if (!Array.isArray(specs) || specs.length > n) throw new HttpError(400, "bad_units", `${item.code}: единиц больше, чем количество`);
    const out = specs.map((u: any) => {
      const serial = u?.serial_no == null || u.serial_no === "" ? null : String(u.serial_no).trim().slice(0, 100);
      const inv = u?.inv_no == null || u.inv_no === "" ? null : String(u.inv_no).trim().slice(0, 50);
      const condition = u?.condition ?? "new";
      if (!ACTIVE.includes(condition)) throw new HttpError(400, "bad_condition", "Неизвестное состояние");
      return { serial_no: serial, inv_no: inv, condition };
    });
    const seen = new Set(out.flatMap((u) => [u.serial_no && "s:" + u.serial_no, u.inv_no && "i:" + u.inv_no].filter(Boolean)));
    if (seen.size !== out.reduce((a, u) => a + (u.serial_no ? 1 : 0) + (u.inv_no ? 1 : 0), 0))
      throw new HttpError(400, "duplicate_unit", `${item.code}: номер повторяется`);
    return out;
  }
  if (OUT_TYPES.includes(type)) {
    if (!Array.isArray(given) || given.length !== n)
      throw new HttpError(400, "units_required", `${item.code}: выберите ${n} шт. по номерам`);
    const ids: string[] = [];
    for (const ref of given) {
      const u = await findUnit(tx, ctx.tenantId, ref);
      if (!u || u.item_id !== item.id) throw new HttpError(400, "unknown_unit", `Единица не найдена: ${ref}`);
      if (!ACTIVE.includes(u.condition)) throw new HttpError(409, "unit_gone", `${u.inv_no} уже списана или возвращена`);
      if (u.warehouse_id !== warehouseFrom) throw new HttpError(409, "unit_elsewhere", `${u.inv_no} не на этом складе`);
      const [iss] = await tx`select i.number from wh.issue_lines l join wh.issues i on i.id = l.issue_id where l.unit_id = ${u.id} and l.closed_at is null`;
      if (iss) throw new HttpError(409, "unit_issued", `${u.inv_no} выдана (выдача №${iss.number}): сначала примите возврат`);
      if (type !== "transfer") {
        const [r] = await tx`select number from wh.repairs where unit_id = ${u.id} and status in ('open','in_work')`;
        if (r) throw new HttpError(409, "repair_open", `${u.inv_no}: открыта заявка на ремонт №${r.number}, сначала закройте или отмените её`);
      }
      if (ids.includes(u.id)) throw new HttpError(400, "duplicate_unit", `${u.inv_no} выбрана дважды`);
      ids.push(u.id);
    }
    return ids;
  }
  return null;
}

async function findUnit(tx: Sql, tenantId: string, ref: unknown) {
  if (typeof ref !== "string" || !ref) return undefined;
  const [u] = isUuid(ref)
    ? await tx`select * from wh.units where tenant_id = ${tenantId} and id = ${ref}`
    : await tx`select * from wh.units where tenant_id = ${tenantId} and inv_no = ${ref}`;
  return u;
}

async function nextInvNo(tx: Sql, tenantId: string) {
  for (;;) {
    const [c] = await tx`insert into core.counters (tenant_id, key, value) values (${tenantId}, 'inv_no', 1)
      on conflict (tenant_id, key) do update set value = core.counters.value + 1 returning value`;
    const no = "INV-" + String(c.value).padStart(6, "0");
    const [busy] = await tx`select 1 from wh.units where tenant_id = ${tenantId} and inv_no = ${no}`;
    if (!busy) return no;
  }
}

async function event(tx: Sql, ctx: Ctx, unitId: string, e: { kind: string; doc_id?: string | null; from_condition?: string | null;
  to_condition?: string | null; from_warehouse?: string | null; to_warehouse?: string | null; reason?: string | null; photo?: string | null }) {
  await tx`insert into wh.unit_events (tenant_id, unit_id, kind, doc_id, from_condition, to_condition, from_warehouse, to_warehouse, reason, photo, user_id)
    values (${ctx.tenantId}, ${unitId}, ${e.kind}, ${e.doc_id ?? null}, ${e.from_condition ?? null}, ${e.to_condition ?? null},
            ${e.from_warehouse ?? null}, ${e.to_warehouse ?? null}, ${e.reason ?? null}, ${e.photo ?? null}, ${ctx.userId})`;
}

/** После проведения документа: создать, переместить, списать или вернуть единицы */
export async function onPost(tx: Sql, ctx: Ctx, d: any) {
  const lines = await tx`select l.id, l.qty_base, l.units, i.code from wh.doc_lines l join core.items i on i.id = l.item_id
    where l.doc_id = ${d.id} and i.track_units order by l.line_no`;
  for (const l of lines) {
    const n = wholeCount(l.qty_base, l.code);
    const spec = typeof l.units === "string" ? JSON.parse(l.units) : l.units;
    if (IN_TYPES.includes(d.type)) {
      const [m] = await tx`select coalesce(sum(cost), 0) as c from wh.moves where line_id = ${l.id} and reverses is null and warehouse_id = ${d.warehouse_to}`;
      const total = Number(m.c), base = Math.floor(total / n);
      const [item] = await tx`select item_id from wh.doc_lines where id = ${l.id}`;
      for (let k = 0; k < n; k++) {
        const s = (spec ?? [])[k] ?? {};
        const inv = s.inv_no ?? await nextInvNo(tx, ctx.tenantId);
        const [dup] = await tx`select 1 from wh.units where tenant_id = ${ctx.tenantId} and inv_no = ${inv}`;
        if (dup) throw new HttpError(409, "duplicate_unit", `Инвентарный номер ${inv} уже занят`);
        if (s.serial_no) {
          const [ds] = await tx`select inv_no from wh.units where tenant_id = ${ctx.tenantId} and item_id = ${item.item_id}
            and serial_no = ${s.serial_no} and condition <> 'voided'`;
          if (ds) throw new HttpError(409, "duplicate_unit", `Серийный номер ${s.serial_no} уже есть у ${ds.inv_no}`);
        }
        const condition = s.condition ?? "new";
        const [u] = await tx`insert into wh.units (tenant_id, item_id, inv_no, serial_no, condition, warehouse_id, cost, created_doc_id)
          values (${ctx.tenantId}, ${item.item_id}, ${inv}, ${s.serial_no ?? null}, ${condition}, ${d.warehouse_to},
                  ${base + (k < total - base * n ? 1 : 0)}, ${d.id}) returning id`;
        await event(tx, ctx, u.id, { kind: "created", doc_id: d.id, to_condition: condition, to_warehouse: d.warehouse_to });
      }
    } else if (OUT_TYPES.includes(d.type)) {
      if (!Array.isArray(spec) || spec.length !== n) throw new HttpError(400, "units_required", `${l.code}: выберите ${n} шт. по номерам`);
      let transit: string | null = null;
      if (d.type === "transfer") {
        const [t] = await tx`select id from wh.warehouses where tenant_id = ${ctx.tenantId} and company_id = ${d.company_id} and kind = 'transit'`;
        transit = t.id;
      }
      for (const id of spec) {
        const [u] = await tx`select * from wh.units where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
        if (!u || !ACTIVE.includes(u.condition)) throw new HttpError(409, "unit_gone", `${u?.inv_no ?? id} уже списана или возвращена`);
        if (u.warehouse_id !== d.warehouse_from) throw new HttpError(409, "unit_elsewhere", `${u.inv_no} не на складе-отправителе`);
        if (d.type === "transfer") {
          await tx`update wh.units set warehouse_id = ${transit} where id = ${id}`;
          await event(tx, ctx, id, { kind: "moved", doc_id: d.id, from_warehouse: u.warehouse_id, to_warehouse: transit });
        } else {
          const to = d.type === "write_off" ? "written_off" : "returned";
          await tx`update wh.units set condition = ${to}, warehouse_id = null where id = ${id}`;
          await event(tx, ctx, id, { kind: to, doc_id: d.id, from_condition: u.condition, to_condition: to, from_warehouse: u.warehouse_id });
        }
      }
    }
  }
}

/** Отмена документа: вернуть единицы как были. Нельзя, если единица уже участвовала в более поздних операциях */
export async function onCancel(tx: Sql, ctx: Ctx, d: any) {
  const evs = await tx`select e.*, u.inv_no from wh.unit_events e join wh.units u on u.id = e.unit_id
    where e.doc_id = ${d.id} and e.kind <> 'cancelled' order by e.id for update of u`;
  for (const e of evs) {
    const [later] = await tx`select 1 from wh.unit_events where unit_id = ${e.unit_id} and id > ${e.id}`;
    if (later) throw new HttpError(409, "unit_used_later", `${e.inv_no} уже участвовала в других операциях; сначала отмените их`);
  }
  for (const e of evs) {
    if (e.kind === "created") {
      await tx`update wh.units set condition = 'voided', warehouse_id = null where id = ${e.unit_id}`;
      await event(tx, ctx, e.unit_id, { kind: "cancelled", doc_id: d.id, from_condition: e.to_condition, to_condition: "voided", from_warehouse: e.to_warehouse });
    } else {
      const cond = e.from_condition ?? undefined;
      await tx`update wh.units set warehouse_id = ${e.from_warehouse}, condition = coalesce(${cond ?? null}, condition) where id = ${e.unit_id}`;
      await event(tx, ctx, e.unit_id, { kind: "cancelled", doc_id: d.id, from_condition: e.to_condition, to_condition: e.from_condition,
                                         from_warehouse: e.to_warehouse, to_warehouse: e.from_warehouse });
    }
  }
}

/** Приём перемещения: единицы из «В пути» на склад-получатель. Технику с номерами принимают только целиком */
export async function onTransferReceive(tx: Sql, ctx: Ctx, transfer: any, receiveDocId: string, received: Map<string, number>, shipped: Map<string, number>) {
  const evs = await tx`select e.unit_id, e.to_warehouse, u.item_id, u.inv_no from wh.unit_events e join wh.units u on u.id = e.unit_id
    where e.doc_id = ${transfer.id} and e.kind = 'moved'`;
  if (!evs.length) return;
  const items = new Set(evs.map((e: any) => e.item_id));
  for (const it of items) {
    const got = received.get(it as string) ?? 0;
    if (got !== shipped.get(it as string)) throw new HttpError(409, "units_partial", "Технику с номерами принимают только полностью; недостачу оформите списанием после приёма");
  }
  for (const e of evs) {
    await tx`update wh.units set warehouse_id = ${transfer.warehouse_to} where id = ${e.unit_id}`;
    await event(tx, ctx, e.unit_id, { kind: "moved", doc_id: receiveDocId, from_warehouse: e.to_warehouse, to_warehouse: transfer.warehouse_to });
  }
}

// ---------- API ----------

export async function listUnits(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const wid = q.get("warehouse_id"), cond = q.get("condition"), item = q.get("item");
  if (wid && !isUuid(wid)) throw new HttpError(400, "bad_warehouse", "Склад не найден");
  if (cond && ![...ACTIVE, ...GONE, "active"].includes(cond)) throw new HttpError(400, "bad_condition", "Неизвестное состояние");
  let itemId: string | null = null;
  if (item) {
    const [it] = isUuid(item) ? await sql`select id from core.items where tenant_id = ${ctx.tenantId} and id = ${item}`
                              : await sql`select id from core.items where tenant_id = ${ctx.tenantId} and code = ${item}`;
    if (!it) throw new HttpError(404, "not_found", "Товар не найден");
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
  return rows.map((r: any) => ({ ...r, cost: seeCost ? (r.cost == null ? null : Number(r.cost)) : undefined,
    warranty_until: r.warranty_until instanceof Date ? r.warranty_until.toISOString().slice(0, 10) : r.warranty_until,
    in_transit: r.warehouse_kind === "transit" }));
}

export async function getUnit(sql: Sql, ctx: Ctx, ref: string) {
  requireRole(ctx, "cashier");
  const u0 = await findUnit(sql, ctx.tenantId, ref);
  if (!u0 || u0.condition === "voided") throw new HttpError(404, "not_found", "Единица не найдена");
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
    id: u.id, inv_no: u.inv_no, serial_no: u.serial_no, condition: u.condition, item_id: u.item_id, code: u.code, name: u.name,
    warehouse_id: u.warehouse_id, warehouse: u.warehouse, in_transit: u.warehouse_kind === "transit", photo: u.photo, note: u.note,
    warranty_until: u.warranty_until instanceof Date ? u.warranty_until.toISOString().slice(0, 10) : u.warranty_until,
    attrs: typeof u.attrs === "string" ? JSON.parse(u.attrs) : u.attrs, created_at: u.created_at,
    meter: u.meter == null ? null : Number(u.meter), meter_unit: u.meter_unit,
    open_repair: u.open_repair_id ? { id: u.open_repair_id, number: Number(u.open_repair_number) } : null,
    holder: await holderOfUnit(sql, u.id),
    ...(seeCost ? { cost: u.cost == null ? null : Number(u.cost) } : {}),
    events: events.map((e: any) => ({ id: String(e.id), at: e.at, kind: e.kind, doc_id: e.doc_id, doc_type: e.doc_type,
      doc_number: e.doc_number == null ? null : Number(e.doc_number), from_condition: e.from_condition, to_condition: e.to_condition,
      from_warehouse: e.from_warehouse, to_warehouse: e.to_warehouse, reason: e.reason, has_photo: e.has_photo, user: e.user_name })),
  };
}

export async function eventPhoto(sql: Sql, ctx: Ctx, unitRef: string, eventId: string) {
  requireRole(ctx, "cashier");
  const u = await findUnit(sql, ctx.tenantId, unitRef);
  if (!u || !/^\d{1,18}$/.test(eventId)) throw new HttpError(404, "not_found", "Не найдено");
  const [e] = await sql`select photo from wh.unit_events where unit_id = ${u.id} and id = ${eventId}`;
  if (!e?.photo) throw new HttpError(404, "not_found", "Фото нет");
  return { photo: e.photo };
}

const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
function checkPhoto(p: unknown) {
  if (p === undefined || p === null) return null;
  if (typeof p !== "string" || p.length > 400_000 || !PHOTO.test(p)) throw new HttpError(400, "bad_photo", "Фото: JPEG, PNG или WebP до 300 КБ");
  return p;
}

/** Смена состояния (кроме списания: оно идёт документом списания) с причиной и фото */
export async function changeCondition(sql: Sql, ctx: Ctx, ref: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (!ACTIVE.includes(b?.condition)) throw new HttpError(400, "bad_condition", "Состояние: новое, б/у, требует ремонта, в ремонте или нерабочее. Списание — через «Списать»");
  if (typeof b.reason !== "string" || !b.reason.trim() || b.reason.length > 500) throw new HttpError(400, "no_reason", "Укажите причину");
  const photo = checkPhoto(b.photo);
  return inTx(sql, async (tx) => {
    const u0 = await findUnit(tx, ctx.tenantId, ref);
    if (!u0) throw new HttpError(404, "not_found", "Единица не найдена");
    const [u] = await tx`select * from wh.units where id = ${u0.id} for update`;
    if (!ACTIVE.includes(u.condition)) throw new HttpError(409, "unit_gone", "Единица списана или возвращена");
    if (u.condition === b.condition) return { id: u.id, condition: u.condition, already: true };
    await tx`update wh.units set condition = ${b.condition} where id = ${u.id}`;
    await event(tx, ctx, u.id, { kind: "condition", from_condition: u.condition, to_condition: b.condition, reason: b.reason.trim(), photo });
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "condition", objectType: "unit", objectId: u.id,
                      before: { condition: u.condition }, after: { condition: b.condition, reason: b.reason.trim() } });
    return { id: u.id, condition: b.condition };
  });
}

export async function updateUnit(sql: Sql, ctx: Ctx, ref: string, b: any) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const u0 = await findUnit(tx, ctx.tenantId, ref);
    if (!u0 || u0.condition === "voided") throw new HttpError(404, "not_found", "Единица не найдена");
    const [u] = await tx`select * from wh.units where id = ${u0.id} for update`;
    const set: Record<string, unknown> = {};
    if (b?.serial_no !== undefined) {
      const s = b.serial_no === null || b.serial_no === "" ? null : String(b.serial_no).trim().slice(0, 100);
      if (s) { const [d] = await tx`select inv_no from wh.units where tenant_id = ${ctx.tenantId} and item_id = ${u.item_id} and serial_no = ${s}
                 and id <> ${u.id} and condition <> 'voided'`;
               if (d) throw new HttpError(409, "duplicate_unit", `Серийный номер ${s} уже есть у ${d.inv_no}`); }
      set.serial_no = s;
    }
    if (b?.note !== undefined) set.note = b.note === null ? null : String(b.note).slice(0, 1000);
    if (b?.warranty_until !== undefined) {
      if (b.warranty_until !== null && !/^\d{4}-\d{2}-\d{2}$/.test(b.warranty_until)) throw new HttpError(400, "bad_date", "Гарантия до: ГГГГ-ММ-ДД");
      set.warranty_until = b.warranty_until;
    }
    if (b?.photo !== undefined) set.photo = checkPhoto(b.photo);
    if (b?.attrs !== undefined) {
      if (typeof b.attrs !== "object" || b.attrs === null || Array.isArray(b.attrs) || JSON.stringify(b.attrs).length > 4000
          || !Object.values(b.attrs).every((v) => typeof v === "string" || typeof v === "number"))
        throw new HttpError(400, "bad_attrs", "Характеристики: пары «название — значение»");
      set.attrs = b.attrs;
    }
    if (!Object.keys(set).length) return { id: u.id };
    await tx`update wh.units set
      serial_no = ${"serial_no" in set ? set.serial_no : u.serial_no},
      note = ${"note" in set ? set.note : u.note},
      warranty_until = ${"warranty_until" in set ? set.warranty_until : u.warranty_until},
      photo = ${"photo" in set ? set.photo : u.photo},
      attrs = ${JSON.stringify("attrs" in set ? set.attrs : (typeof u.attrs === "string" ? JSON.parse(u.attrs) : u.attrs))}::text::jsonb
      where id = ${u.id}`;
    const fields = Object.keys(set).map((k) => ({ serial_no: "серийный номер", note: "заметка", warranty_until: "гарантия", photo: "фото", attrs: "характеристики" } as any)[k]);
    await event(tx, ctx, u.id, { kind: "edited", reason: "Изменено: " + fields.join(", ") });
    return { id: u.id };
  });
}

/** Сводка по состояниям для карточки товара */
export async function unitSummary(sql: Sql, itemId: string) {
  const rows = await sql`select w.name as warehouse, u.condition, count(*)::int as n from wh.units u left join wh.warehouses w on w.id = u.warehouse_id
    where u.item_id = ${itemId} and u.condition = any(${ACTIVE}) group by 1, 2 order by 1, 2`;
  return rows;
}

/** Списать единицу: документ списания на эту одну единицу с причиной (управляющий) */
export async function writeOffUnit(sql: Sql, ctx: Ctx, ref: string, b: any) {
  requireRole(ctx, "manager");
  const docs = await import("./docs");
  return inTx(sql, async (tx) => {
    const u = await findUnit(tx, ctx.tenantId, ref);
    if (!u || u.condition === "voided") throw new HttpError(404, "not_found", "Единица не найдена");
    if (!ACTIVE.includes(u.condition)) throw new HttpError(409, "unit_gone", "Единица уже списана или возвращена");
    if (!u.warehouse_id) throw new HttpError(409, "unit_elsewhere", "Единица не на складе");
    const [w] = await tx`select kind from wh.warehouses where id = ${u.warehouse_id}`;
    if (w.kind === "transit") throw new HttpError(409, "unit_elsewhere", "Единица в пути; сначала примите перемещение");
    const d = await docs.createDraft(tx, ctx, { type: "write_off", warehouse_from: u.warehouse_id, reason: b?.reason,
      order_ref: typeof b?.note === "string" ? b.note.slice(0, 100) : undefined, lines: [{ item: u.item_id, qty: 1, units: [u.id] }] });
    await docs.postDoc(tx, ctx, d.id);
    return { id: u.id, doc_id: d.id, doc_number: d.number, condition: "written_off" };
  });
}
