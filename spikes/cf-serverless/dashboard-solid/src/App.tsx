import { For, Show, createEffect, createSignal, on, onCleanup, onMount, batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { Config, Dim, Filter, Overview, Period, Query, Realtime } from "./data/contract.ts";
import { adapter } from "./data/adapter.ts";
import { METRICS, PERIODS, type Metric, delta, fmt, label, value } from "./format.ts";
import { Chart } from "./parts/Chart.tsx";
import { TopCard, type CardDef } from "./parts/TopCard.tsx";
import { MoreDialog } from "./parts/MoreDialog.tsx";
import { flip, morph, pill, pulse, startMotion, tick } from "./motion.ts";

const api = adapter();
const CARDS: CardDef[] = [
  { name: "Pages", tabs: [["path", "Pages"], ["entry_page", "Entry"], ["exit_page", "Exit"]] },
  { name: "Sources", tabs: [["ref_host", "Referrers"], ["utm_source", "UTM"]] },
  { name: "Countries", tabs: [["country", "Countries"]] },
  { name: "Devices", tabs: [["browser", "Browsers"], ["os", "OS"], ["device", "Devices"]] },
  { name: "Events", tabs: [["event_name", "Events"]] },
];
const DIM_NAME: Record<Dim, string> = { path: "Page", entry_page: "Entry page", exit_page: "Exit page", ref_host: "Referrer", utm_source: "UTM source",
  country: "Country", browser: "Browser", os: "OS", device: "Device", event_name: "Event" };
const RT_MS = 30_000; // realtime poll; each call costs Worker + DO requests on CF Free, so not every 5 s
// nobody touched the page for IDLE_MS: poll every RT_IDLE_MS (a tab left open all day: 288 polls, not 2,880)
const IDLE_MS = 600_000, RT_IDLE_MS = 300_000;

// URL state: ?p=30d&m=pageviews&f=country:DE&f=path:/about/&v=path (shareable, survives reload; other params kept).
// v = the open "Show all" sheet (Umami's ?view=).
function fromUrl(): { q: Query; metric: Metric; view?: Dim } {
  const u = new URLSearchParams(location.search);
  const period = (PERIODS.find((x) => x.id === u.get("p"))?.id ?? "7d") as Period;
  const filters = u.getAll("f").map((s) => { const i = s.indexOf(":"); return { dim: s.slice(0, i) as Dim, value: s.slice(i + 1) }; }).filter((f) => f.dim in DIM_NAME);
  const metric = (METRICS.find((x) => x.id === u.get("m"))?.id ?? "visitors") as Metric;
  const v = u.get("v") as Dim | null;
  return { q: { period, filters }, metric, view: v && v in DIM_NAME ? v : undefined };
}
function toUrl(q: Query, metric: Metric, view?: Dim) {
  const u = new URLSearchParams(location.search);
  u.delete("p"); u.delete("f"); u.delete("m"); u.delete("v");
  if (q.period !== "7d") u.set("p", q.period);
  if (metric !== "visitors") u.set("m", metric);
  for (const f of q.filters) u.append("f", `${f.dim}:${f.value}`);
  if (view) u.set("v", view);
  const s = u.toString();
  history.replaceState(null, "", location.pathname + (s ? "?" + s : ""));
}

export function App() {
  const init = fromUrl();
  const [q, setQ] = createSignal<Query>(init.q);
  const [metric, setMetric] = createSignal<Metric>(init.metric);
  // the overview lives in a store and each response is reconciled by row key, so unchanged rows keep their DOM
  // nodes (and keyboard focus) across filter and period changes
  const [ov, setOv] = createStore<{ v?: Overview }>({});
  const [busy, setBusy] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [cfg, setCfg] = createSignal<Config>();
  const [rt, setRt] = createSignal<Realtime>();
  const [rtOpen, setRtOpen] = createSignal(false);
  const [more, setMore] = createSignal<{ dim: Dim; title: string; total: number; opener: HTMLElement }>();
  const [theme, setTheme] = createSignal(localStorage.getItem("humble-theme") ?? "auto");
  let ring: HTMLElement | undefined, periodSeg!: HTMLDivElement, periodPill!: HTMLSpanElement;
  createEffect(on(rt, (r) => r?.visitors && pulse(ring), { defer: true })); // one pulse per poll: "fresh numbers"
  onMount(() => pill(periodSeg, periodPill, () => q().period));

  let seq = 0;
  // load timing for scripts/v04-measure.mjs: ms since navigation start when the cached copy / the answer is on screen
  const mark = (k: string) => requestAnimationFrame(() => ((window as unknown as Record<string, number>)["__humble_" + k] ??= performance.now()));
  async function load() {
    const my = ++seq, query = q();
    setBusy(true);
    // first paint from this browser's copy of the same view (if any); the request below revalidates it by etag
    const wasEmpty = !ov.v;
    const held = wasEmpty ? api.peek?.(query) : null;
    if (held) { setOv("v", reconcile(held, { key: "key", merge: false })); mark("held"); }
    try {
      const o = await api.overview(query);
      if (my !== seq) return; // a newer request started: drop this answer
      const first = wasEmpty;
      // rows keep their DOM nodes (reconcile by key), so FLIP can slide the ones that changed rank, and cards slide
      // when a card above grows or shrinks
      flip(".lists .card", () => batch(() => { setOv("v", reconcile(o, { key: "key", merge: false })); setError(undefined); setBusy(false); }), "li");
      if (first) { startMotion(); mark("drawn"); }
      if (init.view && ov.v) { openMore(init.view, document.body); init.view = undefined; } // ?v= on load
    } catch (e) {
      if (my !== seq) return;
      batch(() => { setError((e as Error).message || "Could not load the data."); setBusy(false); });
    }
  }
  const sync = () => toUrl(q(), metric(), more()?.dim);
  // a chip row appearing or going away in the sticky header moves the page: slide it instead of jumping
  const update = (next: Query) => { flip("main", () => { setQ(next); sync(); }); load(); };
  const openMore = (dim: Dim, opener: HTMLElement) => {
    const title = CARDS.flatMap((c) => c.tabs).find(([d]) => d === dim)![1];
    const card = CARDS.find((c) => c.tabs.some(([d]) => d === dim))!.name;
    setMore({ dim, title: title === card ? title : `${card}: ${title}`, total: ov.v!.lists[dim].total, opener });
    sync();
  };
  const setPeriod = (period: Period) => update({ ...q(), period });
  const addFilter = (dim: Dim, value: string, row?: HTMLElement) => {
    const fs = q().filters.filter((f) => f.dim !== dim); // one value per dimension: a new pick replaces the old one
    const same = fs.length !== q().filters.length && q().filters.some((f) => f.dim === dim && f.value === value);
    const next = { ...q(), filters: same ? fs : [...fs, { dim, value }] }; // clicking the filtered row again removes it
    if (same) return update(next);
    // the clicked row's label morphs into the new chip in the sticky header
    morph(row?.querySelector<HTMLElement>(".k") ?? null, () => update(next), () => document.querySelector<HTMLElement>(`.chip[data-dim="${dim}"]`));
  };
  const removeFilter = (f: Filter) => update({ ...q(), filters: q().filters.filter((x) => x !== f) });
  const pickMetric = (m: Metric) => { setMetric(m); sync(); };

  let rtTimer: ReturnType<typeof setTimeout> | undefined;
  async function pollRt() {
    clearTimeout(rtTimer);
    try { setRt(await api.realtime()); } catch { /* keep the last value */ }
    if (!document.hidden) rtTimer = setTimeout(pollRt, Date.now() - lastInput > IDLE_MS ? RT_IDLE_MS : RT_MS);
  }
  let lastInput = Date.now();
  const onInput = () => {
    const wasIdle = Date.now() - lastInput > IDLE_MS;
    lastInput = Date.now();
    if (wasIdle && !document.hidden) pollRt(); // back from idle: fresh numbers now, then every RT_MS
  };
  const INPUTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
  const onVis = () => { if (!document.hidden) pollRt(); else clearTimeout(rtTimer); };
  const media = matchMedia("(prefers-color-scheme: dark)");
  const applyTheme = () => {
    const t = theme();
    document.documentElement.dataset.mode = t === "auto" ? (media.matches ? "dark" : "light") : t;
  };
  const cycleTheme = () => {
    const t = { auto: "light", light: "dark", dark: "auto" }[theme()] ?? "auto";
    setTheme(t);
    t === "auto" ? localStorage.removeItem("humble-theme") : localStorage.setItem("humble-theme", t);
    applyTheme();
  };
  onMount(() => {
    load();
    api.config().then(setCfg, () => {});
    pollRt();
    document.addEventListener("visibilitychange", onVis);
    for (const e of INPUTS) addEventListener(e, onInput, { passive: true });
    media.addEventListener("change", applyTheme);
  });
  onCleanup(() => { clearTimeout(rtTimer); document.removeEventListener("visibilitychange", onVis); for (const e of INPUTS) removeEventListener(e, onInput); media.removeEventListener("change", applyTheme); });

  const period = () => PERIODS.find((x) => x.id === q().period)!;
  const empty = () => ov.v && !ov.v.totals.visitors && !ov.v.totals.pageviews;

  return (
    <div class="app" aria-busy={busy()}>
      <Show when={busy() && ov.v}><div class="busy-bar" role="progressbar" aria-label="Loading" /></Show>
      <div class="top">
        <div class="row1">
          <h1 class="brand" style={{ margin: 0, "font-size": "15px" }}><span class="logo" aria-hidden="true" />humble</h1>
          <span class="site">{cfg()?.site ?? ""}</span>
          <span class="grow" />
          <button type="button" class="live" aria-expanded={rtOpen()} onClick={() => setRtOpen(!rtOpen())}
            aria-label={rt() ? `${rt()!.visitors} visitors online in the last 5 minutes. Show pages` : "Visitors online: loading"}>
            <span class={rt()?.visitors ? "dot on" : "dot"} aria-hidden="true"><i ref={ring} /></span>
            <span class="num">{rt() ? rt()!.visitors : "–"}</span> online
          </button>
        </div>
        <div class="row2">
          <div class="seg" role="group" aria-label="Period" ref={periodSeg}>
            <span class="pill" aria-hidden="true" ref={periodPill} />
            <For each={PERIODS}>
              {(x) => <button type="button" data-period={x.id} aria-pressed={q().period === x.id} onClick={() => setPeriod(x.id)}>{x.label}</button>}
            </For>
          </div>
          <span class="grow" />
          <button type="button" class="btn icon" onClick={cycleTheme} aria-label={`Theme: ${theme()}. Change`} title={`Theme: ${theme()}`}>
            <span aria-hidden="true">{theme() === "dark" ? "☾" : theme() === "light" ? "☀" : "◐"}</span>
          </button>
        </div>
        <Show when={rtOpen()}>
          <div class="livepanel" role="region" aria-label="Online now">
            <b>Last 5 minutes</b>
            <Show when={rt()?.pages.length} fallback={<div class="muted">Nobody right now.</div>}>
              <ol>
                <For each={rt()!.pages}>{(r) => <li><span>{r.key}</span><span class="num">{r.visitors}</span></li>}</For>
              </ol>
            </Show>
          </div>
        </Show>
        <div class="filters" role="group" aria-label="Filters">
          <For each={q().filters}>
            {(f) => (
              <button type="button" class="chip" data-dim={f.dim} onClick={() => removeFilter(f)} aria-label={`Remove filter ${DIM_NAME[f.dim]}: ${label(f.dim, f.value)}`}>
                <span class="muted">{DIM_NAME[f.dim]}</span><b>{label(f.dim, f.value)}</b><span class="x" aria-hidden="true">✕</span>
              </button>
            )}
          </For>
          <Show when={q().filters.length > 1}><button type="button" class="link" style={{ "font-size": "13px" }} onClick={() => update({ ...q(), filters: [] })}>Clear all</button></Show>
        </div>
      </div>

      <Show when={error()}>
        <div class="banner error" role="alert">
          <span class="grow"><b>Could not load the data.</b> {error()}{ov.v ? " Showing the last loaded view." : ""}</span>
          <button type="button" class="btn" onClick={load}>Retry</button>
        </div>
      </Show>
      <Show when={!busy() && empty()}>
        <div class="banner" role="status">
          <Show when={q().filters.length} fallback={<span class="grow">No visitors {q().period === "today" ? "today" : `in the last ${period().label}`} yet. A new site? Check that the tracker script is on your pages.</span>}>
            <span class="grow">No visitors match these filters {q().period === "today" ? "today" : `in the last ${period().label}`}.</span>
            <button type="button" class="btn" onClick={() => update({ ...q(), filters: [] })}>Clear filters</button>
          </Show>
        </div>
      </Show>

      <Show when={ov.v} fallback={<Skeleton error={!!error()} />}>
        {(v) => (
          <main class={busy() ? "dim" : ""}>
            <section class="tiles" aria-label={`Totals, compared with the ${period().prev}`}>
              <For each={METRICS}>
                {(x) => {
                  const cur = () => value(v().totals, x.id), prev = () => value(v().prev, x.id);
                  const d = () => delta(cur(), prev(), x.lowerIsBetter);
                  let vEl!: HTMLSpanElement, dEl!: HTMLSpanElement;
                  createEffect(on(cur, (c, was) => { if (was !== undefined && fmt(x.id, c) !== fmt(x.id, was)) tick([vEl, dEl], c > was); }));
                  return (
                    <button type="button" class="tile" data-tile={x.id} aria-pressed={metric() === x.id} onClick={() => pickMetric(x.id)}
                      aria-label={`${x.label}: ${fmt(x.id, cur(), true)}, ${d().spoken} vs ${period().prev}. Show on chart`}
                      title={`${period().prev}: ${fmt(x.id, prev(), true)}`}>
                      <span class="l">{x.label}</span>
                      <span class="v" ref={vEl}>{fmt(x.id, cur())}</span>
                      <span class={`delta ${d().tone}`} ref={dEl}>{d().text}</span>
                    </button>
                  );
                }}
              </For>
            </section>
            <Chart series={v().series} prev={v().prevSeries} metric={metric()} hourly={v().range.granularity === "hour"} partial={v().range.partial}
              prevName={period().prev[0].toUpperCase() + period().prev.slice(1)} />
            <div class="lists">
              <For each={CARDS}>
                {(c) => <TopCard def={c} lists={v().lists} total={v().totals.visitors} events={v().totals.events} onPick={addFilter}
                  filters={q().filters} onMore={(dim, _title, opener) => openMore(dim, opener)} />}
              </For>
            </div>
          </main>
        )}
      </Show>
      <Show when={more()}>
        {(m) => <MoreDialog api={api} q={q()} dim={m().dim} title={m().title} total={m().total} onPick={addFilter} onClose={() => { const o = m().opener; setMore(); sync(); if (o.isConnected && o !== document.body) o.focus(); }} />}
      </Show>
      <footer class="status">
        <span>{cfg() ? `Times in ${cfg()!.tz}` : ""}</span>
        <Show when={ov.v}><span>{period().label}: {ov.v!.range.from} – {ov.v!.range.to}, compared with {ov.v!.range.prevFrom} – {ov.v!.range.prevTo}{ov.v!.range.partial ? " (same time of day)" : ""}</span></Show>
        <span>humble · privacy-friendly, no cookies</span>
      </footer>
    </div>
  );
}

function Skeleton(p: { error: boolean }) {
  return (
    <div aria-hidden="true" style={{ display: p.error ? "none" : undefined }}>
      <div class="tiles">
        <For each={METRICS}>{() => <div class="tile"><span class="sk" style={{ width: "60%", height: "14px" }} /><span class="sk" style={{ width: "45%", height: "26px", "margin-top": "4px" }} /></div>}</For>
      </div>
      <div class="card" style={{ height: "236px", padding: "12px" }}><span class="sk" style={{ height: "100%" }} /></div>
      <div class="lists">
        <For each={CARDS}>{() => (
          <div class="card" style={{ padding: "12px" }}>
            <span class="sk" style={{ width: "40%", height: "18px" }} />
            <For each={[1, 2, 3, 4, 5]}>{(i) => <span class="sk" style={{ width: `${100 - i * 12}%`, height: "22px", "margin-top": "10px" }} />}</For>
          </div>
        )}</For>
      </div>
    </div>
  );
}
