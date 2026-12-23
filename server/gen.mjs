// Makes server/assets/ (not committed): what the binary embeds from the rest of the repo. Run `npm run build` first.
//   *.gz        the dashboard, the tracker, llms.txt and the skill, with the few words that are wrong on a server changed
//   agents.txt  the AI agent and bot names of src/core/agentlist.ts
//   mcp.json    the MCP `initialize` and `tools/list` answers of src/core/mcp.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const here = import.meta.dirname, root = `${here}/..`, out = `${here}/assets`;
mkdirSync(out, { recursive: true });
const load = async (f) => {
  const r = await build({ entryPoints: [`${root}/${f}`], bundle: true, write: false, format: "esm", platform: "neutral" });
  return import("data:text/javascript;base64," + Buffer.from(r.outputFiles[0].contents).toString("base64"));
};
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

const l = await load("src/core/agentlist.ts");
const rows = [["before", l.TOKEN_BEFORE], ["after", l.TOKEN_AFTER], ...Object.entries(l.SIGNERS).map((x) => ["signer", ...x]), ...Object.entries(l.LABELS).map((x) => ["label", ...x]), ...l.NAMES.map((x) => ["name", ...x])];
if (rows.some((r) => r.some((x) => /[\n\u0002]/.test(x)))) throw new Error("agentlist: a separator inside a value");
writeFileSync(`${out}/agents.txt`, rows.map((r) => r.join("\u0002")).join("\n") + "\n");

const { handleMcp } = await load("src/core/mcp.ts");
const ask = async (method) => (await (await handleMcp(new Request("http://x/", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }) }), async () => null, () => null)).json()).result;
const mcp = change("mcp.json", JSON.stringify({ initialize: await ask("initialize"), list: await ask("tools/list") }), [[`${CLI} token`, "humble token"]]);
if (/humble\.mjs|Worker/.test(mcp)) throw new Error("mcp.json: still names the Cloudflare installer");
writeFileSync(`${out}/mcp.json`, mcp);
console.log("server/assets: " + [...Object.keys(files), "agents.txt", "mcp.json"].join(", "));
