// Builds ./public: the dashboard, the tracker (and the Wasm core for browser compute).
//   node scripts/build-dashboard.mjs [--prefix /_a] [--ui solid|thin] [--no-inline] [--compute browser] [--with-browser]
// --ui solid (default, v0.4): the SolidJS dashboard in dashboard-solid/ (vite), on the API v1 (/api/v1/*,
// src/core/v1.ts), its JS and CSS inlined into index.html (2 requests per cold load: the page and the
// overview; --no-inline keeps index.html + assets/*.js|css).
// --ui thin: the v0.3 dashboard in dashboard/ (esbuild) on /api/query.
// --compute browser builds the browser-compute dashboard (dashboard/main-browser.ts + hbcore.wasm: the
// Wasm core runs in the page); the default is the thin one (dashboard/main.ts: the server computes, no Wasm).
// --with-browser (tests): the thin build plus browser.html + app-browser.js + hbcore.wasm, the
// browser-compute dashboard next to it (scripts/worker-diff.sh runs the Chrome differential on both); with
// --ui solid also thin.html + app.js, the thin dashboard.
// --prefix P puts the files under public/P/ so that a Worker on a zone route (dimailin.com/_a/*) serves them
// as static assets: no Worker invocation, so they don't count against the Workers request limit. Without
// it (local dev, workers.dev at the root) they sit at the root. Either layout works: a miss falls through
// to the Worker, which strips PREFIX and fetches the asset itself.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, copyFileSync, cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pi = process.argv.indexOf("--prefix");
const prefix = pi > 0 ? process.argv[pi + 1].replace(/^\/+|\/+$/g, "") : "";
if (prefix && !/^[A-Za-z0-9_-]+$/.test(prefix)) throw new Error(`bad --prefix ${process.argv[pi + 1]}`);
const ci = process.argv.indexOf("--compute");
const compute = ci > 0 ? process.argv[ci + 1] : "server";
if (!["server", "browser"].includes(compute)) throw new Error(`bad --compute ${compute}`);
const ui = process.argv.includes("--ui") ? process.argv[process.argv.indexOf("--ui") + 1] : compute === "browser" ? "thin" : "solid";
if (!["solid", "thin"].includes(ui)) throw new Error(`bad --ui ${ui}`);
if (ui === "solid" && compute === "browser") throw new Error("--compute browser needs --ui thin");
const inline = ui === "solid" && !process.argv.includes("--no-inline"); // Slow 4G cold 1.22 s inlined vs 1.40 s split
const top = join(root, "public");
const pub = prefix ? join(top, prefix) : top;
rmSync(top, { recursive: true, force: true }); // only what this script builds gets uploaded as assets
mkdirSync(pub, { recursive: true });
// assets are not pages to index (the dashboard also has <meta name="robots" content="noindex">)
writeFileSync(join(top, "_headers"), `/${prefix ? prefix + "/" : ""}*\n  X-Robots-Tag: noindex\n`);
let appFile = "app.js";
if (ui === "solid") appFile = await buildSolid(pub);
else await build({
  entryPoints: [join(root, compute === "browser" ? "dashboard/main-browser.ts" : "dashboard/main.ts")],
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
  outfile: join(pub, "app.js"),
  logLevel: "warning",
});
if (process.argv.includes("--with-browser")) {
  await build({ entryPoints: [join(root, "dashboard/main-browser.ts")], bundle: true, format: "esm", minify: true, target: "es2022", outfile: join(pub, "app-browser.js"), logLevel: "warning" });
  writeFileSync(join(pub, "browser.html"), readFileSync(join(root, "dashboard/index.html"), "utf8").replace('src="app.js"', 'src="app-browser.js"'));
  copyFileSync(join(root, "core/hbcore.wasm"), join(pub, "hbcore.wasm"));
  if (ui === "solid") {
    // and the thin dashboard as thin.html + app.js (both read dashboard/style.css)
    await build({ entryPoints: [join(root, "dashboard/main.ts")], bundle: true, format: "esm", minify: true, target: "es2022", outfile: join(pub, "app.js"), logLevel: "warning" });
    writeFileSync(join(pub, "thin.html"), readFileSync(join(root, "dashboard/index.html"), "utf8"));
    for (const f of readdirSync(join(root, "dashboard"))) if (/\.(css|svg)$/.test(f)) copyFileSync(join(root, "dashboard", f), join(pub, f));
  }
}
if (ui === "thin") for (const f of readdirSync(join(root, "dashboard"))) if (/\.(html|css|svg)$/.test(f)) copyFileSync(join(root, "dashboard", f), join(pub, f));
// the tracker, minified (target: under 1.5 KB gzipped)
await build({ entryPoints: [join(root, "tracker/script.js")], minify: true, outfile: join(pub, "script.js"), logLevel: "warning" });
// its opt-in add-on (data-outbound / data-files): loaded only by sites that ask
await build({ entryPoints: [join(root, "tracker/links.js")], minify: true, outfile: join(pub, "links.js"), logLevel: "warning" });
if (compute === "browser") copyFileSync(join(root, "core/hbcore.wasm"), join(pub, "hbcore.wasm"));
// v0.5: what users' agents read, next to the dashboard (static: no Worker invocation)
copyFileSync(join(root, "agent/llms.txt"), join(pub, "llms.txt"));
copyFileSync(join(root, "agent/skill/SKILL.md"), join(pub, "skill.md"));
// the self-host binary embeds the same files (go:embed cannot reach outside its module); it serves /api/query
// only, so it gets the thin dashboard (a solid build leaves its last copy alone)
const sh = join(root, "selfhost/public");
if (ui === "thin") {
  mkdirSync(sh, { recursive: true });
  rmSync(join(sh, "hbcore.wasm"), { force: true });
  for (const f of readdirSync(pub, { withFileTypes: true })) if (f.isFile() && f.name !== "q.json") copyFileSync(join(pub, f.name), join(sh, f.name));
}
const tr = readFileSync(join(pub, "script.js"));
const trLinks = readFileSync(join(pub, "links.js"));
const app = readFileSync(join(pub, appFile));
const html = readFileSync(join(pub, "index.html"));
const wasm = compute === "browser" ? readFileSync(join(pub, "hbcore.wasm")) : new Uint8Array(0);
console.log(JSON.stringify({ ok: true, ui, inline, compute, html_bytes: html.length, html_gzip: gzipSync(html, { level: 9 }).length, out: pub, app_bytes: app.length, app_gzip: gzipSync(app, { level: 9 }).length, wasm_bytes: wasm.length, wasm_gzip: wasm.length ? gzipSync(wasm, { level: 9 }).length : 0, prefix: prefix ? "/" + prefix : "", tracker_bytes: tr.length, tracker_gzip: gzipSync(tr, { level: 9 }).length, links_gzip: gzipSync(trLinks, { level: 9 }).length }));

