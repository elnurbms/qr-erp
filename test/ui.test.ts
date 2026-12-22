// Экраны: страница запускается в happy-dom против настоящего сервера и проходит основные сценарии,
// как это сделал бы человек: вход, приёмка со штрихкодом, остатки, перемещение и приём, инвентаризация, отчёт, права кассира.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { Browser } from "happy-dom";
import { freshDb, world, stock, invariants } from "./helpers";
import { makeHandler } from "../src/http";

let sql: any, w: any, server: any, base: string;
const browser = new Browser({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } as any });

beforeAll(async () => {
  sql = await freshDb();
  w = await world(sql);
  server = Bun.serve({ port: 0, fetch: makeHandler(sql) });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await browser.close();
  server.stop(true);
  expect(await invariants(sql)).toEqual({ bad: 0, badBatch: 0, orphan: 0, posCostNeg: 0 });
  await sql.close();
});

async function open(token?: string) {
  const tab = browser.newPage();
  await tab.goto(base + "/");
  const page = new Page(tab);
  page.win.confirm = () => true;
  await page.idle();
  if (token) {
    page.doc.querySelector("input[type=password]").value = token;
    page.doc.querySelector("form").dispatchEvent(new page.win.Event("submit", { bubbles: true, cancelable: true }));
    await page.idle();
  }
  return page;
}

