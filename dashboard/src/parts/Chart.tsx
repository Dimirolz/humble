import { For, Index, Show, createMemo, createSignal, createEffect, on, onCleanup } from "solid-js";
import type { Granularity, Note, NoteEdit, Point, Totals } from "../data/contract.ts";
import { NoteCard, NoteLane, bucketsOf } from "./Notes.tsx";
import { type Metric, METRICS, bucketLabel, compare, fmt, fmtTick, unit, value } from "../format.ts";

/** Up to this many per bucket, people are counted, not charted: one dot each (the signature, see DIRECTION.md). */
const TALLY = 12;

/** Round up to 1, 2 or 5 × 10^k so the grid labels read well. */
function niceMax(v: number): number {
  if (v <= 0) return 2;
  if (v < 10) return Math.max(2, Math.ceil(v / 2) * 2);
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((s) => m <= s)! * p;
}

/** The answer and its picture. The big number is the period total, or one bucket while the chart is being read
 *  (hover, touch, arrow keys), so there is no tooltip box under the thumb. The previous period is a faint
 *  column with a tick at its top, behind each ink bar. */
export function Figure(p: { totals: Totals; prevTotals: Totals; series: Point[]; prev: Point[]; metric: Metric; gran: Granularity; partial: boolean; cur: string; prevName: string; since?: string;
  notes?: Note[]; canEdit?: boolean; canPublish?: boolean; onNote?: (id: number | null, e: NoteEdit | null) => Promise<void> }) {
  const hourly = () => p.gran === "hour";
  const [hover, setAt] = createSignal<number | null>(null);
  // the picked bucket (a tap or click; Enter on the keyboard): its notes open below the chart, and the big number
  // stays on it after the pointer leaves. A new view (another period or filter) lets go.
  const [sel, setSel] = createSignal<number | null>(null);
  const [adding, setAdding] = createSignal(false);
  const at = () => hover() ?? sel();
  createEffect(on(() => p.series, () => { setSel(null); setAdding(false); }, { defer: true }));
  const marks = createMemo(() => bucketsOf(p.notes ?? [], p.series, p.gran));
  const selNotes = () => (sel() === null ? [] : marks().get(sel()!) ?? []);
  const card = () => sel() !== null && p.series[sel()!] && (selNotes().length > 0 || adding());
  let fig!: HTMLElement;
  const away = (e: PointerEvent) => { if (sel() !== null && !fig.contains(e.target as Node)) { setSel(null); setAdding(false); } };
  document.addEventListener("pointerdown", away);
  onCleanup(() => document.removeEventListener("pointerdown", away));
  const m = () => METRICS.find((x) => x.id === p.metric)!;
  const cur = createMemo(() => p.series.map((s) => value(s, p.metric)));
  const prv = createMemo(() => p.prev.map((s) => value(s, p.metric)));
  const n = () => Math.max(cur().length, 1);
  const peak = createMemo(() => Math.max(...cur(), ...prv(), 0));
  const tally = () => (p.metric === "visitors" || p.metric === "pageviews") && peak() > 0 && peak() <= TALLY;
  const rows = () => (peak() <= TALLY / 2 ? TALLY / 2 : TALLY); // few readers: bigger dots
  const top = createMemo(() => (tally() ? rows() : p.metric === "visit_duration" ? Math.max(60, Math.ceil(peak() / 60) * 60) : p.metric === "bounce_rate" ? 100 : niceMax(peak())));
  // the unfinished bucket (today, or the current hour) is drawn lighter
  const partAt = createMemo(() => {
    if (!p.partial) return -1;
    if (!hourly()) return p.series.length - 1;
    for (let i = p.series.length - 1; i >= 0; i--) if (p.series[i].pageviews) return i;
    return -1;
  });
  const i = () => (at() !== null && p.series[at()!] ? at()! : -1);
  const big = () => (i() < 0 ? value(p.totals, p.metric) : cur()[i()]);
  const note = () => {
    if (i() < 0) return p.since ? `Since ${p.since}` : compare(p.metric, p.totals, p.prevTotals, p.prevName);
    const s = p.series[i()], q = p.prev[i()];
    const when = hourly() ? (p.prevName.startsWith("yesterday") ? "yesterday" : "the day before") : p.gran === "day" ? "on " + bucketLabel(q?.t ?? "", "day") : "in " + bucketLabel(q?.t ?? "", p.gran).replace(/^W/, "the w");
    return bucketLabel(s.t, p.gran) + (i() === partAt() ? ", so far" : "") + (q && !p.since ? ` · ${fmt(p.metric, prv()[i()], true)} ${when}` : "");
  };
  const pickAt = (e: PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const k = Math.max(0, Math.min(n() - 1, Math.floor(((e.clientX - r.left) / r.width) * n())));
    if (e.type !== "pointerdown") return void setAt(k);
    const again = sel() === k; // a second tap on the same bucket lets go
    setAdding(false);
    setSel(again ? null : k);
    setAt(again && e.pointerType !== "mouse" ? null : k);
  };
  const onKey = (e: KeyboardEvent) => {
    const k = { ArrowRight: 1, ArrowLeft: -1, Home: -1e9, End: 1e9 }[e.key];
    if (k === undefined) {
      if (e.key === "Escape") { setAt(null); setSel(null); setAdding(false); }
      if (e.key === "Enter" && hover() !== null) { setSel(hover()); setAdding(false); }
      return;
    }
    e.preventDefault();
    setAt(Math.max(0, Math.min(n() - 1, (at() ?? (k > 0 ? -1 : n())) + k)));
  };
  const per = () => p.gran;
  const one = () => unit(p.metric, 1);
  return (
    <section class="figure" aria-labelledby="chart-h" ref={fig}>
      <h2 id="chart-h" class="sr">{m().label} per {per()}</h2>
      <div class="answer">
        <p class="big"><span class="v">{fmt(p.metric, big(), true)}</span> <span class="u">{unit(p.metric, big())}</span></p>
        <p class="cmp">{note()}</p>
      </div>
      <div class="chart">
        <div class="plot" classList={{ tally: tally() }} style={{ "--rows": rows() }} tabIndex={0} role="group"
          aria-label={`${m().label} per ${per()}, ${p.cur.toLowerCase()}. Use the arrow keys to read each ${per()}.`}
          onPointerMove={pickAt} onPointerDown={pickAt} onPointerLeave={(e) => e.pointerType === "mouse" && setAt(null)}
          onKeyDown={onKey} onBlur={() => setAt(null)}>
          <Show when={!tally()}><i class="grid" style={{ top: 0 }} /><i class="grid" style={{ top: "50%" }} /></Show>
          <Index each={cur()}>
            {(v, k) => (
              <div class="col" classList={{ on: at() === k }}>
                <Show when={prv()[k] > 0}><i class="prev" style={{ height: `${(100 * prv()[k]) / top()}%` }} /></Show>
                <Show when={tally()} fallback={<i class="bar" classList={{ part: partAt() === k }} style={{ transform: `scaleY(${v() / top()})` }} />}>
                  <span class="bar dots"><Index each={Array.from({ length: Math.round(v()) })}>{() => <i />}</Index></span>
                </Show>
              </div>
            )}
          </Index>
        </div>
        <div class="yax" aria-hidden="true">
          <Show when={!tally()} fallback={<span style={{ bottom: `${(100 * (peak() - 0.5)) / rows()}%` }}>{peak()}</span>}>
            <For each={[top(), top() / 2]}>{(t) => <span style={{ bottom: `${(100 * t) / top()}%` }}>{fmtTick(p.metric, t)}</span>}</For>
          </Show>
        </div>
      </div>
      <NoteLane n={n()} at={marks()} sel={sel()} />
      <div class="xlab" aria-hidden="true">
        <span>{p.series[0] ? bucketLabel(p.series[0].t, p.gran, true) : ""}</span>
        <Show when={p.series.length > 2}><span>{bucketLabel(p.series[p.series.length >> 1].t, p.gran, true)}</span></Show>
        <span>{p.series.length ? bucketLabel(p.series[p.series.length - 1].t, p.gran, true) : ""}</span>
      </div>
      {/* the legend row; with a bucket picked by a key that may annotate and no note there yet: "Add a note" in its place (same height) */}
      <Show when={p.canEdit && sel() !== null && !selNotes().length && !adding() && p.series[sel()!]} fallback={
        <div class="legend" aria-hidden="true">
          <span><i class={tally() ? "key dot" : "key"} />{tally() ? `1 ${one()}` : p.cur}</span>
          <span style={{ visibility: p.since ? "hidden" : undefined }}><i class="key p" />{((s) => s[0].toUpperCase() + s.slice(1))(p.prevName.replace(/^the /, ""))}</span>
          <Show when={(p.notes?.length ?? 0) > 0}><span class="lk"><i class="g" />{p.canEdit ? "Notes: tap a day" : "Notes"}</span></Show>
        </div>}>
        <div class="legend"><button type="button" class="addnote" data-note="add" onClick={() => setAdding(true)}>+ Add a note on {bucketLabel(p.series[sel()!].t, p.gran)}</button></div>
      </Show>
      <Show when={card()}>
        <NoteCard t={p.series[sel()!].t} gran={p.gran} notes={selNotes()} canEdit={!!p.canEdit} canPublish={!!p.canPublish}
          save={async (id, e) => { await p.onNote!(id, e); setAdding(false); }} close={() => { setSel(null); setAdding(false); }} />
      </Show>
      <div class="sr" aria-live="polite">{i() < 0 ? "" : `${fmt(p.metric, big(), true)} ${unit(p.metric, big())}, ${note()}`}</div>
    </section>
  );
}
