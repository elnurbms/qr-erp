// Импорт из Excel или CSV: товары, тех. карты и начальные остатки одним файлом.
// Всё или ничего: при любой ошибке ничего не сохраняется, а в ответе — список ошибок по строкам.
import type { Sql } from "../db";
import { requireRole, type Ctx } from "./auth";
import { audit } from "./events";
import { createItem } from "./admin";
import { HttpError, fromMilli, toMilli } from "../qty";
import { readCsv, readXlsx, writeXlsx, type Sheet } from "./xlsx";
import { putRecipe } from "../wh/catalog";
import { createDraft, getWarehouse, postDoc, resolveItem } from "../wh/docs";

type Kind = "items" | "recipes" | "stock";
const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").replace(/[.\s_-]+/g, " ").trim();
const SHEETS: Record<Kind, string[]> = {
  items: ["товары", "items", "номенклатура"],
  recipes: ["тех карты", "техкарты", "recipes", "рецепты"],
  stock: ["остатки", "начальные остатки", "stock", "opening"],
};
const COLS: Record<Kind, Record<string, string[]>> = {
  items: { code: ["код", "code", "артикул"], name: ["название", "наименование", "name"], kind: ["вид", "тип", "kind"],
    unit: ["ед", "ед изм", "единица", "unit"], pack_name: ["упаковка", "pack"], pack_factor: ["в упаковке", "коэффициент", "factor"],
    barcode: ["штрихкод", "штрих код", "barcode"], pack_barcode: ["штрихкод упаковки", "pack barcode"],
    alcohol: ["алкоголь", "alcohol"], weight_code: ["весовой код", "weight code"], expiry: ["срок годности", "сроки", "expiry"] },
  recipes: { dish: ["блюдо", "товар", "dish"], component: ["компонент", "ингредиент", "component"], net: ["нетто", "net"],
    gross: ["брутто", "gross"], yield: ["выход", "yield"], valid_from: ["действует с", "valid from"] },
  stock: { code: ["код", "code", "артикул"], qty: ["количество", "остаток", "qty"], price: ["цена", "себестоимость", "price"] },
};
const REQUIRED: Record<Kind, string[]> = { items: ["code", "name", "kind", "unit"], recipes: ["dish", "component", "net"], stock: ["code", "qty"] };
const KIND_RU: Record<string, string> = {
  товар: "goods", ингредиент: "ingredient", полуфабрикат: "semi", блюдо: "dish", услуга: "service",
  расходник: "consumable", тара: "tare", набор: "kit", сет: "kit", комбо: "kit",
};
const yes = (s: string) => ["да", "yes", "1", "true", "+", "y", "д"].includes(norm(s));

