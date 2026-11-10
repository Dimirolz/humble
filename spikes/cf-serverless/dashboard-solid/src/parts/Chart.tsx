import { For, Index, Show, createMemo, createSignal } from "solid-js";
import type { Point } from "../data/contract.ts";
import { type Metric, METRICS, bucketLabel, fmt, fmtTick, value } from "../format.ts";
import { rise } from "../motion.ts";

/** Round up to 1, 2 or 5 × 10^k so the grid labels read well. */
function niceMax(v: number): number {
  if (v <= 0) return 2;
  if (v < 10) return Math.max(2, Math.ceil(v / 2) * 2); // small counts: even, so the middle line is a whole number
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

/** Main chart: bars for the current period, a dashed line for the previous one. Hover, tap or arrow keys read a
 *  bucket; the reading is announced to screen readers. Labels are HTML so the SVG can stretch. */
export function Chart(p: { series: Point[]; prev: Point[]; metric: Metric; hourly: boolean; partial: boolean; prevName: string }) {
  const [at, setAt] = createSignal<number | null>(null);
  const m = () => METRICS.find((x) => x.id === p.metric)!;
  const cur = createMemo(() => p.series.map((s) => value(s, p.metric)));
  const prv = createMemo(() => p.prev.map((s) => value(s, p.metric)));
  const n = () => Math.max(cur().length, 1);
  const top = createMemo(() => {
    const raw = Math.max(...cur(), ...prv(), 0);
    return p.metric === "visit_duration" ? Math.max(60, Math.ceil(raw / 60) * 60) : p.metric === "bounce_rate" ? 100 : niceMax(raw);
  });
  // the unfinished bucket (today, or the current hour) is drawn faded, like Fathom's dotted last point
  const partAt = createMemo(() => {
    if (!p.partial) return -1;
    if (!p.hourly) return p.series.length - 1;
    for (let i = p.series.length - 1; i >= 0; i--) if (p.series[i].pageviews) return i;
    return -1;
  });
  const W = 1000, H = 100;
  const bw = () => (W / n()) * 0.72;
  const x = (i: number) => (W / n()) * (i + 0.5);
  const y = (v: number) => H - (H * v) / top();
  const line = () => prv().map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join("");
  const total = () => {
    const c = cur();
    if (p.metric === "visitors" || p.metric === "pageviews") return fmt(p.metric, c.reduce((a, b) => a + b, 0), true) + " in total";
    return "";
  };
  const reading = (i: number) => {
    const s = p.series[i], q = p.prev[i];
    return { when: bucketLabel(s.t, p.hourly) + (i === partAt() ? " (so far)" : ""), val: `${fmt(p.metric, cur()[i], true)} ${m().label.toLowerCase().replace(/s$/, cur()[i] === 1 ? "" : "s")}`, prev: q ? `${bucketLabel(q.t, p.hourly)}: ${fmt(p.metric, prv()[i], true)}` : "" };
  };
  const pickAt = (e: PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setAt(Math.max(0, Math.min(n() - 1, Math.floor(((e.clientX - r.left) / r.width) * n()))));
  };
  const onKey = (e: KeyboardEvent) => {
    const k = { ArrowRight: 1, ArrowLeft: -1, Home: -1e9, End: 1e9 }[e.key];
    if (k === undefined) { if (e.key === "Escape") setAt(null); return; }
    e.preventDefault();
    setAt(Math.max(0, Math.min(n() - 1, (at() ?? (k > 0 ? -1 : n())) + k)));
  };
  const ticks = () => [top(), top() / 2];
  return (
    <section class="card chart" aria-labelledby="chart-h">
      <header>
        <h2 id="chart-h">{m().label} per {p.hourly ? "hour" : "day"}</h2>
        <span class="grow" />
        <span class="legend" aria-hidden="true"><span><i />Current</span><span><i class="p" />{p.prevName}</span></span>
      </header>
      <div class="plot" tabIndex={0} role="group"
        aria-label={`${m().label} per ${p.hourly ? "hour" : "day"}, ${total()}. Use the arrow keys to read each ${p.hourly ? "hour" : "day"}.`}
        onPointerMove={pickAt} onPointerDown={pickAt} onPointerLeave={(e) => e.pointerType === "mouse" && setAt(null)}
        onKeyDown={onKey} onBlur={() => setAt(null)}>
        <For each={ticks()}>{(t) => <span class="ylab" style={{ top: `${100 - (100 * t) / top()}%` }}>{fmtTick(p.metric, t)}</span>}</For>
        {/* Bars are HTML boxes scaled with transform (SVG transforms are not composited). Same bucket count (a filter):
            each bar's transform transitions to its new height. New count (a period): remount, and the whole set rises
            from the axis as one animation (30 per-bar animations cost a style recalc each, every frame). */}
        <Show when={n()} keyed>
          {(_n) => (
            <div class="bars" aria-hidden="true" ref={rise}>
              <Index each={cur()}>
                {(v, i) => <i class="bar" classList={{ on: at() === i, part: partAt() === i }} style={{ left: `${x(i) / 10 - bw() / 20}%`, width: `${bw() / 10}%`, transform: `scaleY(${v() / top()})` }} />}
              </Index>
            </div>
          )}
        </Show>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <line class="grid" x1="0" x2={W} y1="0" y2="0" />
          <line class="grid" x1="0" x2={W} y1={H / 2} y2={H / 2} />
          <line class="grid" x1="0" x2={W} y1={H} y2={H} />
          <Show when={n()} keyed>{(_n) => <path class="prevline" d={line()} />}</Show>
        </svg>
        <Show when={at() !== null && p.series[at()!]}>
          {(_) => {
            const r = () => reading(at()!);
            const left = () => Math.min(85, Math.max(15, ((at()! + 0.5) / n()) * 100));
            return (
              <div class="tip" style={{ left: `${left()}%` }}>
                {r().when}<br /><b>{r().val}</b><Show when={r().prev}><br /><span class="muted">{r().prev}</span></Show>
              </div>
            );
          }}
        </Show>
      </div>
      <div class="xlab" aria-hidden="true">
        <span>{p.series[0] ? bucketLabel(p.series[0].t, p.hourly, true) : ""}</span>
        <Show when={p.series.length > 2}><span>{bucketLabel(p.series[p.series.length >> 1].t, p.hourly, true)}</span></Show>
        <span>{p.series.length ? bucketLabel(p.series[p.series.length - 1].t, p.hourly, true) : ""}</span>
      </div>
      <div class="sr" aria-live="polite">{at() !== null && p.series[at()!] ? `${reading(at()!).when}: ${reading(at()!).val}. Previous ${reading(at()!).prev}` : ""}</div>
    </section>
  );
}
