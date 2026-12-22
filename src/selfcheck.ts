// Проверка развёрнутого сервиса: приёмка, продажа по тех. карте, повтор чека, возврат, отмена.
// Создаёт свои данные с уникальным суффиксом, поэтому её можно запускать повторно.
export async function runSmoke(BASE: string, TOKEN: string, log: (s: string) => void = console.log): Promise<number> {
  BASE = BASE.replace(/\/$/, "");
  const s = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  const W = "/api/wh/v1", C = "/api/core/v1";
  let fails = 0;

  async function call(method: string, path: string, body?: unknown) {
    const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data: any; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
  async function ok(method: string, path: string, body?: unknown) {
    const r = await call(method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }
  function check(name: string, got: unknown, want: unknown) {
    const pass = JSON.stringify(got) === JSON.stringify(want);
    if (!pass) fails++;
    log(`${pass ? "OK  " : "FAIL"} ${name}: ${JSON.stringify(got)}${pass ? "" : " ожидалось " + JSON.stringify(want)}`);
  }
  const stockOf = async (wh: string, item: string) => {
    const rows = await ok("GET", `${W}/stock?warehouse_id=${wh}&item=${item}`);
    return rows.length ? { qty: rows[0].qty, cost: Number(rows[0].cost) } : { qty: "0.000", cost: 0 };
  };

  const health = (await call("GET", "/health")).data;
  check("health", health.ok, true);
  log(`     сборка ${health.build}`);
  check("без токена 401", (await fetch(BASE + `${W}/stock`)).status, 401);
  const co = await ok("POST", `${C}/companies`, { name: `Smoke ${s}` });
  const loc = await ok("POST", `${C}/locations`, { company_id: co.id, code: `loc-${s}`, name: `Точка ${s}` });
  const wh = await ok("POST", `${W}/warehouses`, { company_id: co.id, location_id: loc.id, name: `Склад ${s}`, kind: "store", sales_default: true });
  const sup = await ok("POST", `${C}/partners`, { name: `Поставщик ${s}` });
  await ok("POST", `${C}/items`, { code: `keg-${s}`, name: "Пиво разливное", kind: "goods", base_uom: "l", is_alcohol: true });
  await ok("POST", `${C}/items`, { code: `b05-${s}`, name: "Пиво 0,5", kind: "dish", base_uom: "pcs" });
  await ok("PUT", `${W}/recipes/b05-${s}`, { valid_from: "2026-01-01T00:00:00Z", yield_qty: 1, lines: [{ item: `keg-${s}`, qty_net: "0.5", qty_gross: "0.52" }] });

  check("сообщения об ошибках по-русски", (await call("POST", `${W}/docs`, { type: "write_off" })).data.message, "В документе нет строк");
  const d = await ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh.id, partner_id: sup.id, lines: [{ item: `keg-${s}`, qty: 30, price: 300 }] });
  await ok("POST", `${W}/docs/${d.id}/post`);
  check("приёмка 30 л по 3 ман", await stockOf(wh.id, `keg-${s}`), { qty: "30.000", cost: 9000 });

  const sale = { source: "pos", external_id: `S-${s}`, location_id: `loc-${s}`, lines: [{ product_id: `b05-${s}`, qty: 2 }] };
  await ok("POST", `${W}/sales`, sale);
  check("продажа 2 × 0,5 (1,04 л с пеной)", await stockOf(wh.id, `keg-${s}`), { qty: "28.960", cost: 8688 });
  const again = await call("POST", `${W}/sales`, sale);
  check("повтор того же чека не списывает второй раз", [again.status < 300, await stockOf(wh.id, `keg-${s}`)], [true, { qty: "28.960", cost: 8688 }]);
  check("тот же номер чека с другими строками — 409", (await call("POST", `${W}/sales`, { ...sale, lines: [{ product_id: `b05-${s}`, qty: 3 }] })).status, 409);
  await ok("POST", `${W}/sales/pos/S-${s}/returns`, { external_id: `R-${s}`, lines: [{ product_id: `b05-${s}`, qty: 1 }] });
  check("возврат 1 шт.", await stockOf(wh.id, `keg-${s}`), { qty: "29.480", cost: 8844 });
  check("отмена чека с возвратом — 409", (await call("DELETE", `${W}/sales/pos/S-${s}`)).status, 409);

  const sale2 = { ...sale, external_id: `S2-${s}` };
  await ok("POST", `${W}/sales`, sale2);
  await ok("DELETE", `${W}/sales/pos/S2-${s}`);
  check("продажа и её отмена возвращают остаток", await stockOf(wh.id, `keg-${s}`), { qty: "29.480", cost: 8844 });

  // отчёты и импорт
  const today = new Date().toISOString().slice(0, 10);
  const period = `from=${today}T00:00:00Z&to=${today}T23:59:59Z`;
  check("маржа за сегодня", (await ok("GET", `${W}/reports/margin?${period}`)).length > 0, true);
  check("план-факт за сегодня", (await ok("GET", `${W}/reports/plan-fact?warehouse_id=${wh.id}&${period}`))[0]?.plan_qty, "0.520");
  const tpl = await fetch(BASE + `${C}/import/template`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const file = Buffer.from(await tpl.arrayBuffer()).toString("base64");
  const dry = await call("POST", `${C}/import`, { file, dry_run: true, warehouse_id: wh.id });
  check("пробный импорт шаблона", [dry.status, dry.data?.dry_run], [200, true]);
  const xl = await fetch(BASE + `${W}/reports/write-offs?${period}&format=xlsx`, { headers: { authorization: `Bearer ${TOKEN}` } });
  check("выгрузка в Excel", xl.headers.get("content-type")?.includes("spreadsheetml"), true);

  const pageRes = await fetch(BASE + "/");
  const pageHtml = await pageRes.text();
  check("экраны открываются", [pageRes.status, pageHtml.includes("<title>Склад QR ERP</title>")], [200, true]);
  const docsList = (await call("GET", `${W}/docs?warehouse_id=${wh.id}&type=receipt`)).data;
  check("список документов для экрана", Array.isArray(docsList) && docsList.length === 1 && docsList[0].status === "posted", true);

  const po = await ok("POST", `${W}/purchase-orders`, { partner_id: sup.id, warehouse_id: wh.id, lines: [{ item: `keg-${s}`, qty: 10, price: 300 }] });
  const got = await ok("POST", `${W}/purchase-orders/${po.id}/receive`, { lines: [{ item: `keg-${s}`, qty: 4 }] });
  check("заказ поставщику принят частично", [got.state, await stockOf(wh.id, `keg-${s}`)], ["partial", { qty: "33.480", cost: 10044 }]);
  const dash = await ok("GET", `${W}/dashboard?warehouse_id=${wh.id}`);
  check("главная страница", [dash.days.length, dash.tiles.open_orders], [14, 1]);
  const mv = await ok("GET", `${W}/moves?warehouse_id=${wh.id}&limit=1`);
  check("журнал движений", [mv.length, mv[0]?.doc_type], [1, "receipt"]);

  await ok("POST", "/api/core/v1/items", { code: `tool-${s}`, name: `Smoke перфоратор ${s}`, kind: "goods", base_uom: "pcs", track_units: true });
  const ud = await ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh.id, partner_id: sup.id,
    lines: [{ item: `tool-${s}`, qty: 1, price: 250, units: [{ serial_no: `SN-${s}` }] }] });
  await ok("POST", `${W}/docs/${ud.id}/post`);
  const [unit] = await ok("GET", `${W}/units?q=SN-${s}`);
  await ok("POST", `${W}/units/${unit.id}/condition`, { condition: "needs_repair", reason: "самопроверка" });
  const known = await ok("GET", `${W}/reasons`);
  if (!known.length) await ok("POST", `${W}/reasons`, { code: "damage", name: "Поломка" });
  const reason = known[0]?.code ?? "damage";
  const wo = await call("POST", `${W}/units/${unit.id}/write-off`, { reason });
  const back = await ok("GET", `${W}/units/${unit.id}`);
  check("единица техники: приёмка, ремонт, списание", [unit.condition, wo.status, back.condition, back.events.map((e: any) => e.kind), await stockOf(wh.id, `tool-${s}`)],
    ["new", 201, "written_off", ["written_off", "condition", "created"], { qty: "0.000", cost: 0 }]);

  const rd = await ok("POST", `${W}/docs`, { type: "receipt", warehouse_to: wh.id, partner_id: sup.id, lines: [{ item: `tool-${s}`, qty: 1, price: 250, units: [{ serial_no: `SN2-${s}` }] }] });
  await ok("POST", `${W}/docs/${rd.id}/post`);
  const [u2] = await ok("GET", `${W}/units?q=SN2-${s}`);
  const rep = await ok("POST", `${W}/repairs`, { unit: u2.id, problem: "самопроверка ремонта" });
  const cond1 = (await ok("GET", `${W}/units/${u2.id}`)).condition;
  await ok("POST", `${W}/repairs/${rep.id}/start`, { performer: "own" });
  await ok("POST", `${W}/repairs/${rep.id}/finish`, { result: "проверено", condition: "used" });
  const plan = await ok("POST", `${W}/maintenance/plans`, { item: `tool-${s}`, name: "Smoke ТО", every_days: 1, warn_days: 5 });
  const due = await ok("GET", `${W}/maintenance/due`);
  await ok("PATCH", `${W}/maintenance/plans/${plan.id}`, { active: false });
  check("ремонт и ТО: заявка, закрытие, кому пора на ТО", [cond1, (await ok("GET", `${W}/units/${u2.id}`)).condition, (await ok("GET", `${W}/repairs/${rep.id}`)).status,
    due.some((d: any) => d.unit_id === u2.id && d.plan === "Smoke ТО")], ["needs_repair", "used", "done", true]);

  const site = await ok("POST", `${W}/sites`, { name: `Smoke объект ${s}` });
  const iss = await ok("POST", `${W}/issues`, { units: [u2.id], site_id: site.id, due_back: "2000-01-01" });
  const heldBy = (await ok("GET", `${W}/units/${u2.id}`)).holder?.site;
  const overdueNow = (await ok("GET", `${W}/issues/on-hand?site_id=${site.id}&overdue=1`)).length;
  const ret = await ok("POST", `${W}/issues/${iss.id}/return`, { lines: [{ unit: u2.id, condition: "used" }] });
  await ok("PATCH", `${W}/sites/${site.id}`, { active: false });
  check("выдача на объект и возврат", [heldBy, overdueNow, ret.returned, (await ok("GET", `${W}/units/${u2.id}`)).holder, (await ok("GET", `${W}/issues/${iss.id}`)).status],
    [`Smoke объект ${s}`, 1, 1, null, "closed"]);

  return fails;
}
