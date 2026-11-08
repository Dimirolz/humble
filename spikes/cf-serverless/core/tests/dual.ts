// Dual-core harness: every Core.call runs on a reference module (v0.1 Zig) and this one; raw replies (status + bytes)
// must be identical. Then fuzzes both with mutated recorded requests.
//   node core/tests/dual.ts SPIKE_DIR REF.wasm NEW.wasm EVENTS.jsonl QUERIES.json [fuzzN]
import { readFileSync } from "node:fs";
const [spike, zigPath, rustPath, evf, qf, fuzzArg] = process.argv.slice(2);
const { Core, OP } = await import(spike + "/src/core/wasm.ts");
const { Engine, runQueries, storageSource } = await import(spike + "/src/core/engine.ts");
const { MemoryStorage } = await import(spike + "/src/adapters/memory/storage.ts");

const te = new TextEncoder();
const zmod = new WebAssembly.Module(readFileSync(zigPath));
const rmod = new WebAssembly.Module(readFileSync(rustPath));
let zig = new WebAssembly.Instance(zmod, {}).exports as any;
let rust = new WebAssembly.Instance(rmod, {}).exports as any;

function build(json: unknown, bufs: Uint8Array[]): Uint8Array {
  const j = typeof json === "string" ? te.encode(json) : json instanceof Uint8Array ? json : te.encode(JSON.stringify(json));
  let total = 8 + j.length + 4 * bufs.length;
  for (const b of bufs) total += b.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, j.length, true);
  out.set(j, 4);
  let q = 4 + j.length;
  dv.setUint32(q, bufs.length, true);
  q += 4;
  for (const b of bufs) { dv.setUint32(q, b.length, true); q += 4; }
  for (const b of bufs) { out.set(b, q); q += b.length; }
  return out;
}
function raw(which: "zig" | "rust", op: number, req: Uint8Array): { st: number | string; out: Uint8Array } {
  const ex = which === "zig" ? zig : rust;
  try {
    const p = ex.hb_alloc(req.length) >>> 0;
    if (p === 0) return { st: "oom", out: new Uint8Array() };
    new Uint8Array(ex.memory.buffer).set(req, p);
    const st = ex.hb_call(op, p, req.length);
    const o = new Uint8Array(ex.memory.buffer, ex.hb_out_ptr() >>> 0, ex.hb_out_len() >>> 0).slice();
    ex.hb_reset();
    return { st, out: o };
  } catch (e: any) {
    // a trap: start a fresh instance
    if (which === "zig") zig = new WebAssembly.Instance(zmod, {}).exports; else rust = new WebAssembly.Instance(rmod, {}).exports;
    return { st: "trap:" + e.message, out: new Uint8Array() };
  }
}
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const stats: Record<string, number> = { calls: 0, same: 0, diff: 0 };
const byOp: Record<string, number> = {};
const recorded: { op: number; json: any; bufs: Uint8Array[] }[] = [];
const td = new TextDecoder();
function cmp(op: number, req: Uint8Array, tag: string) {
  const a = raw("zig", op, req), b = raw("rust", op, req);
  stats.calls++;
  const k = `${tag}:op${op}:${a.st === b.st && eq(a.out, b.out) ? "same" : "diff"}:${typeof b.st === "string" ? b.st.slice(0, 40) : b.st === 0 ? "ok" : "err"}`;
  byOp[k] = (byOp[k] ?? 0) + 1;
  if (a.st === b.st && eq(a.out, b.out)) { stats.same++; return; }
  stats.diff++;
  if (a.st !== b.st) { stats.statusDiff = (stats.statusDiff ?? 0) + 1; console.log("STATUSDIFF", tag, op, a.st, b.st); }
  else if (a.st === 0) { stats.okDiff = (stats.okDiff ?? 0) + 1; console.log("OKDIFF", tag, op); }
  else { const n = (x: Uint8Array) => td.decode(x.subarray(4)).replace(/[^ -~]/g, ""); stats.errNameDiff = (stats.errNameDiff ?? 0) + 1; byOp["errpair " + n(a.out) + " / " + n(b.out)] = (byOp["errpair " + n(a.out) + " / " + n(b.out)] ?? 0) + 1; }
  if (stats.diff <= 15) {
    const show = (x: any) => `${x.st} ${x.out.length}B ${td.decode(x.out.subarray(4, Math.min(x.out.length, 300)))}`;
    console.log(`DIFF ${tag} op${op} req ${req.length}B\n  zig:  ${show(a)}\n  rust: ${show(b)}`);
  }
}
const orig = Core.prototype.call;
Core.prototype.call = function (op: number, json: unknown, bufs: Uint8Array[] = []) {
  const req = build(json, bufs);
  cmp(op, req, "flow");
  if (recorded.length < 200000 && (op !== OP.ingest || Math.random() < 0.05)) recorded.push({ op, json, bufs });
  return orig.call(this, op, json, bufs);
};

