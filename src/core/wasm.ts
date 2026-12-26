// The Wasm core behind a single call(op, json, bufs) -> {json, bufs}. Same code in the Worker
// and in Node (tests).
export const OP = { ingest: 1, compact: 2, plan: 3, execute: 4, info: 5, events: 6, part: 7, merge: 8, inflate: 9, dayRollup: 10, fxBlock: 11, fxCols: 12, rewrite: 13,
  // the rules (core/rules/src/api.rs)
  sort: 20, channels: 21, labels: 22 } as const;

export class CoreError extends Error {}

export interface Reply<T = any> {
  json: T;
  bufs: Uint8Array[];
}

const te = new TextEncoder();
const td = new TextDecoder();

export class Core {
  private ex: any;
  /** cumulative wall time spent inside Wasm calls, ms (CPU in a Worker: the core does no I/O) */
  coreMs = 0;
  calls = 0;

  private constructor(inst: WebAssembly.Instance) {
    this.ex = inst.exports;
  }

  static async load(mod: WebAssembly.Module): Promise<Core> {
    return new Core(await WebAssembly.instantiate(mod, {}));
  }

  get memoryBytes(): number {
    return (this.ex.memory as WebAssembly.Memory).buffer.byteLength;
  }

  call<T = any>(op: number, json: unknown, bufs: Uint8Array[] = []): Reply<T> {
    const t0 = performance.now();
    const j = te.encode(JSON.stringify(json));
    let total = 8 + j.length + 4 * bufs.length;
    for (const b of bufs) total += b.length;
    const p = this.ex.hb_alloc(total) >>> 0;
    if (p === 0) throw new CoreError("core: out of memory");
    const mem = new Uint8Array((this.ex.memory as WebAssembly.Memory).buffer);
    const dv = new DataView(mem.buffer);
    dv.setUint32(p, j.length, true);
    mem.set(j, p + 4);
    let q = p + 4 + j.length;
    dv.setUint32(q, bufs.length, true);
    q += 4;
    for (const b of bufs) {
      dv.setUint32(q, b.length, true);
      q += 4;
    }
    for (const b of bufs) {
      mem.set(b, q);
      q += b.length;
    }
    const status = this.ex.hb_call(op, p, total);
    const op0 = this.ex.hb_out_ptr() >>> 0;
    const olen = this.ex.hb_out_len() >>> 0;
    // memory may have grown during the call: take a fresh view
    const out = new Uint8Array((this.ex.memory as WebAssembly.Memory).buffer, op0, olen);
    const r = decodeMsg(out);
    this.ex.hb_reset();
    this.coreMs += performance.now() - t0;
    this.calls++;
    if (status !== 0) throw new CoreError((r.json && r.json.error) || "core error");
    return r;
  }
}

/** Parses a message and copies its buffers out of Wasm memory. */
export function decodeMsg(b: Uint8Array): Reply {
  if (b.length < 8) return { json: { error: "empty reply" }, bufs: [] };
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const jl = dv.getUint32(0, true);
  const json = JSON.parse(td.decode(b.subarray(4, 4 + jl)));
  let p = 4 + jl;
  const n = dv.getUint32(p, true);
  p += 4;
  const lens: number[] = [];
  for (let i = 0; i < n; i++) lens.push(dv.getUint32(p + 4 * i, true));
  p += 4 * n;
  const bufs: Uint8Array[] = [];
  for (const l of lens) {
    bufs.push(b.slice(p, p + l));
    p += l;
  }
  return { json, bufs };
}

/** u32-LE length-prefixed concatenation, the core's framing for event records. */
export function frame(recs: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const r of recs) n += 4 + r.length;
  const out = new Uint8Array(n);
  const dv = new DataView(out.buffer);
  let p = 0;
  for (const r of recs) {
    dv.setUint32(p, r.length, true);
    out.set(r, p + 4);
    p += 4 + r.length;
  }
  return out;
}

export function unframe(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  while (p + 4 <= b.length) {
    const n = dv.getUint32(p, true);
    out.push(b.subarray(p + 4, p + 4 + n));
    p += 4 + n;
  }
  return out;
}
