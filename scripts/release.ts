// Собирает release/server.js (весь сервер одним файлом) и печатает загрузчик
// для Railway Function: он скачивает этот файл из GitHub по номеру коммита,
// сверяет SHA-256 и запускает. Так сервер не упирается в лимит 96 КБ на функцию.
//   bun scripts/release.ts              — собрать release/server.js
//   bun scripts/release.ts <commit-sha> — напечатать загрузчик для этого коммита
const sha = process.argv[2];
if (!sha) {
  const r = await Bun.build({ entrypoints: ["src/server.ts"], target: "bun", outdir: "release", naming: "server.js" });
  if (!r.success) { console.error(r.logs); process.exit(1); }
  console.log("release/server.js готов");
} else {
  const code = await Bun.file("release/server.js").text();
  const hash = new Bun.CryptoHasher("sha256").update(code).digest("hex");
  const url = `https://raw.githubusercontent.com/elnurbms/qr-erp/${sha}/release/server.js`;
  console.log(`const URL_ = ${JSON.stringify(url)};
const HASH = ${JSON.stringify(hash)};
const res = await fetch(URL_);
if (!res.ok) throw new Error("download failed: HTTP " + res.status);
const code = await res.text();
const got = new Bun.CryptoHasher("sha256").update(code).digest("hex");
if (got !== HASH) throw new Error("checksum mismatch: " + got);
await Bun.write("/tmp/qr-erp-server.js", code);
console.log("loader: release " + HASH.slice(0, 16) + " from " + ${JSON.stringify(sha.slice(0, 7))});
await import("/tmp/qr-erp-server.js");`);
}
