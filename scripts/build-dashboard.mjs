// Builds ./public/_a: the dashboard (vite; JS and CSS inlined into one index.html, so a cold load is two requests:
// the page and the overview), the tracker, and the files users' agents read. The Worker serves them as static
// assets: no Worker invocation, so they don't count against the Workers request limit.
//   node scripts/build-dashboard.mjs     prints one JSON line with the sizes
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const top = join(root, "public"), pub = join(top, "_a");
rmSync(top, { recursive: true, force: true }); // only what this script builds gets uploaded as assets
mkdirSync(pub, { recursive: true });
// assets are not pages to index (the dashboard also has <meta name="robots" content="noindex">)
writeFileSync(join(top, "_headers"), "/_a/*\n  X-Robots-Tag: noindex\n");
dashboard();
// links.js is the tracker's opt-in add-on (data-outbound / data-files): loaded only by sites that ask
for (const f of ["script.js", "links.js"]) await build({ entryPoints: [join(root, "tracker", f)], minify: true, outfile: join(pub, f), logLevel: "warning" });
copyFileSync(join(root, "agent/llms.txt"), join(pub, "llms.txt"));
copyFileSync(join(root, "agent/skill/SKILL.md"), join(pub, "skill.md"));
const gz = (f) => gzipSync(readFileSync(join(pub, f)), { level: 9 }).length;
console.log(JSON.stringify({ ok: true, out: pub, dashboard_gzip: gz("index.html"), tracker_gzip: gz("script.js"), links_gzip: gz("links.js") }));

/** vite build of dashboard/ into one index.html */
function dashboard() {
  const dir = join(root, "dashboard"), out = join(root, ".dashboard-dist");
  rmSync(out, { recursive: true, force: true });
  const vite = join(dir, "node_modules/vite/bin/vite.js");
  // a fresh clone: `npm ci` at the root does not install the dashboard's own packages
  if (!existsSync(vite)) execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, stdio: ["ignore", 2, 2], shell: process.platform === "win32" });
  execFileSync(process.execPath, [vite, "build", "--outDir", out, "--emptyOutDir", "--logLevel", "warn"], { cwd: dir, stdio: "inherit" });
  let html = readFileSync(join(out, "index.html"), "utf8");
  const esc = (t) => t.replace(/<\/(script|style)/gi, "<\\/$1");
  for (const f of readdirSync(join(out, "assets"))) {
    const body = esc(readFileSync(join(out, "assets", f), "utf8")), name = f.replace(/\./g, "\\.");
    if (f.endsWith(".css")) html = html.replace(new RegExp(`<link rel="stylesheet"[^>]*href="\\./assets/${name}"[^>]*>`), () => `<style>${body}</style>`);
    else html = html.replace(new RegExp(`<script type="module"[^>]*src="\\./assets/${name}"[^>]*></script>`), () => `<script type="module">${body}</script>`);
  }
  if (html.includes("./assets/")) throw new Error("inline: an asset reference is left in index.html");
  writeFileSync(join(pub, "index.html"), html);
  rmSync(out, { recursive: true, force: true });
}
