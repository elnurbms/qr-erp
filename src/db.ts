import { SQL } from "bun";

export type Sql = InstanceType<typeof SQL>;

export function connect(url = process.env.DATABASE_URL): Sql {
  if (!url) throw new Error("DATABASE_URL is not set");
  return new SQL(url, { max: 20 });
}

/** Транзакция; внутри другой транзакции — точка сохранения, чтобы импорт мог вызывать те же функции построчно. */
export function inTx<T>(sql: Sql, fn: (tx: Sql) => Promise<T>): Promise<T> {
  const any = sql as any;
  return typeof any.savepoint === "function" ? any.savepoint(fn) : any.begin(fn);
}
