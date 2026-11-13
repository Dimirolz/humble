import { For, Show, createMemo } from "solid-js";
import type { Dim, Row } from "../data/contract.ts";
import { fmtN, fmtFull, label } from "../format.ts";

/** Top-list rows: a button per row (click = filter), a faint proportional fill, the value and its share. */
export function Rows(p: { dim: Dim; rows: Row[]; total: number; selected?: string; onPick: (dim: Dim, key: string) => void }) {
  const metric = () => (p.dim === "event_name" ? "events" : "visitors");
  const max = createMemo(() => p.rows.reduce((m, r) => Math.max(m, r[metric()]), 1)); // once per list, not per row
  return (
    <ol>
      <For each={p.rows}>
        {(r) => {
          const v = () => r[metric()];
          const share = () => (p.total ? Math.round((100 * v()) / p.total) + "%" : "");
          return (
            <li>
              <button type="button" class="row" classList={{ sel: p.selected === r.key }} aria-pressed={p.selected === undefined ? undefined : p.selected === r.key}
                data-dim={p.dim} data-key={r.key}
                title={`${r.title ? r.title + " (" + r.key + ")" : label(p.dim, r.key)}: ${fmtFull(v())} ${metric()}. ${p.selected === r.key ? "Click to remove the filter" : "Filter by this"}`}
                aria-label={`${r.title ? r.title + ", " + r.key : label(p.dim, r.key)}, ${fmtFull(v())} ${metric()}${share() ? `, ${share()}` : ""}. Filter`}
                onClick={() => p.onPick(p.dim, r.key)}>
                <span class="fill" style={{ width: `${(100 * v()) / max()}%` }} />
                <span class="k"><Show when={r.title} fallback={label(p.dim, r.key)}>{r.title} <span class="kp">{r.key}</span></Show></span>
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
