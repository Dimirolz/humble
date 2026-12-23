// Makes targets/vps/assets/ (not committed): what the binary embeds from the rest of the repo. Run `npm run build` first.
//   *.gz        the dashboard, the tracker, llms.txt and the skill, with the few words that are wrong on a server changed
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const here = import.meta.dirname, root = `${here}/../..`, out = `${here}/assets`;
mkdirSync(out, { recursive: true });
/** each text must be there as often as expected: a changed original fails the build instead of shipping a wrong word */
function change(what, s, pairs) {
  for (const [a, b, n = 1] of pairs) {
    const found = s.split(a).length - 1;
    if (found !== n) throw new Error(`${what}: ${JSON.stringify(a)} found ${found} times, expected ${n}`);
    s = s.replaceAll(a, () => b);
  }
  return s;
}
const page = (f) => readFileSync(`${root}/public/_a/${f}`, "utf8");
const CLI = "node ~/humble/cli/humble.mjs";

const files = {
  "index.html": change("index.html", page("index.html"), [
    [`Where it is: in the folder where you installed humble, run <code>${CLI} link</code> (the path is that of your clone of humble).`,
      "Where it is: <code>humble setup</code> printed it once. Lost it? <code>humble key</code> on the server makes a new one."],
    [`Run <code>${CLI} connect</code> in the folder you installed from (the path is that of your clone of humble): it makes a key for your agent and adds humble to Claude Code.`,
      "Run <code>humble token create --scope annotate --name claude</code> on the server: it makes a key for your agent and prints the command that adds humble to Claude Code."],
    // the licence of the country data asks for this link on the pages that show it
    [`<div id="app"></div>`, `<div id="app"></div><p style="margin:0 0 16px;text-align:center;font:11px system-ui,sans-serif;opacity:.55"><a href="https://db-ip.com" rel="noopener" style="color:inherit">IP Geolocation by DB-IP</a></p>`],
  ]),
  "script.js": page("script.js"),
  "links.js": page("links.js"),
  "llms.txt": (() => {
    const s = page("llms.txt"), at = s.indexOf("## Three kinds of traffic");
    if (at < 0) throw new Error("llms.txt: no traffic section");
    return change("llms.txt", readFileSync(`${here}/text/install.md`, "utf8") + s.slice(at), [
      ["are dropped at the edge and only counted", "are dropped and only counted"],
      ["The URLs carry the Worker's own origin; if you\n  reach the Worker through another host", "The URLs carry the server's own origin; if you\n  reach it through another host"],
      ["- Owner key: admin (`.humble/keys.json` → `owner`); it opens", "- Owner key: admin (`humble setup` printed it once); it opens"],
      ["`annotate` (the installer's, `keys.json` → `read`)", "`annotate`"],
      [`${CLI} token`, "humble token", 2],
    ]);
  })(),
  "skill.md": change("skill.md", page("skill.md"), [
    ["The installer's token has the annotate\n   scope; your notes", "Your notes"],
    [`${CLI} token`, "humble token"],
  ]),
};
for (const [f, s] of Object.entries(files)) {
  if (/humble\.mjs|wrangler|Worker/.test(s)) throw new Error(`${f}: still names the Cloudflare installer`);
  writeFileSync(`${out}/${f}.gz`, gzipSync(s, { level: 9 }));
}

console.log("targets/vps/assets: " + Object.keys(files).join(", "));
