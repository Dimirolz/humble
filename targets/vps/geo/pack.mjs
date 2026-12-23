// Packs the two address tables the binary carries (run by hand, about once a month; the result is committed):
//   node targets/vps/geo/pack.mjs <dbip-country-lite.csv.gz> <ip2asn-combined.tsv.gz>
// country.bin: IP to Country Lite by DB-IP (https://db-ip.com, CC BY 4.0)
// net.bin:     networks of clouds (1) and hosting companies (2), from iptoasn.com (public domain) and the lists of
//              src/adapters/cloudflare/bots.ts
// Format (src/geo.rs): "hgeo" 1 <value bytes> 0 0, u32 blocks v4, u32 blocks v6, the index (u32 first address, u32 offset;
// v6: the upper 64 bits), u32 end offset, then blocks: raw deflate of u16 count, varint steps, values. IPv6 is cut at /64.
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, deflateRawSync } from "node:zlib";
import { build } from "esbuild";

const [dbip, asn] = process.argv.slice(2);
const here = import.meta.dirname;
const lines = (f) => gunzipSync(readFileSync(f)).toString("utf8").split("\n").filter(Boolean);
const v4 = (s) => s.split(".").reduce((a, x) => a * 256n + BigInt(x), 0n);
function v6(s) {
  const [a, b] = s.split("::");
  const l = a ? a.split(":") : [], r = b ? b.split(":") : [];
  const g = b === undefined ? l : [...l, ...Array(8 - l.length - r.length).fill("0"), ...r];
  return g.slice(0, 4).reduce((x, y) => (x << 16n) | BigInt(parseInt(y, 16)), 0n);
}
/** [start, end, value] rows (sorted) -> places where the value changes */
function steps(rows, none, bits) {
  const out = [];
  const put = (at, v) => {
    if (out.length && out.at(-1)[0] === at) out.pop();
    if (!out.length || out.at(-1)[1] !== v) out.push([at, v]);
  };
  let pos = 0n;
  put(0n, none);
  for (const [a, b, v] of rows) {
    if (a > pos) put(pos, none);
    put(a, v);
    pos = b + 1n;
  }
  if (pos < 1n << BigInt(bits)) put(pos, none);
  return out;
}
function pack(file, width, s4, s6) {
  const N = 1024, blocks = [[], []], idx = [[], []];
  [s4, s6].forEach((s, f) => {
    for (let i = 0; i < s.length; i += N) {
      const part = s.slice(i, i + N), b = [part.length & 255, part.length >> 8];
      let p = part[0][0];
      for (const [k] of part) {
        let d = k - p;
        for (p = k; d > 127n; d >>= 7n) b.push(Number(d & 127n) | 128);
        b.push(Number(d));
      }
      for (const [, v] of part) b.push(...v);
      idx[f].push(part[0][0]);
      blocks[f].push(deflateRawSync(Buffer.from(b), { level: 9 }));
    }
  });
  const head = Buffer.alloc(16 + idx[0].length * 8 + idx[1].length * 12 + 4);
  head.write("hgeo", 0, "latin1");
  head[4] = 1;
  head[5] = width;
  head.writeUInt32LE(idx[0].length, 8);
  head.writeUInt32LE(idx[1].length, 12);
  let p = 16, off = head.length;
  idx[0].forEach((k, i) => { p = head.writeUInt32LE(Number(k), p); p = head.writeUInt32LE(off, p); off += blocks[0][i].length; });
  idx[1].forEach((k, i) => { p = head.writeBigUInt64LE(k, p); p = head.writeUInt32LE(off, p); off += blocks[1][i].length; });
  head.writeUInt32LE(off, p);
  const all = Buffer.concat([head, ...blocks[0], ...blocks[1]]);
  writeFileSync(`${here}/${file}`, all);
  console.log(file, all.length, "bytes;", s4.length, "+", s6.length, "steps");
}
// of IPv6 only 2000::/3 is in use on the internet; the lists give the rest to somebody too
const split = (rows) => [rows.filter((r) => !r[0].includes(":")), rows.filter((r) => /^[23][0-9a-f]{3}:/.test(r[0]))]
  .map((rs, f) => rs.map(([a, b, v]) => [f ? v6(a) : v4(a), f ? v6(b) : v4(b), v]).filter((r, i, all) => !i || r[1] > all[i - 1][1])
    .map((r, i, all) => (i && r[0] <= all[i - 1][1] ? [all[i - 1][1] + 1n, r[1], r[2]] : r)));

const cc = (c) => { const b = /^[A-Z]{2}$/.test(c) && c !== "ZZ" ? [c.charCodeAt(0), c.charCodeAt(1)] : [0, 0]; return intern(b); };
const seen = new Map();
const intern = (b) => { const k = b.join(); if (!seen.has(k)) seen.set(k, b); return seen.get(k); };
const none = intern([0, 0]);
pack("country.bin", 2, ...split(lines(dbip).map((l) => { const [a, b, c] = l.split(","); return [a, b, cc(c)]; })).map((r, f) => steps(r, none, f ? 64 : 32)));

const out = await build({ entryPoints: [`${here}/../../../src/adapters/cloudflare/bots.ts`], bundle: true, write: false, format: "esm" });
const { CLOUD_ASNS, HOSTING_ASNS } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].contents).toString("base64"));
const [n0, n1, n2] = [[0], [1], [2]];
const nets = lines(asn).map((l) => l.split("\t")).map(([a, b, n]) => [a, b, CLOUD_ASNS.has(+n) ? n1 : HOSTING_ASNS.has(+n) ? n2 : n0]);
pack("net.bin", 1, ...split(nets).map((r, f) => steps(r, n0, f ? 64 : 32)));
