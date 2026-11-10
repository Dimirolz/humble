import { For, Show, createSignal, createUniqueId, onMount } from "solid-js";
import { pill } from "../motion.ts";
import type { Dim, Filter, ListPage } from "../data/contract.ts";
import { Rows } from "./Rows.tsx";
import { fmtFull } from "../format.ts";

export interface CardDef { name: string; tabs: [Dim, string][] }

/** A top-list card: ARIA tabs when it groups several dimensions (Pages / Entry / Exit), else a heading. */
export function TopCard(p: { def: CardDef; lists: Record<Dim, ListPage>; total: number; events: number; filters: Filter[];
  onPick: (dim: Dim, key: string, row?: HTMLElement) => void; onMore: (dim: Dim, title: string, opener: HTMLElement) => void }) {
  const [tab, setTab] = createSignal(0);
  const id = createUniqueId();
  const dim = () => p.def.tabs[tab()][0];
  const page = () => p.lists[dim()];
  const tabEls: HTMLButtonElement[] = [];
  let seg: HTMLDivElement | undefined, pillEl!: HTMLSpanElement;
  onMount(() => seg && pill(seg, pillEl, tab));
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
    <section class="card list" aria-labelledby={`${id}-h`}>
      <header>
        <Show when={p.def.tabs.length > 1} fallback={<h2 id={`${id}-h`}>{p.def.name}</h2>}>
          <h2 id={`${id}-h`} class="sr">{p.def.name}</h2>
          <div class="seg tabs" role="tablist" aria-label={p.def.name} onKeyDown={onKey} ref={seg}>
            <span class="pill" aria-hidden="true" ref={pillEl} />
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
      <div id={`${id}-p`} role={p.def.tabs.length > 1 ? "tabpanel" : undefined} aria-labelledby={p.def.tabs.length > 1 ? `${id}-t${tab()}` : undefined}>
        <Show when={page().rows.length} fallback={<div class="none">No data for this period</div>}>
          <Rows dim={dim()} rows={page().rows} total={dim() === "event_name" ? p.events : p.total} onPick={p.onPick}
            selected={p.filters.find((f) => f.dim === dim())?.value} />
        </Show>
        <div class="foot">
          <Show when={page().total > page().rows.length}>
            <button type="button" class="link" data-more={dim()} onClick={(e) => p.onMore(dim(), p.def.tabs[tab()][1], e.currentTarget)}>
              Show all {fmtFull(page().total)}
            </button>
          </Show>
        </div>
      </div>
    </section>
  );
}
