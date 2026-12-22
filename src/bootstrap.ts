// bun src/bootstrap.ts "Группа" "Владелец" — создаёт аккаунт и печатает токен владельца один раз
import { connect } from "./db";
import { migrate } from "./migrate";
import { bootstrapTenant } from "./core/admin";

const [name, owner] = process.argv.slice(2);
if (!name || !owner) { console.error("usage: bun src/bootstrap.ts <tenant name> <owner name>"); process.exit(1); }
const sql = connect();
await migrate(sql);
const r = await bootstrapTenant(sql, name, owner);
console.log(JSON.stringify(r));
await sql.close();