/** vite build of dashboard-solid into pub (index.html + assets/), or one index.html with the JS and CSS inlined.
 * Returns the path (under pub) of the main JS, for the size report. */
async function buildSolid(pub) {
  const dir = join(root, "dashboard-solid"), out = join(root, ".solid-dist");
  rmSync(out, { recursive: true, force: true });
  const vite = join(dir, "node_modules/vite/bin/vite.js");
  // a fresh clone: `npm ci` at the root does not install the dashboard's own packages
  if (!existsSync(vite)) execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, stdio: ["ignore", 2, 2], shell: process.platform === "win32" });
  execFileSync(process.execPath, [vite, "build", "--outDir", out, "--emptyOutDir", "--logLevel", "warn"], { cwd: dir, stdio: "inherit" });
  let html = readFileSync(join(out, "index.html"), "utf8");
  const js = readdirSync(join(out, "assets")).find((f) => f.endsWith(".js"));
  if (inline) {
    const esc = (t) => t.replace(/<\/(script|style)/gi, "<\\/$1");
    for (const f of readdirSync(join(out, "assets"))) {
      const body = esc(readFileSync(join(out, "assets", f), "utf8"));
      if (f.endsWith(".css")) html = html.replace(new RegExp(`<link rel="stylesheet"[^>]*href="\\./assets/${f.replace(/\./g, "\\.")}"[^>]*>`), () => `<style>${body}</style>`);
      else html = html.replace(new RegExp(`<script type="module"[^>]*src="\\./assets/${f.replace(/\./g, "\\.")}"[^>]*></script>`), () => `<script type="module">${body}</script>`);
    }
    if (html.includes("./assets/")) throw new Error("inline: an asset reference is left in index.html");
    writeFileSync(join(pub, "index.html"), html);
    rmSync(out, { recursive: true, force: true });
    return "index.html";
  }
  writeFileSync(join(pub, "index.html"), html);
  cpSync(join(out, "assets"), join(pub, "assets"), { recursive: true });
  rmSync(out, { recursive: true, force: true });
  return join("assets", js);
}
