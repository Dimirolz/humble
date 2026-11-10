import { For, Show, createSignal, createUniqueId } from "solid-js";
import type { Dim, Filter, ListPage } from "../data/contract.ts";
import { Rows } from "./Rows.tsx";
import { fmtFull } from "../format.ts";

export interface ListDef { name: string; tabs: [Dim, string][] }

/** A top list: no card, a hairline above. Its heading is a row of word tabs when it groups several dimensions
 *  (Pages / Entry / Exit): the chosen word is ink, the others grey. */
export function TopList(p: { def: ListDef; lists: Record<Dim, ListPage>; total: number; events: number; filters: Filter[];
  onPick: (dim: Dim, key: string) => void; onMore: (dim: Dim, opener: HTMLElement) => void }) {
  const [tab, setTab] = createSignal(0);
  const id = createUniqueId();
  const many = p.def.tabs.length > 1;
  const dim = () => p.def.tabs[tab()][0];
  const page = () => p.lists[dim()];
  const tabEls: HTMLButtonElement[] = [];
  const onKey = (e: KeyboardEvent) => {
    const n = p.def.tabs.length;
    const k = { ArrowRight: 1, ArrowLeft: -1, Home: -tab(), End: n - 1 - tab() }[e.key];
    if (k === undefined) return;
    e.preventDefault();
    const i = (tab() + k + n) % n;
    setTab(i);
    tabEls[i].focus();
  };
  return (
    <section class="list" aria-labelledby={`${id}-h`}>
      <header>
        <Show when={many} fallback={<h2 id={`${id}-h`}>{p.def.name}</h2>}>
          <h2 id={`${id}-h`} class="sr">{p.def.name}</h2>
          <div class="words" role="tablist" aria-label={p.def.name} onKeyDown={onKey}>
            <For each={p.def.tabs}>
              {([, title], i) => (
                <button type="button" role="tab" id={`${id}-t${i()}`} ref={(el) => (tabEls[i()] = el)} aria-selected={tab() === i()}
                  aria-controls={`${id}-p`} tabIndex={tab() === i() ? 0 : -1} onClick={() => setTab(i())}>{title}</button>
              )}
            </For>
          </div>
        </Show>
        <span class="colh">{dim() === "event_name" ? "Events" : "Visitors"}</span>
      </header>
      <div id={`${id}-p`} role={many ? "tabpanel" : undefined} aria-labelledby={many ? `${id}-t${tab()}` : undefined}>
        <Show when={page().rows.length} fallback={<p class="none">{dim() === "event_name" ? "No events in this period" : "Nothing in this period"}</p>}>
          <Rows dim={dim()} rows={page().rows} total={dim() === "event_name" ? p.events : p.total} onPick={p.onPick}
            selected={p.filters.find((f) => f.dim === dim())?.value} />
        </Show>
        <Show when={page().total > page().rows.length}>
          <button type="button" class="more-link" data-more={dim()} onClick={(e) => p.onMore(dim(), e.currentTarget)}>Show all {fmtFull(page().total)}</button>
        </Show>
      </div>
    </section>
  );
}
