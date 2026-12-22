// Количества храним numeric(18,3), а в коде считаем целыми тысячными,
// чтобы не было ошибок округления float. Суммы — целые гяпики.
export type Milli = number;

export function toMilli(v: string | number): Milli {
  const s = typeof v === "number" ? v.toFixed(3) : v.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new HttpError(400, "bad_quantity", `Неверное количество: ${v}`);
  const neg = s.startsWith("-");
  const [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  if (f.length > 3 && /[1-9]/.test(f.slice(3))) throw new HttpError(400, "bad_quantity", `Больше трёх знаков после запятой: ${v}`);
  const m = Number(i) * 1000 + Number((f + "000").slice(0, 3));
  if (!Number.isSafeInteger(m)) throw new HttpError(400, "bad_quantity", `Слишком большое количество: ${v}`);
  return neg ? -m : m;
}

export function fromMilli(m: Milli): string {
  const neg = m < 0;
  const a = Math.abs(m);
  return `${neg ? "-" : ""}${Math.floor(a / 1000)}.${String(a % 1000).padStart(3, "0")}`;
}

/** a * b, где оба в тысячных; результат округляется до тысячных (половина — от нуля) */
export function mulMilli(a: Milli, b: Milli): Milli {
  const p = BigInt(a) * BigInt(b);
  const q = p / 1000n;
  const r = p % 1000n;
  const adj = (r < 0n ? -r : r) * 2n >= 1000n ? (p < 0n ? -1n : 1n) : 0n;
  return Number(q + adj);
}

/** a * num / den с округлением половины от нуля, всё целое */
export function mulDiv(a: number, num: number, den: number): number {
  if (den === 0) throw new Error("division by zero");
  const p = BigInt(a) * BigInt(num);
  const d = BigInt(den);
  let q = p / d;
  const r = p % d;
  const twice = (r < 0n ? -r : r) * 2n;
  const dd = d < 0n ? -d : d;
  if (twice >= dd) q += (p < 0n) !== (d < 0n) ? -1n : 1n;
  return Number(q);
}

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