class Page {
  constructor(public tab: any) {}
  get win() { return this.tab.mainFrame.window; }
  get doc() { return this.win.document; }
  async waitText(t: string, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (this.text().includes(t)) return true; await Bun.sleep(50); } return false; }
  async idle(ms = 60) { for (let i = 0; i < 3; i++) { await this.tab.waitUntilComplete(); await Bun.sleep(ms); } }
  text() {
    const t = this.doc.querySelector("#app").textContent as string;
    if (/\bnull\b|undefined|\[object |<\/?(div|h2|label|table)/.test(t)) { const m = t.match(/\bnull\b|undefined|\[object |<\/?(div|h2|label|table)/)!; throw new Error("На странице служебный текст: …" + t.slice(Math.max(0, m.index! - 120), m.index! + 60)); }
    return t;
  }
  async go(hash: string) { this.win.location.hash = hash; await this.idle(); }
  buttons(label: string) { return [...this.doc.querySelectorAll("button")].filter((b: any) => b.textContent.trim() === label); }
  async click(label: string, i = 0) { const b = this.buttons(label)[i]; if (!b) throw new Error("Нет кнопки " + label + " в: " + this.text().slice(0, 400)); b.click(); await this.idle(); }
  field(label: string): any {
    const l = [...this.doc.querySelectorAll("label")].find((x: any) => x.firstChild?.textContent?.trim() === label);
    if (!l) throw new Error("Нет поля " + label);
    return l.querySelector("input,select,textarea");
  }
  async set(el: any, value: string) { el.value = value; el.dispatchEvent(new this.win.Event("input", { bubbles: true })); el.dispatchEvent(new this.win.Event("change", { bubbles: true })); await this.idle(); }
  async pick(term: string, i = 0) {
    const inp = [...this.doc.querySelectorAll(".pick input")][i] as any;
    inp.value = term; inp.dispatchEvent(new this.win.Event("input", { bubbles: true }));
    await Bun.sleep(300); await this.idle();
    inp.dispatchEvent(new this.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await this.idle();
  }
  errors() { return [...this.doc.querySelectorAll(".msg.bad")].map((m: any) => m.textContent); }
}

test("без токена — вход; неверный токен не пускает; верный пускает и запоминается", async () => {
  const p = await open();
  expect(p.text()).toContain("Войдите с токеном доступа");
  p.doc.querySelector("input[type=password]").value = "wrong";
  p.doc.querySelector("form").dispatchEvent(new p.win.Event("submit", { bubbles: true, cancelable: true }));
  await p.idle();
  expect(p.text()).toContain("Неверный токен");
  p.doc.querySelector("input[type=password]").value = w.t.token;
  p.doc.querySelector("form").dispatchEvent(new p.win.Event("submit", { bubbles: true, cancelable: true }));
  await p.idle();
  expect(p.text()).toContain("Тестовая группа");
  expect(p.text()).toContain("Добрый день, Владелец");
  expect(p.text()).toContain("Последние 14 дней");
  expect(p.win.localStorage.getItem("qrerp_token")).toBe(w.t.token);
  await p.go("#stock");
  expect(p.text()).toContain("На складе пока ничего нет");
});

test("приёмка: поиск, штрихкод ящика, упаковка, цена, проведение; остатки на экране", async () => {
  const p = await open(w.t.token);
  await p.go("#newdoc/receipt");
  expect(p.text()).toContain("Новый документ: Приёмка");
  await p.set(p.field("Склад"), w.wh.id);
  await p.set(p.field("Поставщик"), w.sup.id);
  await p.pick("разлив");                     // поиск по названию
  await p.pick("14690000000019");             // штрихкод ящика Efes
  const lines = [...p.doc.querySelectorAll(".lines .ln")];
  expect(lines.length).toBe(2);
  expect(lines[1].textContent).toContain("Efes 0,5 бут.");
  expect((lines[1].querySelectorAll("select")[0] as any).selectedOptions[0].textContent).toContain("Ящик 20");
  // без цены не проводится
  await p.click("Провести");
  expect(p.errors().join()).toContain("Укажите цену для «Пиво разливное»");
  const [q0, pr0] = [...lines[0].querySelectorAll("input")] as any[];
  await p.set(q0, "60"); await p.set(pr0, "3,00");
  const [q1, pr1] = [...lines[1].querySelectorAll("input")] as any[];
  await p.set(q1, "2"); await p.set(pr1, "24.00");
  expect(p.text()).toContain("Сумма: 228,00 ₼");
  await p.click("Провести");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toMatch(/Приёмка №\d+/);
  expect(p.text()).toContain("Проведён");
  expect(await stock(sql, w.wh.id, "beer-keg")).toEqual({ qty: "60.000", cost: 18000 });
  expect(await stock(sql, w.wh.id, "efes-05")).toEqual({ qty: "40.000", cost: 4800 });
  await p.go("#stock");
  await p.set(p.field("Склад"), w.wh.id);
  expect(p.text()).toContain("Пиво разливное");
  expect(p.text()).toContain("228,00 ₼");
});

test("перемещение и приём с недостачей", async () => {
  const p = await open(w.t.token);
  await p.go("#newdoc/transfer");
  await p.set(p.field("Откуда"), w.wh.id);
  await p.set(p.field("Куда"), w.wh2.id);
  await p.pick("beer-keg");
  await p.set(p.doc.querySelector(".lines .ln input"), "10");
  await p.click("Провести");
  expect(p.text()).toContain("Перемещение №");
  const c = await open(w.cashier.token);       // кассир принимает
  await c.go(p.win.location.hash);
  const inp = c.doc.querySelector("td.n input");
  await c.set(inp, "9.5");
  await c.click("Принять на склад");
  expect(c.errors()).toEqual([]);
  expect(await stock(sql, w.wh2.id, "beer-keg")).toEqual({ qty: "9.500", cost: 2850 });
  expect(c.text()).not.toContain("Принять на склад");
});

test("кассир: нет справочников, загрузки и себестоимости; списание не создаёт", async () => {
  const c = await open(w.cashier.token);
  const nav = c.doc.querySelector("nav").textContent;
  await c.go("#stock");
  expect(nav).toContain("Остатки");
  expect(nav).not.toContain("Справочники");
  expect(nav).not.toContain("Загрузка");
  expect(nav).not.toContain("Сотрудники");
  await c.set(c.field("Склад"), w.wh.id);
  expect(c.text()).toContain("Пиво разливное");
  expect(c.text()).not.toContain("Себестоимость");
  await c.go("#docs");
  expect(c.buttons("Списание").length).toBe(0);
});

test("списание: черновик кладовщиком нельзя провести без причины; управляющий проводит", async () => {
  const m = await open(w.manager.token);
  await m.go("#newdoc/write_off");
  await m.set(m.field("Склад"), w.wh.id);
  await m.pick("beer-keg");
  await m.click("Провести");
  expect(m.errors().join()).toContain("Выберите причину списания");
  await m.set(m.field("Причина"), "foam");
  await m.set(m.doc.querySelector(".lines .ln input"), "0,5");
  await m.click("Провести");
  expect(m.errors()).toEqual([]);
  expect(await stock(sql, w.wh.id, "beer-keg")).toEqual({ qty: "49.500", cost: 14850 });
  await m.click("Отменить документ");
  expect(m.text()).toContain("Отменён");
  expect(await stock(sql, w.wh.id, "beer-keg")).toEqual({ qty: "50.000", cost: 15000 });
});

test("инвентаризация: подсчёт по частям, разница, завершение", async () => {
  const p = await open(w.t.token);
  await p.go("#counts");
  await p.set(p.field("Склад"), w.wh.id);
  await p.click("Начать");
  expect(p.text()).toContain("Пока ничего не посчитано");
  await p.pick("efes");
  await p.set(p.doc.querySelector("td.n input"), "38");
  await p.click("Сохранить подсчёт");
  expect(p.text()).toContain("По учёту");
  expect(p.text()).toContain("-2");
  await p.click("Завершить инвентаризацию");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("Завершена");
  expect(await stock(sql, w.wh.id, "efes-05")).toEqual({ qty: "38.000", cost: 4560 });
});

test("отчёты: итоги инвентаризаций за месяц и карточка товара из остатков", async () => {
  const p = await open(w.t.token);
  await p.go("#reports/count-results");
  expect(p.text()).toContain("Недостача");
  expect(p.text()).toContain("2,40 ₼");
  await p.go("#reports/item-card?item=efes-05&warehouse_id=" + w.wh.id);
  expect(p.text()).toContain("Приёмка");
  expect(p.text()).toContain("Итог инвентаризации");
});

test("справочники: новый товар с упаковкой; сотрудник с токеном показывается один раз", async () => {
  const p = await open(w.t.token);
  await p.go("#catalog/items");
  await p.set(p.field("Код"), "chips");
  await p.set(p.field("Название"), "Чипсы <b>острые</b>");
  await p.set(p.field("Упаковка"), "Коробка");
  await p.set(p.field("Сколько в упаковке"), "24");
  await p.click("Добавить товар");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("Чипсы <b>острые</b>");           // показано как текст
  expect(p.doc.querySelector("main b")).toBeNull();             // а не как разметка
  await p.go("#users");
  await p.set(p.field("Имя"), "Новый кассир");
  await p.click("Добавить и получить токен");
  const tok = p.doc.querySelector("input[readonly]").value;
  expect(tok.length).toBeGreaterThan(30);
  const n = await open(tok);
  expect(n.text()).toContain("Новый кассирКассир");
  expect(n.text()).not.toContain("Поставщики и долги");
});

test("заказ поставщику: создание, приёмка частями, долг и оплата", async () => {
  const p = await open(w.t.token);
  await p.go("#neworder");
  await p.set(p.field("Поставщик"), w.sup2.id);
  await p.set(p.field("Склад"), w.wh2.id);
  await p.pick("bread");
  const [q, pr] = [...p.doc.querySelectorAll(".lines .ln input")] as any[];
  await p.set(q, "10"); await p.set(pr, "1,20");
  expect(p.text()).toContain("Сумма: 12,00 ₼");
  await p.click("Создать заказ");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("Заказ поставщику №");
  expect(p.text()).toContain("Заказан");
  const [rq] = [...p.doc.querySelectorAll("td.n input")] as any[];
  await p.set(rq, "6");
  await p.click("Принять на склад");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("Пришёл частично");
  expect(await stock(sql, w.wh2.id, "bread")).toEqual({ qty: "6.000", cost: 720 });
  await p.click("Принять на склад");
  expect(p.text()).toContain("Пришёл");
  expect(await stock(sql, w.wh2.id, "bread")).toEqual({ qty: "10.000", cost: 1200 });
  await p.go("#partner/" + w.sup2.id);
  expect(p.text()).toContain("Мы должны");
  expect(p.text()).toContain("12,00 ₼");
  await p.set(p.field("Сумма, ₼"), "5");
  await p.click("Записать оплату");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Оплачено5,00 ₼")).toBe(true);
  expect(p.text()).toContain("Мы должны7,00 ₼");
  await p.go("#home");
  expect(p.text()).toContain("Долг поставщикам");
  expect(p.text()).toContain("Открытые заказы");
});

test("карточка товара: цена продажи, наценка, розничная сумма в остатках", async () => {
  const p = await open(w.t.token);
  await p.go("#item/" + w.bread.id);
  expect(p.text()).toContain("Цена продажи");
  await p.set(p.field("Цена продажи за kg, ₼"), "2.40");
  await p.click("Сохранить");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("2,40 ₼");
  expect(p.text()).toContain("100%");
  await p.go("#stock");
  await p.set(p.field("Склад"), w.wh2.id);
  expect(p.text()).toContain("24,00 ₼");
  await p.go("#items");
  expect(p.text()).toContain("Хлеб");
});

test("журнал: движения с фильтром по складу, действия сотрудников; кассиру без вкладки действий", async () => {
  const p = await open(w.t.token);
  await p.go("#journal");
  expect(p.text()).toContain("Журнал движений");
  expect(p.text()).toContain("Приёмка №");
  expect(p.text()).toContain("Nərimanov → Yasamal");
  expect(p.text()).toContain("+60 l");
  await p.set(p.field("Склад"), w.wh2.id);
  expect(p.text()).not.toContain("Приёмка №1 ");
  expect(p.text()).toContain("Приём перемещения");
  await p.click("Действия сотрудников");
  expect(p.text()).toContain("провёл");
  expect(p.text()).toContain("Кассир");
  const c = await open(w.cashier.token);
  await c.go("#journal");
  expect(c.text()).toContain("Приёмка №");
  expect(c.buttons("Действия сотрудников").length).toBe(0);
  expect(c.text()).not.toContain("₼");
});

test("техника: приёмка с серийными номерами, смена состояния, перемещение по номеру, списание", async () => {
  await w.api.ok("POST", "/api/core/v1/items", { code: "mower", name: "Газонокосилка Stihl", kind: "goods", base_uom: "pcs", track_units: true });
  const p = await open(w.t.token);
  await p.go("#newdoc/receipt");
  await p.set(p.field("Склад"), w.wh.id);
  await p.set(p.field("Поставщик"), w.sup.id);
  await p.pick("mower");
  const ln = p.doc.querySelector(".lines .ln");
  const [q, pr] = [...ln.querySelectorAll("input")] as any[];
  await p.set(q, "2"); await p.set(pr, "450");
  await p.set(ln.querySelector("textarea"), "ST-1\nST-2");
  await p.click("Провести");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("INV-000001, INV-000002");
  await p.go("#units");
  expect(p.text()).toContain("Газонокосилка Stihl");
  expect(p.text()).toContain("s/n ST-1");
  await p.go("#unit/INV-000001");
  await p.set(p.field("Новое состояние"), "needs_repair");
  await p.set(p.field("Причина"), "Не заводится");
  await p.click("Сменить");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Не заводится")).toBe(true);
  expect(p.text()).toContain("Требует ремонта");
  await p.go("#newdoc/transfer");
  await p.set(p.field("Откуда"), w.wh.id);
  await p.set(p.field("Куда"), w.wh2.id);
  await p.pick("mower");
  expect(await p.waitText("Отметьте, какие единицы")).toBe(true);
  const cbs = [...p.doc.querySelectorAll(".lines input[type=checkbox]")] as any[];
  expect(cbs.length).toBe(2);
  cbs[1].checked = true; cbs[1].dispatchEvent(new p.win.Event("change", { bubbles: true })); await p.idle();
  await p.click("Провести");
  expect(p.errors()).toEqual([]);
  expect(p.text()).toContain("INV-000002");
  await p.go("#unit/INV-000001");
  await p.set(p.field("Причина списания"), "damage");
  await p.click("Списать единицу");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Списано")).toBe(true);
  expect(await stock(sql, w.wh.id, "mower")).toEqual({ qty: "0.000", cost: 0 });
});

test("ремонт и ТО: заявка из карточки, подрядчик, запчасти, закрытие, долг; график ТО", async () => {
  await w.api.ok("POST", "/api/core/v1/items", { code: "pump", name: "Насос садовый", kind: "goods", base_uom: "pcs", track_units: true });
  await w.api.ok("POST", "/api/core/v1/items", { code: "seal", name: "Сальник насоса", kind: "consumable", base_uom: "pcs" });
  const service = await w.api.ok("POST", "/api/core/v1/partners", { name: "Сервис насосов", kind: "supplier" });
  const d = await w.api.ok("POST", "/api/wh/v1/docs", { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id,
    lines: [{ item: "pump", qty: 1, price: 30000, units: [{ serial_no: "PM-1" }] }, { item: "seal", qty: 5, price: 200 }] });
  await w.api.ok("POST", `/api/wh/v1/docs/${d.id}/post`);
  const [u] = await w.api.ok("GET", "/api/wh/v1/units?q=PM-1");
  const p = await open(w.t.token);
  await p.go("#unit/" + u.inv_no);
  await p.click("Заявка на ремонт");
  expect(await p.waitText("Новая заявка")).toBe(true);
  await p.set(p.field("Описание"), "Не качает воду");
  await p.click("Создать заявку");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Отдать в работу")).toBe(true);
  expect(p.text()).toContain("Требует ремонта");
  await p.set(p.field("Кто чинит"), "contractor");
  await p.set(p.field("Подрядчик"), service.id);
  await p.click("Отдать в работу");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("В работе с")).toBe(true);
  await p.set(p.field("Со склада"), w.wh.id);
  await p.pick("seal");
  await p.click("Списать запчасти");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Сальник насоса")).toBe(true);
  await p.set(p.field("Что сделано"), "Заменили сальник");
  await p.set(p.field("Стоимость работы, ₼"), "25");
  await p.click("Закрыть заявку");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Выполнена")).toBe(true);
  expect(p.text()).toContain("27,00 ₼"); // 25 работа + 2 запчасть
  await p.go("#partner/" + service.id);
  expect(await p.waitText("Работа по заявке")).toBe(true);
  expect(p.text()).toContain("25,00 ₼");
  await p.go("#repairs");
  expect(p.text()).toContain("Заявок нет"); // открытых не осталось
  await p.go("#repairs/plans");
  await p.pick("pump");
  await p.set(p.field("Вид работ"), "Чистка фильтра");
  await p.set(p.field("Каждые, дней"), "30");
  await p.set(p.field("Предупредить за, дней"), "40");
  await p.click("Добавить график");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("каждые 30 дн.")).toBe(true);
  await p.go("#repairs/due");
  expect(await p.waitText("Чистка фильтра")).toBe(true);
  await p.click("Заявка на ТО");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("ТО №")).toBe(true);
  await p.go("#repairs/stats");
  expect(await p.waitText("Насос садовый")).toBe(true);
});

