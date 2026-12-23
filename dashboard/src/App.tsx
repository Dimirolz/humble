import { For, Show, createSignal, onCleanup, onMount, batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { isLink, type NoteEdit, type Config, type Dim, type Filter, type ListPage, type OvDim, type Overview, type Period, type Query, type Realtime } from "./data/contract.ts";
import { NeedKey, adapter, keyOf } from "./data/adapter.ts";
import { METRICS, PERIODS, type Metric, csv, dateLabel, delta, download, fmt, label, periodWords, value } from "./format.ts";
import { Figure } from "./parts/Chart.tsx";
import { TopList, tabDim, type ListDef } from "./parts/TopList.tsx";
import { MoreDialog } from "./parts/MoreDialog.tsx";
import { IgnoreToggle } from "./parts/IgnoreToggle.tsx";
import { FirstRun } from "./parts/FirstRun.tsx";
import { KeyForm } from "./parts/KeyForm.tsx";
import { AgentsBlock } from "./parts/Agents.tsx";

const api = adapter();
// The first screen is one overview request. Lists the overview does not carry (UTM medium..content, cities, versions)
// are fetched with one `list` call when their tab is opened (and again with the next overview while it stays open).
const LISTS: ListDef[] = [
  { name: "Pages", tabs: [{ dim: "path", title: "Pages" }, { dim: "entry_page", title: "Entry" }, { dim: "exit_page", title: "Exit" }, { dim: "host", title: "Hosts", many: "host" }] },
  { name: "Sources", tabs: [{ dim: "channel", title: "Channels" }, { dim: "ref_host", title: "Referrers" },
    { dim: "utm_source", title: "UTM", sub: [["utm_source", "Source"], ["utm_medium", "Medium"], ["utm_campaign", "Campaign"], ["utm_term", "Term"], ["utm_content", "Content"]] }] },
  { name: "Countries", tabs: [{ dim: "country", title: "Countries", drill: { on: "country", dim: "city", title2: "Cities" } }] },
  { name: "Devices", tabs: [{ dim: "browser", title: "Browsers", drill: { on: "browser", dim: "browser_version", title2: "Versions" } },
    { dim: "os", title: "OS", drill: { on: "os", dim: "os_version", title2: "OS versions" } }, { dim: "device", title: "Devices" }] },
  // Outbound / Downloads: only when the tracker sends them (data-outbound / data-files) and the period has some
  { name: "Events", tabs: [{ dim: "event_name", title: "Events" }, { dim: "outbound", title: "Outbound", ifEvent: "Outbound Link: Click" }, { dim: "download", title: "Downloads", ifEvent: "File Download" }] },
];
const OV_DIMS = new Set<string>(["path", "entry_page", "exit_page", "ref_host", "utm_source", "country", "browser", "os", "device", "event_name", "host", "channel"]);
const isLazy = (d: Dim) => !OV_DIMS.has(d);
const DIM_NAME: Record<Dim, string> = { path: "Page", entry_page: "Entry page", exit_page: "Exit page", ref_host: "Referrer", utm_source: "UTM source",
  country: "Country", browser: "Browser", os: "OS", device: "Device", event_name: "Event", host: "Host", channel: "Channel",
  utm_medium: "UTM medium", utm_campaign: "UTM campaign", utm_term: "UTM term", utm_content: "UTM content", city: "City",
  browser_version: "Browser version", os_version: "OS version", outbound: "Outbound link", download: "Download" };
const RT_MS = 30_000; // realtime poll; each call costs Worker + DO requests on CF Free, so not every 5 s
// nobody touched the page for IDLE_MS: poll every RT_IDLE_MS (a tab left open all day: ~306 polls, not 2,880)
const IDLE_MS = 600_000, RT_IDLE_MS = 300_000;
const THEMES = ["auto", "light", "dark"] as const;
const MAIN: Period[] = ["today", "7d", "30d"]; // the words always on the bar; the rest are under "More"
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// URL state: ?p=30d&m=pageviews&f=country:DE&f=path:/about/&v=path, or ?from=2025-03-01&to=2025-03-31 (a custom range).
function fromUrl(): { q: Query; metric: Metric; view?: Dim } {
  const u = new URLSearchParams(location.search);
  const from = u.get("from") ?? "", to = u.get("to") ?? "";
  const custom = DATE_RE.test(from) && DATE_RE.test(to) && from <= to;
  const period = custom ? "custom" : ((PERIODS.find((x) => x.id === u.get("p") && x.id !== "custom")?.id ?? "7d") as Period);
  const filters = u.getAll("f").map((s) => { const i = s.indexOf(":"); return { dim: s.slice(0, i) as Filter["dim"], value: s.slice(i + 1) }; }).filter((f) => f.dim in DIM_NAME && !["channel", "outbound", "download"].includes(f.dim));
  const metric = (METRICS.find((x) => x.id === u.get("m"))?.id ?? "visitors") as Metric;
  const v = u.get("v") as Dim | null;
  return { q: { period, ...(custom ? { from, to } : {}), filters }, metric, view: v && v in DIM_NAME ? v : undefined };
}
function toUrl(q: Query, metric: Metric, view?: Dim) {
  const u = new URLSearchParams(location.search);
  for (const k of ["p", "f", "m", "v", "from", "to"]) u.delete(k);
  if (q.period === "custom") { u.set("from", q.from!); u.set("to", q.to!); } else if (q.period !== "7d") u.set("p", q.period);
  if (metric !== "visitors") u.set("m", metric);
  for (const f of q.filters) u.append("f", `${f.dim}:${f.value}`);
  if (view) u.set("v", view);
  const s = u.toString();
  history.replaceState(null, "", location.pathname + (s ? "?" + s : ""));
}
const pad = (n: number) => String(n).padStart(2, "0");

interface Card { tab: number; sub: number; shown: Dim }
interface Sheet { dim: Dim; channel?: string; title: string; total: number; opener: HTMLElement }

function footerDates(r: Overview["range"], all: boolean) {
  const years = (all ? r.from : r.prevFrom).slice(0, 4) !== r.to.slice(0, 4)
    || r.to.slice(0, 4) !== String(new Date().getFullYear());
  function span(from: string, to: string) {
    const end = dateLabel(to, years);
    if (from === to) return end;
    if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(-2))}–${end}`;
    return `${dateLabel(from, from.slice(0, 4) !== to.slice(0, 4))} – ${end}`;
  }
  const current = span(r.from, r.to);
  return all ? current : `${current}, compared with ${span(r.prevFrom, r.prevTo)}${r.partial ? " (same time of day)" : ""}`;
}

export function App() {
  const init = fromUrl();
  const [q, setQ] = createSignal<Query>(init.q);
  const [metric, setMetric] = createSignal<Metric>(init.metric);
  // The overview is reconciled by row key, so unchanged rows keep their DOM nodes (and keyboard focus).
  // `p` / `q` are the period and query of the data on screen: every word about the period, and which list a drill-down
  // tab shows, follow the data, not the tapped button, so words and numbers change in the same frame.
  // `lazy`: the tab lists fetched with `list` for that same query.
  const [ov, setOv] = createStore<{ v?: Overview; p: Period; q: Query; lazy: Partial<Record<Dim, ListPage>> }>({ p: init.q.period, q: init.q, lazy: {} });
  const [cards, setCards] = createStore<Card[]>(LISTS.map((c) => ({ tab: 0, sub: 0, shown: tabDim(c.tabs[0], 0, init.q.filters) })));
  const [busy, setBusy] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [locked, setLocked] = createSignal<string>(); // the API wants a key: why (the key form is on screen)
  const [cfg, setCfg] = createSignal<Config>();
  const [arrived, setArrived] = createSignal(false); // the first run saw its first view
  const [rt, setRt] = createSignal<Realtime>();
  const [rtOpen, setRtOpen] = createSignal(false);
  const [menu, setMenu] = createSignal<"" | "more" | "custom">("");
  const [more, setMore] = createSignal<Sheet>();
  const [theme, setTheme] = createSignal(localStorage.getItem("humble-theme") ?? "auto");
  let seq = 0;
  let refocus: Dim | undefined; // the dimension just filtered (see load)
  // load timing: ms since navigation start when the kept copy / the answer is on screen
  const mark = (k: string) => requestAnimationFrame(() => ((window as unknown as Record<string, number>)["__humble_" + k] ??= performance.now()));
  /** the list each card shows for a query's filters (its chosen tab; a drill-down under a filter) */
  const shownFor = (filters: Filter[]) => LISTS.map((c, i) => tabDim(c.tabs[cards[i].tab], cards[i].sub, filters));
  const lazyFetch = (query: Query, dims: Dim[]) => Promise.all(dims.map((d) => api.list(query, d, { limit: 10 }).then((pg) => [d, pg] as const)));
  async function load() {
    const my = ++seq, query = q();
    setBusy(true);
    const shown = shownFor(query.filters);
    // first paint from this browser's kept copy of the same view (if any); the request below revalidates it by etag.
    // The copy and its words go on screen in one batch, like an answer.
    const wasEmpty = !ov.v;
    const held = wasEmpty ? api.peek?.(query) : null;
    if (held) { batch(() => { setOv("v", reconcile(held, { key: "key", merge: false })); setOv({ p: query.period, q: query }); shown.forEach((d, i) => !isLazy(d) && setCards(i, "shown", d)); }); mark("held"); }
    try {
      // the open tabs' lists ride in parallel with the overview and land in the same frame
      const [o, lz] = await Promise.all([api.overview(query), lazyFetch(query, [...new Set(shown.filter(isLazy))])]);
      if (my !== seq) return; // a newer request started: drop this answer
      batch(() => {
        setOv("v", reconcile(o, { key: "key", merge: false }));
        setOv({ p: query.period, q: query, lazy: Object.fromEntries(lz) as Partial<Record<Dim, ListPage>> });
        shown.forEach((d, i) => setCards(i, "shown", d));
        setError(undefined); setBusy(false);
      });
      // a drill-down replaced the tapped row (Germany -> its cities): keep the keyboard on the new filter's chip
      if (refocus && document.activeElement === document.body) document.querySelector<HTMLElement>(`.chip[data-dim="${refocus}"]`)?.focus();
      refocus = undefined;
      // size transitions start only after the first answer is on screen: nothing animates on the first paint, and
      // the kept copy is replaced by the answer in one frame
      if (wasEmpty) { requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.add("motion"))); mark("drawn"); }
      if (init.view && ov.v) { openMore(init.view, document.body); init.view = undefined; } // ?v= on load
    } catch (e) {
      if (my !== seq) return;
      batch(() => { failed(e); setBusy(false); });
    }
  }
  const failed = (e: unknown) => void (e instanceof NeedKey && api.signIn ? setLocked((was) => was ?? e.message) : setError((e as Error).message || "Could not load the data."));
  /** the key form's key works: load everything as on a first visit */
  const unlock = () => { batch(() => { setLocked(undefined); setError(undefined); }); load(); pollRt(); };
  /** a tab or sub-word tapped: the word moves now; a list not fetched yet replaces the old rows when it arrives */
  async function pickTab(card: number, tab: number, sub: number) {
    setCards(card, { tab, sub });
    const d = tabDim(LISTS[card].tabs[tab], sub, ov.q.filters);
    if (!isLazy(d) || ov.lazy[d]) { setCards(card, "shown", d); return; }
    const my = seq, query = ov.q;
    try {
      const [[, pg]] = await lazyFetch(query, [d]);
      if (my !== seq || cards[card].tab !== tab || cards[card].sub !== sub) return;
      batch(() => { setOv("lazy", d, pg); setCards(card, "shown", d); });
    } catch (e) { failed(e); }
  }
  const pageOf = (d: Dim): ListPage | undefined => (isLazy(d) ? ov.lazy[d] : ov.v?.lists[d as OvDim]);
  const sync = () => toUrl(q(), metric(), more()?.channel ? undefined : more()?.dim);
  const update = (next: Query) => { setQ(next); setMenu(""); sync(); load(); };
  const titleOf = (dim: Dim) => {
    for (const c of LISTS) for (const t of c.tabs) {
      if (t.dim === dim && !t.sub) return t.title === c.name ? t.title : `${c.name}: ${t.title}`;
      const s = t.sub?.find(([d]) => d === dim);
      if (s) return `UTM ${s[1].toLowerCase()}`;
      if (t.drill?.dim === dim) return `${t.drill.title2}: ${label(t.drill.on, ov.q.filters.find((f) => f.dim === t.drill!.on)?.value ?? "")}`;
    }
    return DIM_NAME[dim];
  };
  const openMore = (dim: Dim, opener: HTMLElement) => {
    const pg = pageOf(dim);
    if (!pg) return;
    setMore({ dim, title: titleOf(dim), total: pg.total, opener });
    sync();
  };
  const openChannel = (ch: string, opener: HTMLElement) => {
    if (ch === "Direct") return; // no referrer and no utm_medium: nothing to list
    setMore({ dim: "channel", channel: ch, title: `${ch}: sources`, total: 0, opener });
  };
  // a link row opens the link (a URL is not a filter); only http(s): the URL came from a page view, not from the owner
  const pick = (dim: Dim, value: string, opener: HTMLElement) => (dim === "channel" ? openChannel(value, opener) : isLink(dim) ? void (/^https?:\/\//i.test(value) && window.open(value, "_blank", "noopener")) : addFilter(dim as Filter["dim"], value));
  const setPeriod = (period: Period) => update({ period, filters: q().filters });
  const addFilter = (dim: Filter["dim"], value: string) => {
    const fs = q().filters.filter((f) => f.dim !== dim); // one value per dimension: a new pick replaces the old one
    const same = q().filters.some((f) => f.dim === dim && f.value === value); // the filtered row again: remove it
    refocus = same ? undefined : dim;
    update({ ...q(), filters: same ? fs : [...fs, { dim, value }] });
  };
  const removeFilter = (f: Filter) => update({ ...q(), filters: q().filters.filter((x) => x !== f) });
  const pickMetric = (m: Metric) => { setMetric(m); sync(); };
  /** the site switcher: same period, no filters (they name another site's pages) */
  const pickSite = (s: string) => {
    const sites = cfg()?.sites ?? [];
    // the site this address shows without ?site= (the Worker's rule: a site's own origin, else the first site)
    const home = sites.includes(location.hostname) ? location.hostname : sites[0];
    api.setSite?.(s === home ? "" : s);
    const u = new URLSearchParams(location.search);
    if (s === home) u.delete("site"); else u.set("site", s);
    history.replaceState(null, "", location.pathname + "?" + u);
    setCfg({ ...cfg()!, site: s });
    setRt(undefined);
    setArrived(false); // the other site may be new: its own first run
    update({ ...q(), filters: [] });
    pollRt();
  };

  let rtTimer: ReturnType<typeof setTimeout> | undefined;
  async function pollRt() {
    clearTimeout(rtTimer);
    if (locked()) return;
    try { setRt(await api.realtime()); } catch (e) { if (e instanceof NeedKey) return failed(e); /* else keep the last value */ }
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
  const onDoc = (e: Event) => { if (menu() && !(e.target as Element).closest?.(".pmenu, .pmore")) setMenu(""); };
  const onEsc = (e: KeyboardEvent) => { if (e.key === "Escape" && menu()) setMenu(""); };
  onMount(() => {
    load();
    api.config().then(setCfg, () => {});
    pollRt();
    document.addEventListener("visibilitychange", onVis);
    document.addEventListener("pointerdown", onDoc);
    document.addEventListener("keydown", onEsc);
    for (const e of INPUTS) addEventListener(e, onInput, { passive: true });
    media.addEventListener("change", applyTheme);
  });
  onCleanup(() => { clearTimeout(rtTimer); document.removeEventListener("visibilitychange", onVis); document.removeEventListener("pointerdown", onDoc); document.removeEventListener("keydown", onEsc); for (const e of INPUTS) removeEventListener(e, onInput); media.removeEventListener("change", applyTheme); });

  /** an annotation added, changed or deleted from the chart: the answer goes on screen at once (no new overview request) */
  const saveNote = async (id: number | null, e: NoteEdit | null) => {
    const n = await api.annotate!(ov.q, id, e);
    if (!ov.v) return;
    const r = ov.v.range, rest = (ov.v.annotations ?? []).filter((x) => x.id !== (id ?? n?.id));
    const next = n && n.date >= r.from && n.date <= r.to ? [...rest, n] : rest;
    next.sort((a, b) => (a.date + (a.time ?? "")).localeCompare(b.date + (b.time ?? "")) || a.id - b.id);
    setOv("v", "annotations", next);
  };
  const shown = () => periodWords(ov.p, ov.v?.range);
  const prevName = () => shown().prev + (ov.p === "today" && ov.v?.range.partial ? " at this time" : "");
  const empty = () => ov.v && !ov.v.totals.visitors && !ov.v.totals.pageviews;
  const firstRun = () => !busy() && empty() && !q().filters.length && !arrived() && !!ov.v?.no_data_yet;
  const inPeriod = () => (ov.p === "today" ? "today" : ov.p === "yesterday" ? "yesterday" : ov.p === "all" ? "so far" : ov.p === "custom" ? `from ${shown().cur}` : `in the ${shown().cur.toLowerCase()}`);
  const online = () => rt()?.visitors ?? 0;
  const tapped = () => PERIODS.find((x) => x.id === q().period)!;
  const moreLabel = () => (MAIN.includes(q().period) ? "More" : q().period === "custom" ? "Custom" : tapped().label);
  const sites = () => cfg()?.sites ?? [];
  const today = () => cfg()?.today ?? ov.v?.range.to ?? "";
  const fileBase = () => `humble-${cfg()?.site ?? "site"}-${ov.v ? `${ov.v.range.from}_${ov.v.range.to}` : ""}`;
  /** the view on screen: totals, both series and every list it shows (CSV in long form, one row per number set) */
  const saveView = (kind: "csv" | "json") => {
    const v = ov.v!;
    const lists: Record<string, ListPage> = { ...v.lists, ...ov.lazy };
    if (kind === "json") return download(fileBase() + ".json", JSON.stringify({ site: cfg()?.site, filters: ov.q.filters, ...v, lists }, null, 1), "application/json");
    const M = ["visitors", "pageviews", "sessions", "bounces", "duration_us", "events"] as const;
    const rows: unknown[][] = [["total", "", ...M.map((m) => v.totals[m])], ["previous", `${v.range.prevFrom}..${v.range.prevTo}`, ...M.map((m) => v.prev[m])]];
    for (const p of v.series) rows.push(["series", p.t, ...M.map((m) => p[m])]);
    for (const p of v.prevSeries) rows.push(["previous_series", p.t, ...M.map((m) => p[m])]);
    for (const [d, pg] of Object.entries(lists)) for (const r of pg!.rows) rows.push(["list:" + d, r.key, r.visitors, r.pageviews, "", "", "", r.events]);
    download(fileBase() + ".csv", csv(["section", "key", ...M], rows), "text/csv");
  };

  return (
    <div class="app" aria-busy={busy()}>
      <Show when={busy() && ov.v}><div class="busy-bar" role="progressbar" aria-label="Loading" /></Show>
      <header class="head">
        <h1>humble</h1>
        <Show when={sites().length > 1} fallback={<span class="site">{cfg()?.site ?? ""}</span>}>
          <select class="site pick" aria-label="Site" value={cfg()!.site} onChange={(e) => pickSite(e.currentTarget.value)}>
            <For each={sites()}>{(s) => <option value={s}>{s}</option>}</For>
          </select>
        </Show>
        <Show when={!locked()}><button type="button" class="live" aria-expanded={rtOpen()} onClick={() => setRtOpen(!rtOpen())}
          aria-label={rt() ? `${online()} reading now, in the last 5 minutes. Show pages` : "Reading now: loading"}>
          <i class="dot" classList={{ on: online() > 0 }} aria-hidden="true" /><span class="num">{rt() ? online() : "–"}</span> reading now
        </button></Show>
      </header>
      <Show when={locked()}>{(why) => <KeyForm why={why()} signIn={api.signIn!} onOpen={unlock} />}</Show>
      <Show when={!locked()}>
      <Show when={rtOpen()}>
        <div class="livepanel" role="region" aria-label="Reading now">
          <Show when={rt()?.pages.length} fallback={<p>Nobody in the last 5 minutes.</p>}>
            <p>Read in the last 5 minutes</p>
            <ol><For each={rt()!.pages}>{(r) => <li><span class="k">{r.title ?? r.key}</span><span class="n">{r.visitors}</span></li>}</For></ol>
          </Show>
        </div>
      </Show>
      <div class="bar2">
        <div class="words" role="group" aria-label="Period">
          <For each={MAIN}>
            {(id) => <button type="button" data-period={id} aria-pressed={q().period === id} onClick={() => setPeriod(id)}>{PERIODS.find((x) => x.id === id)!.label}</button>}
          </For>
          <button type="button" class="pmore" data-period="more" aria-pressed={!MAIN.includes(q().period)} aria-expanded={!!menu()} aria-haspopup="true"
            onClick={() => setMenu(menu() ? "" : "more")}>{moreLabel()} <i aria-hidden="true">▾</i></button>
        </div>
        <Show when={menu()}>
          <div class="pmenu" role="group" aria-label="More periods">
            <Show when={menu() === "more"} fallback={<Custom q={q()} today={today()} onApply={(from, to) => update({ period: "custom", from, to, filters: q().filters })} />}>
              <For each={PERIODS.filter((x) => !MAIN.includes(x.id))}>
                {(x) => <button type="button" data-period={x.id} aria-pressed={q().period === x.id}
                  onClick={() => (x.id === "custom" ? setMenu("custom") : setPeriod(x.id))}>{x.id === "custom" ? "Custom range…" : x.label}</button>}
              </For>
            </Show>
          </div>
        </Show>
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
      {/* first run: a site that has never logged a view shows the snippet, a live wait and the agent */}
      <Show when={firstRun() ? cfg()?.site : undefined} keyed>
        {(site) => <FirstRun api={api} site={site} onLive={setRt} onArrived={() => { setArrived(true); load(); }} />}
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
              gran={v().range.granularity} partial={v().range.partial} cur={shown().cur} prevName={prevName()}
              since={ov.p === "all" ? dateLabel(v().range.from) : undefined}
              notes={v().annotations} canEdit={!!cfg()?.can_annotate && !!api.annotate} canPublish={!!cfg()?.can_publish} onNote={saveNote} />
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
                      <span class="delta">{d().text || " "}</span>
                    </button>
                  );
                }}
              </For>
            </section>
            <div class="lists">
              <For each={LISTS}>
                {(c, i) => <TopList def={c} tab={cards[i()].tab} sub={cards[i()].sub} shown={cards[i()].shown} page={pageOf(cards[i()].shown)} lists={v().lists}
                  filters={ov.q.filters} total={v().totals.visitors} events={v().totals.events} onTab={(t, s) => pickTab(i(), t, s)} onPick={pick} onMore={openMore} />}
              </For>
            </div>
            {/* AI agents, counted apart (never in the numbers above); only with a server that sends them */}
            <Show when={v().agents !== undefined}>
              <AgentsBlock a={v().agents} q={ov.q} inPeriod={inPeriod()} prevName={prevName()} pages={api.agentPages ? (ag) => api.agentPages!(ov.q, ag, 10) : undefined}
                onPage={(path) => addFilter("path", path)} />
            </Show>
          </main>
        )}
      </Show>
      </Show>
      <Show when={more()}>
        {(m) => <MoreDialog api={api} q={ov.q} dim={m().dim} channel={m().channel} title={m().title} total={m().total} file={`${fileBase()}-${m().channel ? "channel-" + m().channel!.replace(/\s+/g, "_") : m().dim}`}
          onPick={pick} onClose={() => { const o = m().opener; setMore(); sync(); if (o.isConnected && o !== document.body) o.focus(); }} />}
      </Show>
      <footer class="foot">
        <Show when={ov.v && !locked()}>
          <div class="foot-row">
            <p>{footerDates(ov.v!.range, ov.p === "all")} · <span>{ov.v!.range.tz}</span></p>
            <div class="dl" role="group" aria-label="Download this view">
              <button type="button" data-export="view-csv" onClick={() => saveView("csv")}>CSV</button>
              <button type="button" data-export="view-json" onClick={() => saveView("json")}>JSON</button>
            </div>
          </div>
        </Show>
        <div class="foot-row">
          <IgnoreToggle site={cfg()?.site} />
          <div class="words theme" role="group" aria-label="Theme">
            <For each={THEMES}>{(t) => <button type="button" data-theme={t} aria-pressed={theme() === t} onClick={() => pickTheme(t)}>{t[0].toUpperCase() + t.slice(1)}</button>}</For>
          </div>
        </div>
      </footer>
    </div>
  );
}

/** The custom range: two local dates (native pickers), applied together. */
function Custom(p: { q: Query; today: string; onApply: (from: string, to: string) => void }) {
  const d = new Date();
  const t = p.today || `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const [from, setFrom] = createSignal(p.q.from ?? t.slice(0, 8) + "01");
  const [to, setTo] = createSignal(p.q.to ?? t);
  const ok = () => DATE_RE.test(from()) && DATE_RE.test(to()) && from() <= to() && from() >= "2000-01-01";
  return (
    <form class="custom" onSubmit={(e) => { e.preventDefault(); if (ok()) p.onApply(from(), to()); }}>
      <label>From <input type="date" value={from()} min="2000-01-01" max={t} onInput={(e) => setFrom(e.currentTarget.value)} /></label>
      <label>To <input type="date" value={to()} min="2000-01-01" onInput={(e) => setTo(e.currentTarget.value)} /></label>
      <button type="submit" class="btn" disabled={!ok()}>Show</button>
    </form>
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
