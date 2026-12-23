// Makes core/app/data/ (committed) from the TypeScript sources, so that both stay one text. CI checks that it is current.
//   agents.txt  the AI agent and bot names of src/core/agentlist.ts
//   mcp.json    the MCP `initialize` and `tools/list` answers of src/core/mcp.ts, {token} where the command of a target goes
import { writeFileSync } from "node:fs";
import { build } from "esbuild";

const root = `${import.meta.dirname}/../..`, out = `${import.meta.dirname}/data`;
const load = async (f) => {
  const r = await build({ entryPoints: [`${root}/${f}`], bundle: true, write: false, format: "esm", platform: "neutral" });
  return import("data:text/javascript;base64," + Buffer.from(r.outputFiles[0].contents).toString("base64"));
};
const l = await load("src/core/agentlist.ts");
const rows = [["before", l.TOKEN_BEFORE], ["after", l.TOKEN_AFTER], ...Object.entries(l.SIGNERS).map((x) => ["signer", ...x]), ...Object.entries(l.LABELS).map((x) => ["label", ...x]), ...l.NAMES.map((x) => ["name", ...x])];
if (rows.some((r) => r.some((x) => /[\n\u0002]/.test(x)))) throw new Error("agentlist: a separator inside a value");
writeFileSync(`${out}/agents.txt`, rows.map((r) => r.join("\u0002")).join("\n") + "\n");

const { handleMcp } = await load("src/core/mcp.ts");
const ask = async (method) => (await (await handleMcp(new Request("http://x/", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }) }), async () => null, () => null)).json()).result;
const mcp = JSON.stringify({ initialize: await ask("initialize"), list: await ask("tools/list") }, null, 1), at = mcp.split("node ~/humble/cli/humble.mjs token");
if (at.length !== 2 || /humble\.mjs|Worker/.test(at.join(""))) throw new Error("mcp.ts: the installer's words changed");
writeFileSync(`${out}/mcp.json`, at.join("{token}") + "\n");
