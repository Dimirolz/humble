// Builds ./public: the dashboard SPA (bundled with esbuild), the tracker and the Wasm core.
//   node scripts/build-dashboard.mjs [--prefix /_a]
// --prefix P puts the files under public/P/ so that a Worker on a zone route (dimailin.com/_a/*) serves them
// as static assets: no Worker invocation, so they don't count against the Workers request limit. Without
// it (local dev, workers.dev at the root) they sit at the root. Either layout works: a miss falls through
// to the Worker, which strips PREFIX and fetches the asset itself.
import { build } from "esbuild";
import { mkdirSync, copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pi = process.argv.indexOf("--prefix");
const prefix = pi > 0 ? process.argv[pi + 1].replace(/^\/+|\/+$/g, "") : "";
if (prefix && !/^[A-Za-z0-9_-]+$/.test(prefix)) throw new Error(`bad --prefix ${process.argv[pi + 1]}`);
const top = join(root, "public");
const pub = prefix ? join(top, prefix) : top;
rmSync(top, { recursive: true, force: true }); // only what this script builds gets uploaded as assets
mkdirSync(pub, { recursive: true });
// assets are not pages to index (the dashboard also has <meta name="robots" content="noindex">)
writeFileSync(join(top, "_headers"), `/${prefix ? prefix + "/" : ""}*\n  X-Robots-Tag: noindex\n`);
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
console.log(JSON.stringify({ ok: true, out: pub, prefix: prefix ? "/" + prefix : "", tracker_bytes: tr.length, tracker_gzip: gzipSync(tr, { level: 9 }).length }));
