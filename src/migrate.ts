import { connect, type Sql } from "./db";
// SQL встраивается в сборку, чтобы сервис запускался из одного файла
import m001 from "../migrations/001_core.sql" with { type: "text" };
import m002 from "../migrations/002_wh.sql" with { type: "text" };
import m003 from "../migrations/003_reports.sql" with { type: "text" };
import m004 from "../migrations/004_purchasing.sql" with { type: "text" };
import m005 from "../migrations/005_units.sql" with { type: "text" };
import m006 from "../migrations/006_repairs.sql" with { type: "text" };
import m007 from "../migrations/007_issues.sql" with { type: "text" };

export const MIGRATIONS: [string, string][] = [
  ["001_core.sql", m001],
  ["002_wh.sql", m002],
  ["003_reports.sql", m003],
  ["004_purchasing.sql", m004],
  ["005_units.sql", m005],
  ["006_repairs.sql", m006],
  ["007_issues.sql", m007],
];

export async function migrate(sql: Sql) {
  await sql.unsafe(`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await sql`select name from public.schema_migrations`).map((r: any) => r.name));
  for (const [f, text] of MIGRATIONS) {
    if (done.has(f)) continue;
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into public.schema_migrations (name) values (${f})`;
    });
  }
}

if (import.meta.main) {
  const sql = connect();
  await migrate(sql);
  await sql.close();
  console.log("migrations applied");
}
