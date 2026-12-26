// The rules both targets share (core/rules), through the Wasm the Worker loads: every case of core/rules/vectors, and the
// channel list this side sums up (src/core/channels.ts). core/rules/tests/vectors.rs runs the same cases without Wasm.
//   node test/rules-test.ts
import { readFileSync } from "node:fs";
import { Core, CoreError, OP } from "../src/core/wasm.ts";
import { askChannels, channelRows } from "../src/core/channels.ts";

const core = await Core.load(await WebAssembly.compile(readFileSync(new URL("../core/hbcore.wasm", import.meta.url))));
let cases = 0;
const bad: string[] = [];
const same = (about: string, got: unknown, want: unknown) => {
  cases++;
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  if (g !== w) bad.push(`${about}: want ${w}, got ${g}`);
};
const ask = (op: number, req: unknown) => {
  try {
    return core.call(op, req).json;
  } catch (e) {
    if (e instanceof CoreError) return { error: e.message };
    throw e;
  }
};
for (const [file, op] of [["traffic", OP.sort], ["channels", OP.channels], ["labels", OP.labels]] as const) {
  for (const line of readFileSync(new URL(`../core/rules/vectors/${file}.jsonl`, import.meta.url), "utf8").trim().split("\n")) {
    const { about, req, res } = JSON.parse(line);
    same(about, ask(op, req), res);
  }
}

const r = (key: string, visitors: number) => ({ key, visitors, pageviews: visitors * 2, events: 0 });
const { rows, parts } = channelRows(askChannels(core), { visitors: 10, pageviews: 30, events: 0 }, [r("google.com", 4), r("t.co", 4), r("", 9)], [r("cpc", 4), r("", 7)]);
// Direct = 10 - 12 -> 0 visitors, 30 - 24 = 6 pageviews; ties by name
same("the channel list", rows.map((x) => `${x.key}:${x.visitors}/${x.pageviews}`), ["Paid:4/8", "Search:4/8", "Social:4/8", "Direct:0/6"]);
same("a channel's parts", [parts.get("Paid")?.[0]?.dim, parts.get("Search")?.[0]?.key], ["utm_medium", "google.com"]);
for (const b of bad) console.error("FAIL", b);
console.log(JSON.stringify({ pass: !bad.length, cases, fail: bad.length }));
process.exit(bad.length ? 1 : 0);
