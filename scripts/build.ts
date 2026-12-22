// Сборка сервиса в один файл dist/index.tsx для Railway Function (лимит 96 КБ).
// SQL миграций сжимается: убираются комментарии и лишние пробелы вне строковых литералов.
const sqlMin = (src: string) => {
  let out = "", i = 0, q: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    if (q) { out += ch; if (ch === q) q = null; i++; continue; }
    if (ch === "'") { q = "'"; out += ch; i++; continue; }
    if (ch === "$" && src.startsWith("$$", i)) { const e = src.indexOf("$$", i + 2); out += src.slice(i, e + 2); i = e + 2; continue; }
    if (ch === "-" && src[i + 1] === "-") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (/\s/.test(ch)) { if (out && !/\s$/.test(out)) out += " "; i++; continue; }
    out += ch; i++;
  }
  return out.trim() + "\n";
};

const res = await Bun.build({
  entrypoints: [new URL("../src/server.ts", import.meta.url).pathname],
  target: "bun", minify: true,
  plugins: [{ name: "sql-min", setup(b) {
    b.onLoad({ filter: /\.sql$/ }, async (a) => ({ contents: `export default ${JSON.stringify(sqlMin(await Bun.file(a.path).text()))};`, loader: "js" }));
  } }],
});
if (!res.success) { console.error(res.logs); process.exit(1); }
let code = await res.outputs[0].text();
code = code.replace(/^\/\/ @bun\n/, ""); // с этой строкой Railway читает файл не в UTF-8
// \uXXXX обратно в символы (не трогаем экранированные «\\u» и суррогаты)
code = code.replace(/(?<!\\)\\u([0-9A-Fa-f]{4})/g, (m, h) => { const n = parseInt(h, 16); // невидимые символы (BOM, пробелы нулевой ширины) оставляем экранированными
  const invisible = n === 0xa0 || n === 0xad || n === 0xfeff || (n >= 0x2000 && n <= 0x200f) || (n >= 0x2028 && n <= 0x202f) || (n >= 0x205f && n <= 0x206f);
  return n >= 0x80 && !invisible && (n < 0xd800 || n > 0xdfff) ? String.fromCharCode(n) : m; });
// отступы в многострочных шаблонах (SQL-запросы, XML) не нужны: убираем пробелы в начале строк
code = code.replace(/\n +/g, "\n");
const out = new URL("../dist/index.tsx", import.meta.url).pathname;
await Bun.write(out, code);
const bytes = new TextEncoder().encode(code).length;
console.log(`dist/index.tsx: ${bytes} байт (${(bytes / 1024).toFixed(1)} КБ из 96)`);
if (bytes > 96_000) { console.error("Больше лимита Railway Function (96 КБ, считаем по 1000 байт)"); process.exit(1); }
