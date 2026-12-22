// Проверка развёрнутого сервиса: BASE=https://… TOKEN=… bun scripts/smoke.ts
import { runSmoke } from "../src/selfcheck";
const fails = await runSmoke(process.env.BASE!, process.env.TOKEN!);
console.log(fails ? `\n${fails} проверок не прошли` : "\nВсе проверки прошли");
process.exit(fails ? 1 : 0);