test("выдача и возврат: объект, выдача из карточки, подтверждение сотрудником, возврат с осмотром, список у сотрудника", async () => {
  await w.api.ok("POST", "/api/core/v1/items", { code: "saw", name: "Бензопила Stihl", kind: "goods", base_uom: "pcs", track_units: true });
  const d = await w.api.ok("POST", "/api/wh/v1/docs", { type: "receipt", warehouse_to: w.wh.id, partner_id: w.sup.id,
    lines: [{ item: "saw", qty: 2, price: 40000, units: [{ serial_no: "SW-1" }, { serial_no: "SW-2" }] }] });
  await w.api.ok("POST", `/api/wh/v1/docs/${d.id}/post`);
  const [u1, u2] = await w.api.ok("GET", "/api/wh/v1/units?item=saw");
  const worker = await w.api.ok("POST", "/api/core/v1/users", { name: "Садовник Ровшан", role: "cashier" });
  const p = await open(w.t.token);
  await p.go("#issues/sites");
  await p.set(p.field("Название объекта"), "Парк Нариманова");
  await p.click("Добавить объект");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("Парк Нариманова")).toBe(true);
  await p.go("#unit/" + u1.inv_no);
  await p.click("Выдать сотруднику или на объект");
  expect(await p.waitText("Что выдаём")).toBe(true);
  expect(p.text()).toContain(u1.inv_no);
  await p.set(p.field("Сотрудник"), worker.id);
  const site = (await w.api.ok("GET", "/api/wh/v1/sites")).find((x: any) => x.name === "Парк Нариманова");
  await p.set(p.field("Объект"), site.id);
  await p.set(p.field("Вернуть до"), "2099-05-01");
  const q = p.field("Найти технику");
  q.value = "SW-2"; q.dispatchEvent(new p.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await Bun.sleep(300); await p.idle();
  expect(p.text()).toContain(u2.inv_no);
  await p.click("Оформить выдачу");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("сотрудник ещё не подтвердил")).toBe(true);
  expect(p.text()).toContain("Садовник Ровшан, объект Парк Нариманова");
  // сотрудник со своего телефона видит свою технику и подтверждает
  const pw = await open(worker.token);
  await pw.go("#issues");
  expect(await pw.waitText("Моя техника")).toBe(true);
  expect(pw.text()).toContain("Бензопила Stihl");
  expect(pw.text()).toContain("не подтверждено");
  pw.doc.querySelector("tr.click").click(); await pw.idle();
  await pw.click("Подтверждаю получение");
  expect(pw.errors()).toEqual([]);
  expect(await pw.waitText("подтверждено")).toBe(true);
  // список несданного у сотрудника — со страницы «Сотрудники»
  await p.go("#users");
  expect(await p.waitText("2 ед.")).toBe(true);
  await p.go("#issues/user/" + worker.id);
  expect(await p.waitText("Перед увольнением")).toBe(true);
  expect(p.text()).toContain(u1.inv_no);
  // возврат: одна исправна, вторая сломана — открывается заявка на ремонт
  const iss = (await w.api.ok("GET", "/api/wh/v1/issues?status=open")).find((x: any) => x.user === "Садовник Ровшан");
  await p.go("#issue/" + iss.id);
  const sel = [...p.doc.querySelectorAll("select")].filter((x: any) => [...x.options].some((o: any) => o.value === "needs_repair")) as any[];
  const notes = [...p.doc.querySelectorAll("input[placeholder='Что заметили при осмотре']")] as any[];
  await p.set(sel[1], "broken"); await p.set(notes[1], "Цепь порвана");
  await p.click("Принять возврат отмеченного");
  expect(p.errors()).toEqual([]);
  expect(await p.waitText("всё возвращено")).toBe(true);
  expect(p.text()).toContain("заявка на ремонт №");
  await p.go("#issues/holders");
  expect(await p.waitText("Вся техника на складе")).toBe(true);
});

test("выход забывает токен", async () => {
  const p = await open(w.t.token);
  const a = [...p.doc.querySelectorAll("a")].find((x: any) => x.textContent === "Выйти") as any;
  a.click(); await p.idle();
  expect(p.win.localStorage.getItem("qrerp_token")).toBeNull();
  expect(p.text()).toContain("Войдите с токеном доступа");
});
