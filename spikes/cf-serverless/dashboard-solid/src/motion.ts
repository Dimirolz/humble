// Motion: one easing and two durations, the same as the CSS tokens (--ease, --t, --t-fast in styles.css).
// Rules: only transform and opacity move; nothing animates on the first paint (motion starts after the first view
// is on screen); prefers-reduced-motion keeps opacity changes and drops every movement.
import { createEffect, on } from "solid-js";

export const EASE = "cubic-bezier(0.25, 1, 0.5, 1)"; // ease-out quart, Chart.js's default that Pirsch uses
export const T = 200, T_FAST = 120;
const rm = matchMedia("(prefers-reduced-motion: reduce)");
let started = false;
export const reduced = () => rm.matches;
export const live = () => started && !document.hidden;
export function startMotion() {
  if (location.search.includes("motion=off")) return; // A/B switch for benches: the same build without motion
  requestAnimationFrame(() => requestAnimationFrame(() => { started = true; document.documentElement.classList.add("motion"); }));
}
const go = (el: Element, kf: Keyframe[], ms = T) => el.animate(kf, { duration: ms, easing: EASE });

/** FLIP: measure the `outer` elements (cards) and the `inner` ones (rows) of the cards on screen, run `update`
 *  (a synchronous DOM change), then slide every element that moved from its old place to the new one. Rows move
 *  relative to their card. Off-screen cards are not looked into: no layout is forced in them (they are
 *  content-visibility: auto), and nobody would see the motion. */
export function flip(outer: string, update: () => void, inner?: string) {
  if (!live() || reduced()) return update();
  const vh = innerHeight, seen = (t: number, b: number) => b > 0 && t < vh;
  const before = new Map<HTMLElement, number>(), parent = new Map<HTMLElement, HTMLElement>();
  for (const o of document.querySelectorAll<HTMLElement>(outer)) {
    const r = o.getBoundingClientRect();
    before.set(o, r.top);
    if (inner && seen(r.top, r.bottom)) for (const e of o.querySelectorAll<HTMLElement>(inner)) { before.set(e, e.getBoundingClientRect().top); parent.set(e, o); }
  }
  update();
  const after = new Map<HTMLElement, number>();
  for (const e of before.keys()) if (e.isConnected) after.set(e, e.getBoundingClientRect().top);
  for (const [e, t1] of after) {
    const t0 = before.get(e)!, h = e.offsetHeight;
    if (!seen(t0, t0 + h) && !seen(t1, t1 + h)) continue;
    let dy = t0 - t1;
    const p = parent.get(e);
    if (p && after.has(p)) dy -= before.get(p)! - after.get(p)!;
    if (Math.abs(dy) >= 1) go(e, [{ transform: `translateY(${dy}px)` }, { transform: "none" }]);
  }
}

/** A number that changed: the new value rises in when it went up, drops in when it went down. */
export function tick(els: (Element | undefined)[], up: boolean) {
  if (!live()) return;
  for (const el of els) if (el) go(el, reduced() ? [{ opacity: 0.35 }, { opacity: 1 }] : [{ opacity: 0, transform: `translateY(${up ? 6 : -6}px)` }, { opacity: 1, transform: "none" }]);
}

/** Something new appeared (a filter chip without View Transitions). */
export function enter(el: Element | null) {
  if (el && live()) go(el, reduced() ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: "scale(0.9)" }, { opacity: 1, transform: "none" }]);
}

/** The clicked row becomes the filter chip: a View Transition morphs the row's label into the chip (Chrome, Safari
 *  18+). Only the two named elements are captured; the rest of the page stays live. Elsewhere the chip pops in. */
export function morph(from: HTMLElement | null, apply: () => void, to: () => HTMLElement | null) {
  const d = document as Document & { startViewTransition?: (f: () => void) => { finished: Promise<void> } };
  if (!from || !live() || reduced() || !d.startViewTransition) { apply(); enter(to()); return; }
  from.style.viewTransitionName = "pick";
  let t: HTMLElement | null = null;
  d.startViewTransition(() => {
    from.style.viewTransitionName = "";
    apply();
    t = to();
    if (t) t.style.viewTransitionName = "pick";
  }).finished.finally(() => { from.style.viewTransitionName = ""; if (t) t.style.viewTransitionName = ""; });
}

/** Segmented control / tabs: a pill under the selected button that slides to the new one (FLIP: the pill takes the
 *  new place at once, then plays from the old place, so only transform moves). */
export function pill(seg: HTMLElement, el: HTMLElement, sel: () => unknown) {
  let x = -1, w = 0;
  const place = (animate: boolean) => {
    const b = seg.querySelector<HTMLElement>("[aria-pressed=true],[aria-selected=true]");
    if (!b) return;
    const nx = b.offsetLeft, nw = b.offsetWidth;
    if (nx === x && nw === w) return;
    el.style.width = nw + "px";
    el.style.transform = `translateX(${nx}px)`;
    if (animate && x >= 0 && live() && !reduced()) go(el, [{ transform: `translateX(${x}px) scaleX(${w / nw})` }, { transform: `translateX(${nx}px)` }]);
    x = nx; w = nw;
    seg.classList.add("has-pill");
  };
  new ResizeObserver(() => place(false)).observe(seg); // first placement after layout, and on resize
  createEffect(on(sel, () => place(true), { defer: true }));
}

/** New chart bars rise from the axis together (one animation on their container). */
export function rise(el: HTMLElement) {
  if (live()) requestAnimationFrame(() => go(el, reduced() ? [{ opacity: 0 }, { opacity: 1 }] : [{ transform: "scaleY(0)" }, { transform: "none" }]));
}

/** One ring pulse on the realtime dot when a poll brings visitors (once per poll, not a loop). */
export function pulse(el: Element | undefined) {
  if (el && live() && !reduced()) el.animate([{ opacity: 0.6, transform: "scale(1)" }, { opacity: 0, transform: "scale(2.6)" }], { duration: 700, easing: "ease-out" });
}