/** Количество из ячейки: «0,52», «0.52» или число Excel вида 0.52000000000000002 */
function qty(s: string): string {
  const v = s.replace(",", ".").replace(/\s/g, "");
  if (/^-?\d+(\.\d{1,3})?$/.test(v)) return v;
  const n = Number(v);
  if (Number.isFinite(n) && Math.abs(n * 1000 - Math.round(n * 1000)) < 1e-6) return n.toFixed(3);
  throw new HttpError(400, "bad_quantity", `Неверное количество: ${s}`);
}
/** Цена в манатах (3,50 или 3.5) → гяпики */
function money(s: string): number {
  const v = s.replace(",", ".").replace(/[\s₼]|AZN|man/gi, "");
  const n = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v) || !Number.isFinite(n) || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6)
    throw new HttpError(400, "bad_price", `Неверная цена: ${s}`);
  return Math.round(n * 100);
}
/** Дата из ячейки: ISO, ДД.ММ.ГГГГ или число дней Excel */
function day(s: string): string {
  if (/^\d+(\.\d+)?$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000).toISOString();
  const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  const d = new Date(m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00Z` : s);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, "bad_date", `Неверная дата: ${s}`);
  return d.toISOString();
}

interface Err { sheet: string; row: number; message: string }
type Rec = { row: number; v: Record<string, string> };

function table(kind: Kind, sheetName: string, rows: Sheet, errors: Err[]): Rec[] {
  const h = rows.findIndex((r) => r?.some((c) => c));
  if (h < 0) return [];
  const map = new Map<number, string>();
  rows[h].forEach((title, i) => {
    const t = norm(title ?? "");
    for (const [key, names] of Object.entries(COLS[kind])) if (names.includes(t)) map.set(i, key);
  });
  const missing = REQUIRED[kind].filter((k) => ![...map.values()].includes(k));
  if (missing.length) {
    errors.push({ sheet: sheetName, row: h + 1, message: `Нет колонок: ${missing.map((k) => COLS[kind][k][0]).join(", ")}` });
    return [];
  }
  const out: Rec[] = [];
  for (let r = h + 1; r < rows.length; r++) {
    if (!rows[r]?.some((c) => c)) continue;
    const v: Record<string, string> = {};
    for (const [i, key] of map) v[key] = rows[r][i] ?? "";
    out.push({ row: r + 1, v });
  }
  if (out.length > 5000) throw new HttpError(400, "too_many_rows", `На листе «${sheetName}» больше 5000 строк`);
  return out;
}

class Rollback { constructor(public result: unknown) {} }

export interface ImportIn {
  file: string; file_name?: string; sheet?: Kind; dry_run?: boolean; warehouse_id?: string; doc_date?: string;
  add_to_existing?: boolean; // остатки уже вводились, и нужно добавить к ним
}

export async function importFile(sql: Sql, ctx: Ctx, b: ImportIn) {
  requireRole(ctx, "manager");
  if (typeof b?.file !== "string" || !b.file) throw new HttpError(400, "no_file", "Нужен файл (file, base64)");
  const buf = Buffer.from(b.file, "base64");
  const errors: Err[] = [];
  const recs: Partial<Record<Kind, { name: string; rows: Rec[] }>> = {};
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    for (const [name, rows] of readXlsx(new Uint8Array(buf))) {
      const kind = (Object.keys(SHEETS) as Kind[]).find((k) => SHEETS[k].includes(norm(name)));
      if (kind) recs[kind] = { name, rows: table(kind, name, rows, errors) };
    }
  } else {
    if (!b.sheet || !SHEETS[b.sheet]) throw new HttpError(400, "bad_sheet", "Для CSV укажите sheet: items, recipes или stock");
    recs[b.sheet] = { name: b.sheet, rows: table(b.sheet, b.sheet, readCsv(buf.toString("utf8")), errors) };
  }
  if (!recs.items && !recs.recipes && !recs.stock)
    throw new HttpError(400, "no_sheets", "В файле нет листов «Товары», «Тех. карты» или «Остатки»");
  const docDate = b.doc_date ? day(b.doc_date) : new Date().toISOString();

  const run = async (tx: Sql) => {
    const summary = { items_created: 0, items_skipped: 0, recipes: 0, stock_lines: 0, opening_doc_id: null as string | null };
    const err = (sheet: string, row: number, e: any) => errors.push({ sheet, row, message: e instanceof HttpError ? e.message : String(e?.message ?? e) });

    // Товары
    const seen = new Set<string>();
    for (const { row, v } of recs.items?.rows ?? []) {
      const sheet = recs.items!.name;
      try {
        const code = v.code;
        if (!code) throw new HttpError(400, "bad_field", "Пустой код");
        if (seen.has(code)) throw new HttpError(400, "duplicate", `Код ${code} повторяется в файле`);
        seen.add(code);
        const kind = KIND_RU[norm(v.kind)] ?? norm(v.kind);
        const [ex] = await tx`select kind, base_uom from core.items where tenant_id = ${ctx.tenantId} and code = ${code}`;
        if (ex) {
          if (ex.kind !== kind || ex.base_uom !== v.unit)
            throw new HttpError(409, "conflict", `Товар ${code} уже есть с другим видом или единицей (${ex.kind}, ${ex.base_uom})`);
          summary.items_skipped++;
          continue;
        }
        const packs = v.pack_name || v.pack_factor
          ? [{ name: v.pack_name || "Упаковка", factor: qty(v.pack_factor ?? ""), barcode: v.pack_barcode || undefined }] : [];
        await createItem(tx, ctx, { code, name: v.name, kind, base_uom: v.unit, packs, barcodes: v.barcode ? [v.barcode] : [],
          is_alcohol: yes(v.alcohol ?? ""), weight_code: v.weight_code || undefined,
          track_batches: yes(v.expiry ?? ""), track_expiry: yes(v.expiry ?? "") });
        summary.items_created++;
      } catch (e) { err(sheet, row, e); }
    }

    // Тех. карты: строки одного блюда идут одной картой
    const dishes = new Map<string, Rec[]>();
    for (const r of recs.recipes?.rows ?? []) dishes.set(r.v.dish, [...(dishes.get(r.v.dish) ?? []), r]);
    for (const [dish, rows] of dishes) {
      const sheet = recs.recipes!.name;
      try {
        if (!dish) throw new HttpError(400, "bad_field", "Пустое блюдо");
        const item = await resolveItem(tx, ctx.tenantId, dish);
        if (!item) throw new HttpError(400, "unknown_item", `Блюдо не найдено: ${dish}`);
        const [has] = await tx`select 1 from wh.recipes where item_id = ${item.id}`;
        const from = rows.find((r) => r.v.valid_from)?.v.valid_from;
        await putRecipe(tx, ctx, dish, {
          // первая тех. карта действует с начала, чтобы задержавшиеся чеки тоже списывались
          valid_from: from ? day(from) : has ? new Date().toISOString() : "2000-01-01T00:00:00Z",
          yield_qty: qty(rows.find((r) => r.v.yield)?.v.yield ?? "1"),
          lines: rows.map((r) => ({ item: r.v.component, qty_net: qty(r.v.net), qty_gross: r.v.gross ? qty(r.v.gross) : undefined })),
        });
        summary.recipes++;
      } catch (e) { err(sheet, rows[0].row, e); }
    }

    // Начальные остатки — один документ «Ввод остатков» на склад
    const stock = recs.stock?.rows ?? [];
    if (stock.length) {
      const sheet = recs.stock!.name;
      const wh = await getWarehouse(tx, ctx.tenantId, b.warehouse_id);
      if (!wh || wh.kind === "transit") errors.push({ sheet, row: 1, message: "Для остатков нужен склад (warehouse_id)" });
      else {
        const [prev] = await tx`select number from wh.docs where warehouse_to = ${wh.id} and type = 'opening' and status = 'posted' limit 1`;
        if (prev && !b.add_to_existing)
          errors.push({ sheet, row: 1, message: `Остатки на этот склад уже вводились (документ №${prev.number}). Повторный ввод добавит их ещё раз` });
        const lines = [];
        for (const { row, v } of stock) {
          try {
            if (!(await resolveItem(tx, ctx.tenantId, v.code))) throw new HttpError(400, "unknown_item", `Товар не найден: ${v.code}`);
            const q = qty(v.qty);
            if (toMilli(q) <= 0) throw new HttpError(400, "bad_quantity", "Количество должно быть больше нуля");
            lines.push({ item: v.code, qty: fromMilli(toMilli(q)), price: v.price ? money(v.price) : undefined });
          } catch (e) { err(sheet, row, e); }
        }
        if (!errors.length && lines.length) {
          try {
            const d = await createDraft(tx, ctx, { type: "opening", warehouse_to: wh.id, doc_date: docDate, lines });
            await postDoc(tx, ctx, d.id);
            summary.stock_lines = lines.length;
            summary.opening_doc_id = d.id;
          } catch (e) { err(sheet, 1, e); }
        }
      }
    }
    if (errors.length) throw new Rollback({ ok: false, errors: errors.slice(0, 200), error_count: errors.length });
    if (b.dry_run) throw new Rollback({ ok: true, dry_run: true, summary });
    await audit(tx, { tenantId: ctx.tenantId, userId: ctx.userId, module: "core", action: "import", objectType: "file",
                      after: { file_name: b.file_name ?? null, ...summary } });
    return { ok: true, summary };
  };

  if (errors.length) throw Object.assign(new HttpError(422, "import_errors", `Ошибок: ${errors.length}, ничего не сохранено`), { details: errors });
  try {
    return await sql.begin((tx) => run(tx as unknown as Sql));
  } catch (e) {
    if (e instanceof Rollback) {
      const r = e.result as any;
      if (!r.ok) throw Object.assign(new HttpError(422, "import_errors", `Ошибок: ${r.error_count}, ничего не сохранено`), { details: r.errors });
      return r;
    }
    throw e;
  }
}

/** Шаблон файла импорта с подсказками */
export function importTemplate(): Uint8Array {
  return writeXlsx([
    { name: "Товары", rows: [
      ["Код", "Название", "Вид", "Ед.", "Упаковка", "В упаковке", "Штрихкод", "Штрихкод упаковки", "Алкоголь", "Весовой код", "Срок годности"],
      ["beer-keg", "Пиво разливное", "товар", "l", "Кег 30 л", "30", "", "", "да", "", "да"],
      ["fish", "Рыба вяленая", "ингредиент", "kg", "", "", "", "", "", "2100042", "да"],
      ["beer-05", "Пиво 0,5", "блюдо", "pcs", "", "", "", "", "", "", ""],
    ] },
    { name: "Тех. карты", rows: [
      ["Блюдо", "Компонент", "Нетто", "Брутто", "Выход", "Действует с"],
      ["beer-05", "beer-keg", "0.5", "0.52", "1", ""],
    ] },
    { name: "Остатки", rows: [
      ["Код", "Количество", "Цена"],
      ["beer-keg", "60", "3.00"],
      ["fish", "4.5", "18.00"],
    ] },
  ]);
}
