// Builds ./public: the dashboard SPA (bundled with esbuild), the tracker and the Wasm core.
import { build } from "esbuild";
import { mkdirSync, copyFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pub = join(root, "public");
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
copyFileSync(join(root, "tracker/script.js"), join(pub, "script.js"));
copyFileSync(join(root, "core/hbcore.wasm"), join(pub, "hbcore.wasm"));
console.log(JSON.stringify({ ok: true, out: pub }));
