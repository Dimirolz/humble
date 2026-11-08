// Builds ./public: the dashboard SPA (bundled with esbuild), the tracker and the Wasm core.
import { build } from "esbuild";
import { mkdirSync, copyFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pub = join(root, "public");
rmSync(pub, { recursive: true, force: true }); // only what this script builds gets uploaded as assets
mkdirSync(pub, { recursive: true });
await build({
  entryPoints: [join(root, "dashboard/app.ts")],
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
  outfile: join(pub, "app.js"),
  logLevel: "warning",
});
for (const f of readdirSync(join(root, "dashboard"))) if (/\.(html|css|svg)$/.test(f)) copyFileSync(join(root, "dashboard", f), join(pub, f));
// the tracker, minified (target: under 1.5 KB gzipped)
await build({ entryPoints: [join(root, "tracker/script.js")], minify: true, outfile: join(pub, "script.js"), logLevel: "warning" });
copyFileSync(join(root, "core/hbcore.wasm"), join(pub, "hbcore.wasm"));
// the self-host binary embeds the same files (go:embed cannot reach outside its module)
const sh = join(root, "selfhost/public");
mkdirSync(sh, { recursive: true });
for (const f of readdirSync(pub)) if (f !== "q.json") copyFileSync(join(pub, f), join(sh, f));
const tr = readFileSync(join(pub, "script.js"));
console.log(JSON.stringify({ ok: true, out: pub, tracker_bytes: tr.length, tracker_gzip: gzipSync(tr, { level: 9 }).length }));
