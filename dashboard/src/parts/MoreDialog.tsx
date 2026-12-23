import { Show, createResource, createSignal, onMount } from "solid-js";
import type { Adapter, Dim, ListPage, Query } from "../data/contract.ts";
import { Rows } from "./Rows.tsx";
import { csv, download, fmtFull } from "../format.ts";

// rows per sheet; ?sheetmax=N raises it (benches render the full 1,850-row Pages list)
const LIMIT = +(new URLSearchParams(location.search).get("sheetmax") || 200);
const EXPORT_MAX = 1000; // the API's list limit

/** "Show all": a modal sheet (full screen on phones) with search over the full list for one dimension, or a
 *  channel's parts (its referrers and utm_medium values). CSV / JSON download the list as searched (up to 1,000 rows). */
export function MoreDialog(p: { api: Adapter; q: Query; dim: Dim; channel?: string; title: string; total: number; file: string;
  onPick: (dim: Dim, key: string, opener: HTMLElement) => void; onClose: () => void }) {
  let dlg!: HTMLDialogElement;
  const [search, setSearch] = createSignal("");
  let t: ReturnType<typeof setTimeout>;
  const [page] = createResource(() => ({ s: search() }), ({ s }) => p.api.list(p.q, p.dim, { limit: LIMIT, search: s, channel: p.channel }));
  onMount(() => dlg.showModal());
  // a channel's sheet opens without a count (its parts are only known from the answer): the unsearched answer's total
  const all = () => p.total || (!search() && page.latest ? page.latest.total : 0);
  let known = 0;
  const total = () => (known = all() || known);
  const pick = (dim: Dim, key: string, el: HTMLElement) => { dlg.close(); p.onPick(dim, key, el); };
  const save = async (kind: "csv" | "json") => {
    const pg: ListPage = page.latest && page.latest.rows.length >= Math.min(page.latest.total, EXPORT_MAX) ? page.latest
      : await p.api.list(p.q, p.dim, { limit: EXPORT_MAX, search: search(), channel: p.channel });
    const name = p.file + (search() ? "-" + search().replace(/[^\w.-]+/g, "_").slice(0, 30) : "");
    if (kind === "json") download(name + ".json", JSON.stringify({ list: p.channel ? `channel:${p.channel}` : p.dim, search: search(), ...pg }, null, 1), "application/json");
    else download(name + ".csv", csv(p.channel ? ["dim", "key", "visitors", "pageviews", "events"] : ["key", "visitors", "pageviews", "events"],
      pg.rows.map((r) => (p.channel ? [r.dim ?? "", r.key, r.visitors, r.pageviews, r.events] : [r.key, r.visitors, r.pageviews, r.events]))), "text/csv");
  };
  return (
    <dialog class="more" ref={dlg} aria-labelledby="more-h" onClose={p.onClose} onClick={(e) => { if (e.target === dlg) dlg.close(); }}>
      <div class="in">
        <header>
          <h2 id="more-h">{p.title}</h2>
          <span class="dl" role="group" aria-label="Download this list">
            <button type="button" data-export="csv" onClick={() => save("csv")}>CSV</button>
            <button type="button" data-export="json" onClick={() => save("json")}>JSON</button>
          </span>
          <button type="button" class="btn" onClick={() => dlg.close()}>Close</button>
        </header>
        <input type="search" placeholder={total() ? `Search ${fmtFull(total())} rows` : "Search"} aria-label={`Search ${p.title}`} autofocus
          onInput={(e) => { clearTimeout(t); const v = e.currentTarget.value; t = setTimeout(() => setSearch(v), 150); }} />
        <div class="body list" aria-busy={page.loading}>
          <Show when={page.latest}>
            {(pg) => (
              <>
                <p class="count" aria-live="polite">
                  {pg().total ? (pg().total > pg().rows.length ? `Showing ${pg().rows.length} of ${fmtFull(pg().total)}. Search to narrow down.` : `${fmtFull(pg().total)} ${pg().total === 1 ? "row" : "rows"}`) : "Nothing matches"}
                </p>
                <Rows dim={p.dim} rows={pg().rows} total={0} onPick={pick} />
              </>
            )}
          </Show>
        </div>
      </div>
    </dialog>
  );
}
