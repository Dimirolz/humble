import { For, Show, createMemo } from "solid-js";
import { byEvents, type Dim, type Row } from "../data/contract.ts";
import { fmtN, fmtFull, label } from "../format.ts";

/** Top-list rows: a button per row (click = filter), a faint proportional fill, the value and its share. */
/** `verb`: what a tap does (default: filter); a row with its own `dim` (a channel's parts) filters on that dim */
export function Rows(p: { dim: Dim; rows: Row[]; total: number; selected?: string; verb?: string; onPick: (dim: Dim, key: string, opener: HTMLElement) => void }) {
  const metric = () => (byEvents(p.dim) ? "events" : "visitors");
  const max = createMemo(() => p.rows.reduce((m, r) => Math.max(m, r[metric()]), 1)); // once per list, not per row
  return (
    <ol>
      <For each={p.rows}>
        {(r) => {
          const v = () => r[metric()];
          const share = () => (p.total ? Math.round((100 * v()) / p.total) + "%" : "");
          const d = () => (r.dim ?? p.dim) as Dim;
          const verb = () => (p.selected === r.key ? "Click to remove the filter" : p.verb ?? "Filter by this");
          return (
            <li>
              <button type="button" class="row" classList={{ sel: p.selected === r.key }} aria-pressed={p.selected === undefined ? undefined : p.selected === r.key}
                data-dim={d()} data-key={r.key}
                title={`${r.title ? r.title + " (" + r.key + ")" : label(d(), r.key)}: ${fmtFull(v())} ${metric()}. ${verb()}`}
                aria-label={`${r.title ? r.title + ", " + r.key : label(d(), r.key)}, ${fmtFull(v())} ${metric()}${share() ? `, ${share()}` : ""}. ${p.verb ?? "Filter"}`}
                onClick={(e) => p.onPick(d(), r.key, e.currentTarget)}>
                <span class="fill" style={{ width: `${(100 * v()) / max()}%` }} />
                <span class="k"><Show when={r.title} fallback={r.dim === "utm_medium" ? `utm_medium: ${label(d(), r.key)}` : label(d(), r.key)}>{r.title} <span class="kp">{r.key}</span></Show></span>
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
