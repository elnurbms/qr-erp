// Выдача техники сотрудникам и на объекты с возвратом.
// Единица остаётся на остатке своего склада (деньги и количество не двигаются), но у неё появляется держатель:
// сотрудник, объект или оба. Пока единица на руках, её нельзя переместить, списать или вернуть поставщику.
import { inTx, type Sql } from "../db";
import { audit } from "../core/events";
import { requireRole, canSeeCost, type Ctx } from "../core/auth";
import { HttpError } from "../qty";
import { createRepairTx } from "./repairs";

const TZ = process.env.ERP_TZ ?? "Asia/Baku";
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const BACK = ["new", "used", "needs_repair", "broken"];
const RANK: Record<string, number> = { device: 0, cashier: 1, storekeeper: 2, manager: 3, owner: 4 };
const day = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ?? null);

function photoOf(p: unknown) {
  if (p === undefined || p === null) return null;
  if (typeof p !== "string" || p.length > 400_000 || !PHOTO.test(p)) throw new HttpError(400, "bad_photo", "Фото: JPEG, PNG или WebP до 300 КБ");
  return p;
}
function note(v: unknown, max = 1000) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > max) throw new HttpError(400, "bad_note", `Комментарий: текст до ${max} знаков`);
  return v.trim() || null;
}

// ---------- объекты ----------

export async function listSites(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const all = q.get("all") === "1";
  const rows = await sql`select s.id, s.name, s.address, s.active, s.partner_id, p.name as partner,
      (select count(*) from wh.issue_lines l join wh.issues i on i.id = l.issue_id where i.site_id = s.id and l.closed_at is null) as on_site
    from wh.sites s left join core.partners p on p.id = s.partner_id
    where s.tenant_id = ${ctx.tenantId} and (${all} or s.active) order by s.active desc, s.name`;
  return rows.map((r: any) => ({ ...r, on_site: Number(r.on_site) }));
}

export async function createSite(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "storekeeper");
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 200) throw new HttpError(400, "no_name", "Название объекта: от 1 до 200 знаков");
  return inTx(sql, async (tx) => {
    if (b?.partner_id != null) {
      if (!isUuid(b.partner_id)) throw new HttpError(400, "bad_partner", "Клиент не найден");
      const [p] = await tx`select id from core.partners where tenant_id = ${ctx.tenantId} and id = ${b.partner_id}`;
      if (!p) throw new HttpError(400, "bad_partner", "Клиент не найден");
    }
    const [dup] = await tx`select id from wh.sites where tenant_id = ${ctx.tenantId} and lower(name) = lower(${name})`;
    if (dup) throw new HttpError(409, "duplicate_site", "Объект с таким названием уже есть");
    const [s] = await tx`insert into wh.sites (tenant_id, name, address, partner_id) values (${ctx.tenantId}, ${name}, ${note(b?.address, 300)}, ${b?.partner_id ?? null}) returning id`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "site", objectId: s.id, after: { name } });
    return { id: s.id };
  });
}