const lines = readFileSync(evf, "utf8").split("\n").filter(Boolean);
const qs = JSON.parse(readFileSync(qf, "utf8"));
async function flow(label: string, every: number, tailN: number, useRollups: boolean) {
  const core = await Core.load(rmod);
  const st = new MemoryStorage();
  const eng = new Engine(core, st, { nowUs: () => Date.now() * 1000 }, { sites: null, ownerToken: "", tz: "UTC", compactBatch: 50000, lazyCompactEvery: 0, compactOnQuery: false, saltGraceDays: 2, testMode: true });
  let batch: any[] = [];
  for (let i = 0; i < lines.length; i++) {
    batch.push(JSON.parse(lines[i]));
    if (batch.length === 1000 || i === lines.length - 1) { await eng.ingestMany(batch); batch = []; }
    if ((i + 1) % every === 0 && lines.length - 1 - i > tailN) await eng.compactAll();
  }
  if (tailN === 0) await eng.compactAll();
  const src = storageSource(st);
  for (const q of qs) { try { await runQueries(core, src, [q], { useRollups }); } catch {} }
  // multi-query batches per site, as the dashboard sends
  const bySite = new Map<string, any[]>();
  for (const q of qs) (bySite.get(q.site) ?? bySite.set(q.site, []).get(q.site)!).push(q);
  for (const g of bySite.values()) for (let i = 0; i < g.length; i += 12) { try { await runQueries(core, src, g.slice(i, i + 12), { useRollups }); } catch {} }
  console.log(label, JSON.stringify(stats));
}
await flow("rollups", 20000, 0, true);
await flow("scan", 20000, 0, false);
await flow("tail", 3000, 2500, true);
await flow("mixed", 7000, 0, true);

// ---- fuzz: mutate recorded requests
let seed = 12345;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
const ri = (n: number) => Math.floor(rnd() * n);
function mutBytes(b: Uint8Array): Uint8Array {
  const c = b.slice();
  const k = ri(4);
  if (c.length === 0) return new Uint8Array([ri(256)]);
  if (k === 0) { for (let i = 0; i < 1 + ri(3); i++) c[ri(c.length)] ^= 1 << ri(8); return c; }
  if (k === 1) return c.subarray(0, ri(c.length));
  if (k === 2) { c[ri(c.length)] = [0, 1, 0x7f, 0x80, 0xff][ri(5)]; return c; }
  const i = ri(c.length); c.fill(ri(256), i, Math.min(c.length, i + 1 + ri(8))); return c;
}
const fuzzN = +(fuzzArg ?? 20000);
const nonIngest = recorded.filter((r) => r.op !== OP.ingest);
const ingests = recorded.filter((r) => r.op === OP.ingest);
for (let i = 0; i < fuzzN; i++) {
  const r = nonIngest[ri(nonIngest.length)];
  if (r.bufs.length && rnd() < 0.8) {
    const bufs = r.bufs.slice();
    const j = ri(bufs.length);
    bufs[j] = mutBytes(bufs[j]);
    cmp(r.op, build(r.json, bufs), "fuzzbuf");
  } else {
    cmp(r.op, mutBytes(build(r.json, r.bufs)), "fuzzmsg");
  }
}
// hostile tracker bodies and request facts
const pieces = ['{"d":"site-a","u":"https://a.example.com/x?utm_source=hn&utm_medium=%E2%9C%93+x"', ',"n":"click"', ',"p":{"a":1.5,"b":[1e400,-0.0,123456789012345678901,0.1e1,"x\\u0000y\\ud83d\\ude00"],"c":{"d":null,"e":true}}', ',"p":"str"', ',"p":{"x":1,"x":2}', ',"r":"https://News.Example.org:443/a%20b?q#f"', ',"r":null', ',"s":"mobile"', ',"s":"laptop"', ',"p":[[[[[[]]]]]]', ',"p":{"k":"\\u00e9\\t\\"q\\\\"}', ',"u":"https://[::1]:8080/p"', ',"d":"other"', ',"p":5e-324', ',"p":1e21', ',"p":-12.50', ',"zz":[1,{"q":[]}]'];
for (let i = 0; i < fuzzN; i++) {
  const base = ingests[ri(ingests.length)].json as any;
  let body = pieces[0];
  for (let k = 0; k < ri(4); k++) body += pieces[1 + ri(pieces.length - 1)];
  body += "}";
  if (rnd() < 0.3) body = td.decode(mutBytes(te.encode(body)));
  if (rnd() < 0.05) body = "[".repeat(5000) + "]".repeat(5000);
  const f = { ...base, body };
  if (rnd() < 0.2) f.ua = td.decode(mutBytes(te.encode(f.ua)));
  if (rnd() < 0.05) f.salt = f.salt.slice(1);
  cmp(OP.ingest, build(f, []), "fuzzingest");
  if (rnd() < 0.1) cmp(OP.ingest, mutBytes(build(f, [])), "fuzzingestmsg");
}
console.log("final", JSON.stringify(stats));
const keys = Object.keys(byOp).sort();
for (const k of keys) console.log("  ", k, byOp[k]);
