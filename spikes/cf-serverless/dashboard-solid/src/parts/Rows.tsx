import { For, createMemo } from "solid-js";
import type { Dim, Row } from "../data/contract.ts";
import { fmtN, fmtFull, label } from "../format.ts";

/** Top-list rows: a button per row (click = filter), a proportional bar, the value and its share. */
export function Rows(p: { dim: Dim; rows: Row[]; total: number; selected?: string; onPick: (dim: Dim, key: string, row?: HTMLElement) => void }) {
  const metric = () => (p.dim === "event_name" ? "events" : "visitors");
  // memoized once per list, not per row (the bake-off's O(n²) lesson)
  const max = createMemo(() => p.rows.reduce((m, r) => Math.max(m, r[metric()]), 1));
  return (
    <ol>
      <For each={p.rows}>
        {(r) => {
          const v = () => r[metric()];
          const share = () => (p.total ? Math.round((100 * v()) / p.total) + "%" : "");
          return (
            <li>
              <button type="button" class="row" classList={{ sel: p.selected === r.key }} aria-pressed={p.selected === undefined ? undefined : p.selected === r.key} data-dim={p.dim} data-key={r.key} title={`${label(p.dim, r.key)}: ${fmtFull(v())} ${metric()}. ${p.selected === r.key ? "Click to remove the filter" : "Filter by this"}`}
                aria-label={`${label(p.dim, r.key)}, ${fmtFull(v())} ${metric()}${share() ? `, ${share()}` : ""}. Filter`}
                onClick={(e) => p.onPick(p.dim, r.key, e.currentTarget)}>
                <span class="bar" style={{ width: `${(100 * v()) / max()}%` }} />
                <span class="k">{p.dim === "country" && r.key ? <span class="cc" aria-hidden="true">{r.key}</span> : null}{label(p.dim, r.key)}</span>
                <span class="n">{fmtN(v())}</span>
                <span class="s" aria-hidden="true">{share()}</span>
              </button>
            </li>
          );
        }}
      </For>
    </ol>
  );
}
