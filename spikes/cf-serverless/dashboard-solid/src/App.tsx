import { For, Show, createSignal, onCleanup, onMount, batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { Config, Dim, Filter, Overview, Period, Query, Realtime } from "./data/contract.ts";
import { adapter } from "./data/adapter.ts";
import { METRICS, PERIODS, type Metric, delta, fmt, label, value } from "./format.ts";
import { Figure } from "./parts/Chart.tsx";
import { TopList, type ListDef } from "./parts/TopList.tsx";
import { MoreDialog } from "./parts/MoreDialog.tsx";
import { FirstRun } from "./parts/FirstRun.tsx";

const api = adapter();
const LISTS: ListDef[] = [
  { name: "Pages", tabs: [["path", "Pages"], ["entry_page", "Entry"], ["exit_page", "Exit"]] },
  { name: "Sources", tabs: [["ref_host", "Referrers"], ["utm_source", "UTM"]] },
  { name: "Countries", tabs: [["country", "Countries"]] },
  { name: "Devices", tabs: [["browser", "Browsers"], ["os", "OS"], ["device", "Devices"]] },
  { name: "Events", tabs: [["event_name", "Events"]] },
];
const DIM_NAME: Record<Dim, string> = { path: "Page", entry_page: "Entry page", exit_page: "Exit page", ref_host: "Referrer", utm_source: "UTM source",
  country: "Country", browser: "Browser", os: "OS", device: "Device", event_name: "Event" };
const RT_MS = 30_000; // realtime poll; each call costs Worker + DO requests on CF Free, so not every 5 s
// nobody touched the page for IDLE_MS: poll every RT_IDLE_MS (a tab left open all day: ~306 polls, not 2,880)
const IDLE_MS = 600_000, RT_IDLE_MS = 300_000;
const THEMES = ["auto", "light", "dark"] as const;

// URL state: ?p=30d&m=pageviews&f=country:DE&f=path:/about/&v=path (shareable, survives reload; other params kept).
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
  // The overview is reconciled by row key, so unchanged rows keep their DOM nodes (and keyboard focus).
  // `p` is the period of the data on screen: every word about the period follows the data, not the tapped button,
  // so words and numbers change in the same frame.
  const [ov, setOv] = createStore<{ v?: Overview; p: Period }>({ p: init.q.period });
  const [busy, setBusy] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [cfg, setCfg] = createSignal<Config>();
  const [arrived, setArrived] = createSignal(false); // the first run saw its first view
  const [rt, setRt] = createSignal<Realtime>();
  const [rtOpen, setRtOpen] = createSignal(false);
  const [more, setMore] = createSignal<{ dim: Dim; title: string; total: number; opener: HTMLElement }>();
  const [theme, setTheme] = createSignal(localStorage.getItem("humble-theme") ?? "auto");
  let seq = 0;
  // load timing for scripts/v04-measure.mjs: ms since navigation start when the kept copy / the answer is on screen
  const mark = (k: string) => requestAnimationFrame(() => ((window as unknown as Record<string, number>)["__humble_" + k] ??= performance.now()));
  async function load() {
    const my = ++seq, query = q();
    setBusy(true);
    // first paint from this browser's kept copy of the same view (if any); the request below revalidates it by etag.
    // The copy and its words go on screen in one batch, like an answer.
    const wasEmpty = !ov.v;
    const held = wasEmpty ? api.peek?.(query) : null;
    if (held) { batch(() => { setOv("v", reconcile(held, { key: "key", merge: false })); setOv("p", query.period); }); mark("held"); }
    try {
      const o = await api.overview(query);
      if (my !== seq) return; // a newer request started: drop this answer
      batch(() => { setOv("v", reconcile(o, { key: "key", merge: false })); setOv("p", query.period); setError(undefined); setBusy(false); });
      // size transitions start only after the first answer is on screen: nothing animates on the first paint, and
      // the kept copy is replaced by the answer in one frame
      if (wasEmpty) { requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.add("motion"))); mark("drawn"); }
      if (init.view && ov.v) { openMore(init.view, document.body); init.view = undefined; } // ?v= on load
    } catch (e) {
      if (my !== seq) return;
      batch(() => { setError((e as Error).message || "Could not load the data."); setBusy(false); });
    }
  }
  const sync = () => toUrl(q(), metric(), more()?.dim);
  const update = (next: Query) => { setQ(next); sync(); load(); };
  const openMore = (dim: Dim, opener: HTMLElement) => {
    const title = LISTS.flatMap((c) => c.tabs).find(([d]) => d === dim)![1];
    const group = LISTS.find((c) => c.tabs.some(([d]) => d === dim))!.name;
    setMore({ dim, title: title === group ? title : `${group}: ${title}`, total: ov.v!.lists[dim].total, opener });
    sync();
  };
  const setPeriod = (period: Period) => update({ ...q(), period });
  const addFilter = (dim: Dim, value: string) => {
    const fs = q().filters.filter((f) => f.dim !== dim); // one value per dimension: a new pick replaces the old one
    const same = q().filters.some((f) => f.dim === dim && f.value === value); // the filtered row again: remove it
    update({ ...q(), filters: same ? fs : [...fs, { dim, value }] });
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
  const pickTheme = (t: string) => {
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

  const shown = () => PERIODS.find((x) => x.id === ov.p)!;
  const prevName = () => shown().prev + (ov.p === "today" && ov.v?.range.partial ? " at this time" : "");
  const empty = () => ov.v && !ov.v.totals.visitors && !ov.v.totals.pageviews;
  const firstRun = () => !busy() && empty() && !q().filters.length && !arrived() && !!cfg()?.no_data_yet;
  const inPeriod = () => (ov.p === "today" ? "today" : `in the ${shown().cur.toLowerCase()}`);
  const online = () => rt()?.visitors ?? 0;

  return (
    <div class="app" aria-busy={busy()}>
      <Show when={busy() && ov.v}><div class="busy-bar" role="progressbar" aria-label="Loading" /></Show>
      <header class="head">
        <h1>humble</h1>
        <span class="site">{cfg()?.site ?? ""}</span>
        <button type="button" class="live" aria-expanded={rtOpen()} onClick={() => setRtOpen(!rtOpen())}
          aria-label={rt() ? `${online()} reading now, in the last 5 minutes. Show pages` : "Reading now: loading"}>
          <i class="dot" classList={{ on: online() > 0 }} aria-hidden="true" /><span class="num">{rt() ? online() : "–"}</span> reading now
        </button>
      </header>
      <Show when={rtOpen()}>
        <div class="livepanel" role="region" aria-label="Reading now">
          <Show when={rt()?.pages.length} fallback={<p>Nobody in the last 5 minutes.</p>}>
            <p>Read in the last 5 minutes</p>
            <ol><For each={rt()!.pages}>{(r) => <li><span class="k">{r.key}</span><span class="n">{r.visitors}</span></li>}</For></ol>
          </Show>
        </div>
      </Show>
      <div class="bar2">
        <div class="words" role="group" aria-label="Period">
          <For each={PERIODS}>
            {(x) => <button type="button" data-period={x.id} aria-pressed={q().period === x.id} onClick={() => setPeriod(x.id)}>{x.label}</button>}
          </For>
        </div>
        {/* always one line high, so a filter never moves the page */}
        <div class="filters" role="group" aria-label="Filters">
          <For each={q().filters}>
            {(f) => (
              <button type="button" class="chip" data-dim={f.dim} onClick={() => removeFilter(f)} aria-label={`Remove filter ${DIM_NAME[f.dim]}: ${label(f.dim, f.value)}`}>
                <span>{DIM_NAME[f.dim]}</span><b>{label(f.dim, f.value)}</b><i aria-hidden="true">×</i>
              </button>
            )}
          </For>
          <Show when={!q().filters.length}><span class="hint">Tap any row to filter</span></Show>
          <Show when={q().filters.length > 1}><button type="button" class="clear" onClick={() => update({ ...q(), filters: [] })}>Clear all</button></Show>
        </div>
      </div>

      <Show when={error()}>
        <div class="banner error" role="alert">
          <p><b>Could not load the data.</b> {error()}{ov.v ? " Showing the last loaded view." : ""}</p>
          <button type="button" class="btn" onClick={load}>Retry</button>
        </div>
      </Show>
      {/* v0.5 first run: a site that has never logged a view shows the snippet, a live wait and the agent */}
      <Show when={firstRun() ? cfg() : undefined}>
        {(c) => <FirstRun api={api} site={c().site} onLive={setRt} onArrived={() => { setArrived(true); load(); }} />}
      </Show>
      <Show when={!busy() && empty() && !firstRun()}>
        <div class="banner" role="status">
          <Show when={q().filters.length} fallback={<p>No visitors {inPeriod()} yet. If the site is new, check that the tracker script is on your pages.</p>}>
            <p>No visitors match these filters {inPeriod()}.</p>
            <button type="button" class="btn" onClick={() => update({ ...q(), filters: [] })}>Clear filters</button>
          </Show>
        </div>
      </Show>

      <Show when={ov.v} fallback={<Skeleton error={!!error()} />}>
        {(v) => (
          <main>
            <Figure totals={v().totals} prevTotals={v().prev} series={v().series} prev={v().prevSeries} metric={metric()}
              hourly={v().range.granularity === "hour"} partial={v().range.partial} cur={shown().cur} prevName={prevName()} />
            <section class="tiles" aria-label={`Totals, compared with ${prevName()}`}>
              <For each={METRICS}>
                {(x) => {
                  const cur = () => value(v().totals, x.id), prev = () => value(v().prev, x.id);
                  const d = () => delta(cur(), prev());
                  return (
                    <button type="button" class="tile" data-tile={x.id} aria-pressed={metric() === x.id} onClick={() => pickMetric(x.id)}
                      aria-label={`${x.label}: ${fmt(x.id, cur(), true)}, ${d().spoken} vs ${prevName()}. Show on chart`}
                      title={`${x.label}. ${prevName()}: ${fmt(x.id, prev(), true)}`}>
                      <span class="l">{x.short}</span>
                      <span class="v">{fmt(x.id, cur())}</span>
                      <span class="delta">{d().text || " "}</span>
                    </button>
                  );
                }}
              </For>
            </section>
            <div class="lists">
              <For each={LISTS}>
                {(c) => <TopList def={c} lists={v().lists} total={v().totals.visitors} events={v().totals.events} onPick={addFilter}
                  filters={q().filters} onMore={openMore} />}
              </For>
            </div>
          </main>
        )}
      </Show>
      <Show when={more()}>
        {(m) => <MoreDialog api={api} q={q()} dim={m().dim} title={m().title} total={m().total} onPick={addFilter} onClose={() => { const o = m().opener; setMore(); sync(); if (o.isConnected && o !== document.body) o.focus(); }} />}
      </Show>
      <footer class="foot">
        <Show when={ov.v}><p>{shown().cur}: {ov.v!.range.from} to {ov.v!.range.to}, compared with {ov.v!.range.prevFrom} to {ov.v!.range.prevTo}{ov.v!.range.partial ? " (same time of day)" : ""}.{cfg() ? ` Times in ${cfg()!.tz}.` : ""}</p></Show>
        <p>humble counts visits without cookies.</p>
        <div class="words theme" role="group" aria-label="Theme">
          <For each={THEMES}>{(t) => <button type="button" data-theme={t} aria-pressed={theme() === t} onClick={() => pickTheme(t)}>{t[0].toUpperCase() + t.slice(1)}</button>}</For>
        </div>
      </footer>
    </div>
  );
}

/** First load: the same layout in still grey blocks (no shimmer), so nothing jumps when the data lands. */
function Skeleton(p: { error: boolean }) {
  return (
    <div class="skel" aria-hidden="true" style={{ display: p.error ? "none" : undefined }}>
      <div class="answer"><i style={{ width: "150px", height: "40px" }} /><i style={{ width: "250px", height: "14px", "margin-top": "12px" }} /></div>
      <i class="plot" />
      <i style={{ height: "70px", "margin-top": "44px" }} />
      <For each={[78, 52, 40, 31, 24, 18]}>{(w) => <i style={{ width: `${w}%`, height: "28px", "margin-top": "8px" }} />}</For>
    </div>
  );
}