export async function updateSite(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Объект не найден");
  return inTx(sql, async (tx) => {
    const [s] = await tx`select * from wh.sites where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
    if (!s) throw new HttpError(404, "not_found", "Объект не найден");
    const name = b?.name !== undefined ? (typeof b.name === "string" ? b.name.trim() : "") : s.name;
    if (!name || name.length > 200) throw new HttpError(400, "no_name", "Название объекта: от 1 до 200 знаков");
    if (name.toLowerCase() !== s.name.toLowerCase()) {
      const [dup] = await tx`select id from wh.sites where tenant_id = ${ctx.tenantId} and lower(name) = lower(${name}) and id <> ${s.id}`;
      if (dup) throw new HttpError(409, "duplicate_site", "Объект с таким названием уже есть");
    }
    if (b?.active !== undefined && typeof b.active !== "boolean") throw new HttpError(400, "bad_active", "active: да или нет");
    if (b?.active === false) {
      const [n] = await tx`select count(*)::int as n from wh.issue_lines l join wh.issues i on i.id = l.issue_id where i.site_id = ${s.id} and l.closed_at is null`;
      if (n.n) throw new HttpError(409, "site_busy", `На объекте ещё ${n.n} ед. техники: сначала примите возврат`);
    }
    await tx`update wh.sites set name = ${name}, address = ${b?.address !== undefined ? note(b.address, 300) : s.address},
      active = ${b?.active ?? s.active} where id = ${s.id}`;
    return { id: s.id };
  });
}

// ---------- выдача ----------

async function nextNumber(tx: Sql, tenantId: string) {
  const [c] = await tx`insert into core.counters (tenant_id, key, value) values (${tenantId}, 'issue', 1)
    on conflict (tenant_id, key) do update set value = core.counters.value + 1 returning value`;
  return Number(c.value);
}

async function holderOf(tx: Sql, ctx: Ctx, b: any) {
  let user: any = null, site: any = null;
  if (b?.user_id != null) {
    if (!isUuid(b.user_id)) throw new HttpError(400, "bad_user", "Сотрудник не найден");
    [user] = await tx`select id, name, role from core.users where tenant_id = ${ctx.tenantId} and id = ${b.user_id}`;
    if (!user || user.role === "device") throw new HttpError(400, "bad_user", "Сотрудник не найден");
  }
  if (b?.site_id != null) {
    if (!isUuid(b.site_id)) throw new HttpError(400, "bad_site", "Объект не найден");
    [site] = await tx`select id, name, active from wh.sites where tenant_id = ${ctx.tenantId} and id = ${b.site_id}`;
    if (!site) throw new HttpError(400, "bad_site", "Объект не найден");
    if (!site.active) throw new HttpError(409, "site_off", "Объект закрыт");
  }
  if (!user && !site) throw new HttpError(400, "no_holder", "Укажите, кому выдать: сотрудника или объект");
  if (b?.due_back != null && !isDate(b.due_back)) throw new HttpError(400, "bad_date", "Вернуть до: ГГГГ-ММ-ДД");
  return { user, site, label: [user?.name, site && "объект " + site.name].filter(Boolean).join(", ") };
}

async function lockUnits(tx: Sql, ctx: Ctx, refs: unknown) {
  if (!Array.isArray(refs) || !refs.length) throw new HttpError(400, "no_units", "Выберите технику по номерам");
  if (refs.length > 200) throw new HttpError(400, "too_many_units", "Больше 200 единиц за раз");
  const out: any[] = [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref) throw new HttpError(400, "unknown_unit", "Единица не найдена");
    const [u] = isUuid(ref)
      ? await tx`select u.*, i.name from wh.units u join core.items i on i.id = u.item_id where u.tenant_id = ${ctx.tenantId} and u.id = ${ref} for update of u`
      : await tx`select u.*, i.name from wh.units u join core.items i on i.id = u.item_id where u.tenant_id = ${ctx.tenantId} and u.inv_no = ${ref} for update of u`;
    if (!u || u.condition === "voided") throw new HttpError(400, "unknown_unit", `Единица не найдена: ${ref}`);
    if (out.some((x) => x.id === u.id)) throw new HttpError(400, "duplicate_unit", `${u.inv_no} выбрана дважды`);
    out.push(u);
  }
  return out;
}

async function event(tx: Sql, ctx: Ctx, unitId: string, issueId: string, kind: string, reason: string, e: { from?: string | null; to?: string | null; photo?: string | null } = {}) {
  await tx`insert into wh.unit_events (tenant_id, unit_id, kind, from_condition, to_condition, reason, photo, user_id, issue_id)
    values (${ctx.tenantId}, ${unitId}, ${kind}, ${e.from ?? null}, ${e.to ?? null}, ${reason}, ${e.photo ?? null}, ${ctx.userId}, ${issueId})`;
}

async function openIssueTx(tx: Sql, ctx: Ctx, b: any, fromIssueId: string | null = null, units?: any[]) {
  const who = await holderOf(tx, ctx, b);
  const list = units ?? await lockUnits(tx, ctx, b?.units);
  for (const u of list) {
    if (!["new", "used"].includes(u.condition))
      throw new HttpError(409, "unit_not_ready", `${u.inv_no}: в состоянии «${u.condition === "needs_repair" ? "требует ремонта" : u.condition === "in_repair" ? "в ремонте" : u.condition === "broken" ? "нерабочее" : "списано"}» выдавать нельзя`);
    if (!fromIssueId) {
      const [busy] = await tx`select i.number from wh.issue_lines l join wh.issues i on i.id = l.issue_id where l.unit_id = ${u.id} and l.closed_at is null`;
      if (busy) throw new HttpError(409, "unit_issued", `${u.inv_no} уже выдана (выдача №${busy.number})`);
    }
    const [rep] = await tx`select number from wh.repairs where unit_id = ${u.id} and status in ('open','in_work')`;
    if (rep) throw new HttpError(409, "repair_open", `${u.inv_no}: открыта заявка на ремонт №${rep.number}`);
    if (!u.warehouse_id) throw new HttpError(409, "unit_elsewhere", `${u.inv_no} не на складе`);
    const [w] = await tx`select kind from wh.warehouses where id = ${u.warehouse_id}`;
    if (w.kind === "transit") throw new HttpError(409, "unit_elsewhere", `${u.inv_no} в пути: сначала примите перемещение`);
  }
  const number = await nextNumber(tx, ctx.tenantId);
  const [i] = await tx`insert into wh.issues (tenant_id, number, user_id, site_id, due_back, note, from_issue_id, issued_by)
    values (${ctx.tenantId}, ${number}, ${who.user?.id ?? null}, ${who.site?.id ?? null}, ${b?.due_back ?? null}, ${note(b?.note)}, ${fromIssueId}, ${ctx.userId})
    returning id`;
  for (const u of list) {
    await tx`insert into wh.issue_lines (issue_id, unit_id, warehouse_id) values (${i.id}, ${u.id}, ${u.warehouse_id})`;
    await event(tx, ctx, u.id, i.id, "issued", `Выдача №${number}: ${who.label}` + (b?.due_back ? `, вернуть до ${b.due_back}` : ""));
  }
  await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "create", objectType: "issue", objectId: i.id,
                    after: { number, user_id: who.user?.id ?? null, site_id: who.site?.id ?? null, units: list.map((u) => u.inv_no), from_issue_id: fromIssueId } });
  return { id: i.id, number, units: list.length };
}

export async function createIssue(sql: Sql, ctx: Ctx, b: any) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, (tx) => openIssueTx(tx, ctx, b));
}

async function lockIssue(tx: Sql, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Выдача не найдена");
  const [i] = await tx`select * from wh.issues where tenant_id = ${ctx.tenantId} and id = ${id} for update`;
  if (!i) throw new HttpError(404, "not_found", "Выдача не найдена");
  return i;
}

/** Строки выдачи, которые закрываются: все открытые или выбранные по номерам */
async function openLines(tx: Sql, issue: any, refs: unknown) {
  const lines = await tx`select l.*, u.inv_no, u.condition, u.item_id from wh.issue_lines l join wh.units u on u.id = l.unit_id
    where l.issue_id = ${issue.id} and l.closed_at is null order by u.inv_no for update of l`;
  if (refs === undefined || refs === null) return lines;
  if (!Array.isArray(refs) || !refs.length) throw new HttpError(400, "no_units", "Выберите технику");
  const out: any[] = [];
  for (const r of refs) {
    const ref = typeof r === "object" && r !== null ? (r as any).unit : r;
    const l = lines.find((x: any) => x.unit_id === ref || x.inv_no === ref);
    if (!l) throw new HttpError(400, "not_in_issue", `${String(ref)}: нет среди невозвращённого по этой выдаче`);
    if (out.includes(l)) throw new HttpError(400, "duplicate_unit", `${l.inv_no} выбрана дважды`);
    out.push(l);
  }
  return out;
}

async function closeIfDone(tx: Sql, issueId: string) {
  const [n] = await tx`select count(*)::int as n from wh.issue_lines where issue_id = ${issueId} and closed_at is null`;
  if (!n.n) await tx`update wh.issues set status = 'closed', closed_at = now() where id = ${issueId}`;
}

/**
 * Возврат на склад с осмотром. По каждой единице: состояние после возврата, комментарий, фото.
 * «Требует ремонта» и «нерабочее» сразу открывают заявку на ремонт с этим комментарием.
 */
export async function returnUnits(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  if (!Array.isArray(b?.lines) || !b.lines.length) throw new HttpError(400, "no_units", "Выберите, что возвращается");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.status !== "open") throw new HttpError(409, "issue_closed", "По этой выдаче всё уже возвращено");
    const lines = await openLines(tx, i, b.lines);
    const repairs: { inv_no: string; number: number; id: string }[] = [];
    for (let k = 0; k < lines.length; k++) {
      const l = lines[k], spec = b.lines[k] ?? {};
      const cond = (typeof spec === "object" && spec?.condition) || null;
      if (cond !== null && !BACK.includes(cond)) throw new HttpError(400, "bad_condition", "После возврата: новое, б/у, требует ремонта или нерабочее");
      const comment = note(typeof spec === "object" ? spec?.note : null, 1000), photo = photoOf(typeof spec === "object" ? spec?.photo : null);
      if ((cond === "needs_repair" || cond === "broken") && !comment) throw new HttpError(400, "no_note", `${l.inv_no}: опишите, что с ней не так`);
      const [u] = await tx`select * from wh.units where id = ${l.unit_id} for update`;
      const to = cond ?? u.condition;
      let repairId: string | null = null;
      if (to !== u.condition && ["new", "used", "needs_repair", "in_repair", "broken"].includes(u.condition)) {
        await tx`update wh.units set condition = ${to} where id = ${u.id}`;
      }
      await event(tx, ctx, u.id, i.id, "back", `Возврат по выдаче №${i.number}` + (comment ? ": " + comment : ""), { from: to !== u.condition ? u.condition : null, to: to !== u.condition ? to : null, photo });
      if (to === "needs_repair" || to === "broken") {
        const [open] = await tx`select id from wh.repairs where unit_id = ${u.id} and status in ('open','in_work')`;
        if (!open) {
          const r = await createRepairTx(tx, ctx, { unit: u.id, problem: `После возврата по выдаче №${i.number}: ${comment}`, photo });
          repairs.push({ inv_no: u.inv_no, number: r.number, id: r.id }); repairId = r.id;
        }
      }
      await tx`update wh.issue_lines set closed_at = now(), close_kind = 'returned', return_condition = ${to}, return_note = ${comment},
        return_photo = ${photo}, closed_by = ${ctx.userId}, repair_id = ${repairId} where id = ${l.id}`;
    }
    await closeIfDone(tx, i.id);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "return", objectType: "issue", objectId: i.id,
                      after: { units: lines.map((l: any) => l.inv_no), repairs: repairs.map((r) => r.number) } });
    return { id: i.id, returned: lines.length, repairs };
  });
}

/** Передать технику другому сотруднику или на другой объект, не возвращая на склад */
export async function transferIssue(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "storekeeper");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.status !== "open") throw new HttpError(409, "issue_closed", "По этой выдаче всё уже возвращено");
    const lines = await openLines(tx, i, b?.units);
    if ((b?.user_id ?? null) === i.user_id && (b?.site_id ?? null) === i.site_id) throw new HttpError(400, "same_holder", "Техника уже у этого держателя");
    for (const l of lines) await tx`update wh.issue_lines set closed_at = now(), close_kind = 'transferred', closed_by = ${ctx.userId} where id = ${l.id}`;
    const units = [];
    for (const l of lines) { const [u] = await tx`select u.*, i.name from wh.units u join core.items i on i.id = u.item_id where u.id = ${l.unit_id} for update of u`; units.push(u); }
    const n = await openIssueTx(tx, ctx, { user_id: b?.user_id, site_id: b?.site_id, due_back: b?.due_back !== undefined ? b.due_back : day(i.due_back), note: b?.note }, i.id, units);
    await closeIfDone(tx, i.id);
    return n;
  });
}

/** Утеряно: выдача по единице закрывается, единица остаётся на остатке, пока управляющий её не спишет */
export async function markLost(sql: Sql, ctx: Ctx, id: string, b: any) {
  requireRole(ctx, "manager");
  const comment = note(b?.note);
  if (!comment) throw new HttpError(400, "no_note", "Опишите, что случилось");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.status !== "open") throw new HttpError(409, "issue_closed", "По этой выдаче всё уже возвращено");
    const lines = await openLines(tx, i, b?.units);
    for (const l of lines) {
      await tx`update wh.issue_lines set closed_at = now(), close_kind = 'lost', return_note = ${comment}, closed_by = ${ctx.userId} where id = ${l.id}`;
      await event(tx, ctx, l.unit_id, i.id, "lost", `Утеряна по выдаче №${i.number}: ${comment}`);
    }
    await closeIfDone(tx, i.id);
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "lost", objectType: "issue", objectId: i.id,
                      after: { units: lines.map((l: any) => l.inv_no), note: comment } });
    return { id: i.id, lost: lines.map((l: any) => l.inv_no) };
  });
}

/** Сотрудник подтверждает получение со своего телефона. Подтвердить может только тот, кому выдано */
export async function ackIssue(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "cashier");
  return inTx(sql, async (tx) => {
    const i = await lockIssue(tx, ctx, id);
    if (i.user_id !== ctx.userId) throw new HttpError(403, "not_yours", "Подтвердить получение может только тот, кому выдано");
    if (i.ack_at) return { id: i.id, ack_at: i.ack_at, already: true };
    const [r] = await tx`update wh.issues set ack_at = now() where id = ${i.id} returning ack_at`;
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "wh", action: "ack", objectType: "issue", objectId: i.id, after: { number: Number(i.number) } });
    return { id: i.id, ack_at: r.ack_at };
  });
}

// ---------- просмотр ----------

const overdueSql = (sql: Sql) => sql`(i.due_back is not null and i.due_back < (now() at time zone ${TZ})::date)`;

/**
 * Что сейчас на руках: по единице на строку. Кассир и любой сотрудник видят только своё (mine).
 * Фильтры: user_id, site_id, overdue=1, q (номер, название).
 */
export async function onHand(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const mine = q.get("mine") === "1" || RANK[ctx.role] < RANK.storekeeper;
  const uid = mine ? ctx.userId : q.get("user_id"), sid = q.get("site_id"), overdue = q.get("overdue") === "1";
  if ((uid && !isUuid(uid)) || (sid && !isUuid(sid))) throw new HttpError(400, "bad_filter", "Неверный фильтр");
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
  return rows.map((r: any) => ({ issue_id: r.issue_id, number: Number(r.number), issued_at: r.issued_at, due_back: day(r.due_back), ack_at: r.ack_at,
    overdue: r.overdue, user_id: r.user_id, user: r.user_name, site_id: r.site_id, site: r.site, unit_id: r.unit_id, inv_no: r.inv_no,
    serial_no: r.serial_no, condition: r.condition, name: r.name, code: r.code, warehouse: r.warehouse,
    ...(seeCost ? { cost: r.cost == null ? null : Number(r.cost) } : {}) }));
}

/** Кто что держит: по сотрудникам и объектам — сколько единиц, сколько просрочено, на какую сумму */
export async function holders(sql: Sql, ctx: Ctx) {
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
  return rows.map((r: any) => ({ user_id: r.user_id || null, user: r.user_name, site_id: r.site_id || null, site: r.site, units: Number(r.units),
    overdue: Number(r.overdue), not_ack: Number(r.not_ack), since: r.since, ...(seeCost ? { cost: Number(r.cost) } : {}) }));
}

export async function listIssues(sql: Sql, ctx: Ctx, q: URLSearchParams) {
  requireRole(ctx, "cashier");
  const status = q.get("status") ?? "open";
  if (!["open", "closed", "all"].includes(status)) throw new HttpError(400, "bad_status", "Статус: open, closed или all");
  const mine = q.get("mine") === "1" || RANK[ctx.role] < RANK.storekeeper;
  const uid = mine ? ctx.userId : q.get("user_id"), sid = q.get("site_id");
  if ((uid && !isUuid(uid)) || (sid && !isUuid(sid))) throw new HttpError(400, "bad_filter", "Неверный фильтр");
  const rows = await sql`
    select i.id, i.number, i.status, i.issued_at, i.due_back, i.ack_at, i.closed_at, i.note, us.name as user_name, s.name as site, ib.name as issued_by,
      (select count(*) from wh.issue_lines l where l.issue_id = i.id) as units,
      (select count(*) from wh.issue_lines l where l.issue_id = i.id and l.closed_at is null) as on_hand,
      (i.status = 'open' and ${overdueSql(sql)}) as overdue
    from wh.issues i left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id left join core.users ib on ib.id = i.issued_by
    where i.tenant_id = ${ctx.tenantId} and (${status} = 'all' or i.status = ${status})
      and (${uid}::uuid is null or i.user_id = ${uid}::uuid) and (${sid}::uuid is null or i.site_id = ${sid}::uuid)
    order by i.number desc limit 500`;
  return rows.map((r: any) => ({ id: r.id, number: Number(r.number), status: r.status, issued_at: r.issued_at, due_back: day(r.due_back), ack_at: r.ack_at,
    closed_at: r.closed_at, note: r.note, user: r.user_name, site: r.site, issued_by: r.issued_by, units: Number(r.units), on_hand: Number(r.on_hand), overdue: r.overdue }));
}

export async function getIssue(sql: Sql, ctx: Ctx, id: string) {
  requireRole(ctx, "cashier");
  if (!isUuid(id)) throw new HttpError(404, "not_found", "Выдача не найдена");
  const [i] = await sql`
    select i.*, us.name as user_name, s.name as site, ib.name as issued_by_name, f.number as from_number, ${overdueSql(sql)} as overdue_now
    from wh.issues i left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id
      left join core.users ib on ib.id = i.issued_by left join wh.issues f on f.id = i.from_issue_id
    where i.tenant_id = ${ctx.tenantId} and i.id = ${id}`;
  if (!i) throw new HttpError(404, "not_found", "Выдача не найдена");
  if (RANK[ctx.role] < RANK.storekeeper && i.user_id !== ctx.userId) throw new HttpError(404, "not_found", "Выдача не найдена");
  const lines = await sql`
    select l.unit_id, u.inv_no, u.serial_no, u.condition, it.name, w.name as warehouse, l.closed_at, l.close_kind, l.return_condition, l.return_note,
      l.return_photo is not null as has_photo, cb.name as closed_by, r.id as repair_id, r.number as repair_number,
      (select n.id from wh.issues n where n.from_issue_id = l.issue_id and exists (select 1 from wh.issue_lines x where x.issue_id = n.id and x.unit_id = l.unit_id)) as next_issue_id
    from wh.issue_lines l join wh.units u on u.id = l.unit_id join core.items it on it.id = u.item_id left join wh.warehouses w on w.id = l.warehouse_id
      left join core.users cb on cb.id = l.closed_by left join wh.repairs r on r.id = l.repair_id
    where l.issue_id = ${i.id} order by u.inv_no`;
  return {
    id: i.id, number: Number(i.number), status: i.status, user_id: i.user_id, user: i.user_name, site_id: i.site_id, site: i.site,
    due_back: day(i.due_back), overdue: i.status === "open" && i.overdue_now, note: i.note, issued_at: i.issued_at, issued_by: i.issued_by_name,
    ack_at: i.ack_at, closed_at: i.closed_at, from_issue_id: i.from_issue_id, from_number: i.from_number == null ? null : Number(i.from_number),
    can_ack: i.user_id === ctx.userId && !i.ack_at,
    lines: lines.map((l: any) => ({ unit_id: l.unit_id, inv_no: l.inv_no, serial_no: l.serial_no, condition: l.condition, name: l.name, warehouse: l.warehouse,
      closed_at: l.closed_at, close_kind: l.close_kind, return_condition: l.return_condition, return_note: l.return_note, has_photo: l.has_photo,
      closed_by: l.closed_by, repair_id: l.repair_id, repair_number: l.repair_number == null ? null : Number(l.repair_number), next_issue_id: l.next_issue_id })),
  };
}

/** Для главной: сколько на руках и сколько просрочено (у кассира — только своё) */
export async function dashboardCounts(sql: Sql, ctx: Ctx) {
  const mine = RANK[ctx.role] < RANK.storekeeper ? ctx.userId : null;
  const [t] = await sql`select count(*) as on_hand, count(*) filter (where ${overdueSql(sql)}) as overdue,
      count(distinct i.id) filter (where i.user_id = ${ctx.userId} and i.ack_at is null) as to_ack
    from wh.issue_lines l join wh.issues i on i.id = l.issue_id
    where i.tenant_id = ${ctx.tenantId} and l.closed_at is null and (${mine}::uuid is null or i.user_id = ${mine}::uuid)`;
  return { issued_on_hand: Number(t.on_hand), issued_overdue: Number(t.overdue), issued_to_ack: Number(t.to_ack) };
}

/** Текущий держатель единицы — для карточки и проверок */
export async function holderOfUnit(sql: Sql, unitId: string) {
  const [h] = await sql`select i.id, i.number, i.due_back, i.issued_at, i.ack_at, us.name as user_name, s.name as site, ${overdueSql(sql)} as overdue
    from wh.issue_lines l join wh.issues i on i.id = l.issue_id left join core.users us on us.id = i.user_id left join wh.sites s on s.id = i.site_id
    where l.unit_id = ${unitId} and l.closed_at is null`;
  return h ? { issue_id: h.id, number: Number(h.number), user: h.user_name, site: h.site, due_back: day(h.due_back), issued_at: h.issued_at, ack_at: h.ack_at, overdue: h.overdue } : null;
}
