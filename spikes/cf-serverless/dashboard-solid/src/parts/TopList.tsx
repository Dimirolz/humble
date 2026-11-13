import { For, Show, createUniqueId } from "solid-js";
import { byEvents, isLink, type Dim, type Filter, type ListPage, type OvDim } from "../data/contract.ts";
import { Rows } from "./Rows.tsx";
import { fmtFull } from "../format.ts";

/**
 * A tab of a card. `sub`: a second row of small words (UTM: source, medium, campaign, ...). `drill`: while a filter
 * on `on` is set (Chrome), the tab shows `dim` instead (Chrome's versions), titled `title2`. `many`: the tab is only
 * shown when the overview's list has more than one key (hostnames).
 */
/** `ifEvent`: the tab is only shown when the period has that custom event (outbound links, downloads: opt-in) */
export interface Tab { dim: Dim; title: string; sub?: [Dim, string][]; drill?: { on: Dim; dim: Dim; title2: string }; many?: OvDim; ifEvent?: string }
export interface ListDef { name: string; tabs: Tab[] }

/** the dimension a tab shows under these filters (and its chosen sub-word) */
export function tabDim(t: Tab, sub: number, filters: Filter[]): Dim {
  if (t.drill && filters.some((f) => f.dim === t.drill!.on)) return t.drill.dim;
  return t.sub ? t.sub[Math.min(sub, t.sub.length - 1)][0] : t.dim;
}

/** A top list: no card, a hairline above. Its heading is a row of word tabs when it groups several dimensions
 *  (Pages / Entry / Exit): the chosen word is ink, the others grey. The App owns which tab is chosen and which
 *  list is on screen (`shown`): a tab whose list is fetched on open keeps the old rows until its rows arrive. */
export function TopList(p: { def: ListDef; tab: number; sub: number; shown: Dim; page?: ListPage; lists: Record<OvDim, ListPage>; filters: Filter[];
  total: number; events: number; onTab: (tab: number, sub: number) => void; onPick: (dim: Dim, key: string, opener: HTMLElement) => void;
  onMore: (dim: Dim, opener: HTMLElement) => void }) {
  const id = createUniqueId();
  const tabs = () => p.def.tabs.map((t, i) => [t, i] as const).filter(([t]) => (!t.many || p.lists[t.many].total > 1) && (!t.ifEvent || p.lists.event_name.rows.some((r) => r.key === t.ifEvent)));
  const many = () => tabs().length > 1;
  const cur = () => p.def.tabs[p.tab];
  const drilled = () => !!cur().drill && p.shown === cur().drill!.dim;
  const tabEls: HTMLButtonElement[] = [];
  const onKey = (e: KeyboardEvent) => {
    const ts = tabs(), n = ts.length, at = ts.findIndex(([, i]) => i === p.tab);
    const k = { ArrowRight: 1, ArrowLeft: -1, Home: -at, End: n - 1 - at }[e.key];
    if (k === undefined) return;
    e.preventDefault();
    const i = ts[(at + k + n) % n][1];
    p.onTab(i, 0);
    tabEls[i]?.focus();
  };
  const title = (t: (typeof p.def.tabs)[number]) => (t.drill && p.filters.some((f) => f.dim === t.drill!.on) ? t.drill.title2 : t.title);
  const pg = () => p.page ?? { rows: [], total: 0 };
  const ev = () => byEvents(p.shown);
  return (
    <section class="list" aria-labelledby={`${id}-h`} aria-busy={!p.page}>
      <header>
        <Show when={many()} fallback={<h2 id={`${id}-h`}>{title(cur())}</h2>}>
          <h2 id={`${id}-h`} class="sr">{p.def.name}</h2>
          <div class="words" role="tablist" aria-label={p.def.name} onKeyDown={onKey}>
            <For each={tabs()}>
              {([t, i]) => (
                <button type="button" role="tab" id={`${id}-t${i}`} ref={(el) => (tabEls[i] = el)} aria-selected={p.tab === i}
                  aria-controls={`${id}-p`} tabIndex={p.tab === i ? 0 : -1} onClick={() => p.onTab(i, 0)}>{title(t)}</button>
              )}
            </For>
          </div>
        </Show>
        <span class="colh">{isLink(p.shown) ? "Clicks" : ev() ? "Events" : "Visitors"}</span>
      </header>
      <Show when={cur().sub && !drilled()}>
        <div class="words sub" role="group" aria-label={`${title(cur())}: field`}>
          <For each={cur().sub}>{([d, w], j) => <button type="button" data-sub={d} aria-pressed={p.sub === j()} onClick={() => p.onTab(p.tab, j())}>{w}</button>}</For>
        </div>
      </Show>
      <div id={`${id}-p`} role={many() ? "tabpanel" : undefined} aria-labelledby={many() ? `${id}-t${p.tab}` : undefined}>
        <Show when={p.page} fallback={<p class="none">Loading…</p>}>
          <Show when={pg().rows.length} fallback={<p class="none">{ev() ? "No events in this period" : "Nothing in this period"}</p>}>
            <Rows dim={p.shown} rows={pg().rows} total={ev() ? p.events : p.total} onPick={p.onPick}
              selected={p.filters.find((f) => f.dim === p.shown)?.value} verb={p.shown === "channel" ? "Show its sources" : isLink(p.shown) ? "Open the link" : undefined} />
          </Show>
          <Show when={pg().total > pg().rows.length}>
            <button type="button" class="more-link" data-more={p.shown} onClick={(e) => p.onMore(p.shown, e.currentTarget)}>Show all {fmtFull(pg().total)}</button>
          </Show>
        </Show>
      </div>
    </section>
  );
}
