import { connect } from "./db";
import { migrate } from "./migrate";
import { makeHandler } from "./http";
import { deliverDue } from "./core/webhooks";
import { bootstrapIfEmpty } from "./core/admin";
import { runSmoke } from "./selfcheck";

const sql = connect();
await migrate(sql);

// Первый запуск на сервере: если аккаунтов нет и задан ERP_BOOTSTRAP_TOKEN, создаём аккаунт с этим токеном владельца.
// Токен в лог не пишется. Под блокировкой, чтобы два экземпляра не создали два аккаунта.
const bootToken = process.env.ERP_BOOTSTRAP_TOKEN;
if (bootToken) {
  if (await bootstrapIfEmpty(sql, process.env.ERP_TENANT_NAME ?? "QR ERP test", process.env.ERP_OWNER_NAME ?? "Владелец", bootToken)) {
    console.log("bootstrap: tenant created");
  }
}
const server = Bun.serve({ port: Number(process.env.PORT ?? 3000), maxRequestBodySize: 1_000_000, fetch: makeHandler(sql) });
console.log(`QR ERP listening on ${server.port}`);

// Только для тестовой среды: SELF_CHECK=1 прогоняет проверку продаж на этом же сервере после старта и пишет итог в журнал.
if (process.env.SELF_CHECK === "1" && bootToken) {
  runSmoke(`http://127.0.0.1:${server.port}`, bootToken, (l) => console.log(`self-check ${l}`))
    .then((f) => console.log(`self-check ИТОГ: ${f ? f + " проверок не прошли" : "все проверки прошли"}`))
    .catch((e) => console.log(`self-check ИТОГ: ошибка ${String(e?.message ?? e)}`));
}

// доставка вебхуков из core.outbox
let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  try { await deliverDue(sql); } catch (e) { console.error("webhooks", e); } finally { busy = false; }
}, 2000);
