import { Show, createResource, createSignal, onMount } from "solid-js";
import type { Adapter, Dim, Query } from "../data/contract.ts";
import { Rows } from "./Rows.tsx";
import { fmtFull } from "../format.ts";

// rows per sheet; ?sheetmax=N raises it (benches render the full 1,850-row Pages list)
const LIMIT = +(new URLSearchParams(location.search).get("sheetmax") || 200);

/** "Show all": a modal sheet (full screen on phones) with search over the full list for one dimension. */
export function MoreDialog(p: { api: Adapter; q: Query; dim: Dim; title: string; total: number; onPick: (dim: Dim, key: string) => void; onClose: () => void }) {
  let dlg!: HTMLDialogElement;
  const [search, setSearch] = createSignal("");
  let t: ReturnType<typeof setTimeout>;
  const [page] = createResource(() => ({ s: search() }), ({ s }) => p.api.list(p.q, p.dim, { limit: LIMIT, search: s }));
  onMount(() => dlg.showModal());
  const pick = (dim: Dim, key: string) => { dlg.close(); p.onPick(dim, key); }; // no morph from inside the modal
  return (
    <dialog class="more" ref={dlg} aria-labelledby="more-h" onClose={p.onClose}
      onClick={(e) => { if (e.target === dlg) dlg.close(); }}>
      <div class="in">
        <header>
          <h2 id="more-h" class="grow" style={{ margin: 0, "font-size": "16px" }}>{p.title}</h2>
          <button type="button" class="btn" onClick={() => dlg.close()}>Close</button>
        </header>
        <div style={{ padding: "10px 12px 0" }}>
          <input type="search" placeholder={`Search ${fmtFull(p.total)} rows`} aria-label={`Search ${p.title}`} autofocus
            onInput={(e) => { clearTimeout(t); const v = e.currentTarget.value; t = setTimeout(() => setSearch(v), 150); }} />
        </div>
        <div class="body list" aria-busy={page.loading}>
          <Show when={page.latest}>
            {(pg) => (
              <>
                <div class="count muted" aria-live="polite">
                  {pg().total ? (pg().total > pg().rows.length ? `Showing ${pg().rows.length} of ${fmtFull(pg().total)}. Search to narrow down.` : `${fmtFull(pg().total)} rows`) : "Nothing matches"}
                </div>
                <Rows dim={p.dim} rows={pg().rows} total={0} onPick={pick} />
              </>
            )}
          </Show>
        </div>
      </div>
    </dialog>
  );
}
