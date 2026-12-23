import { For, Show, createSignal, createMemo, createUniqueId, createEffect, on } from "solid-js";
import type { Agents as AgentsT, AgentPage, Query } from "../data/contract.ts";
import { delta, fmtFull, fmtN } from "../format.ts";

/**
 * AI agents (v0.6): a quiet block under the lists. One line with the period's page views by agents (and the change),
 * then two word tabs: the agents, and the pages they read. Tapping an agent narrows the pages to it (one `list` call;
 * the old rows stay until the new ones land, like a lazy tab); tapping a page filters the dashboard by it.
 * The numbers come with the overview (no extra request on the first screen); none of them is in the human totals.
 */
export function AgentsBlock(p: { a: AgentsT | null | undefined; q: Query; inPeriod: string; prevName: string;
  pages?: (agent: string) => Promise<{ rows: AgentPage[]; total: number }>; onPage: (path: string, opener: HTMLElement) => void }) {
  const id = createUniqueId();
  const [tab, setTab] = createSignal(0);
  const [pick, setPick] = createSignal<{ agent: string; name: string; rows: AgentPage[] } | null>(null);
  let seq = 0;
  // another view (period, filter) on screen: the picked agent's pages were for the old one
  createEffect(on(() => p.q, () => { seq++; setPick(null); }, { defer: true }));
  const a = () => p.a;
  const d = () => (a() ? delta(a()!.hits, a()!.prev.hits) : { text: "", spoken: "" });
  const pagesShown = createMemo(() => pick()?.rows ?? a()?.pages ?? []);
  const choose = async (agent: string, name: string) => {
    const my = ++seq;
    if (pick()?.agent === agent || !p.pages) { setPick(null); return; }
    try {
      const r = await p.pages(agent);
      if (my !== seq) return;
      setPick({ agent, name, rows: r.rows }); // the agent and its pages land in one frame
      setTab(1);
    } catch { /* keep what is on screen */ }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    setTab(1 - tab());
    document.getElementById(`${id}-t${tab()}`)?.focus();
  };
  const maxOf = (xs: { hits: number }[]) => xs.reduce((m, x) => Math.max(m, x.hits), 1);
  return (
    <section class="list agents" aria-labelledby={`${id}-h`} data-agents>
      <header>
        <h2 id={`${id}-h`} class="sr">AI agents</h2>
        <div class="words" role="tablist" aria-label="AI agents" onKeyDown={onKey}>
          <button type="button" role="tab" id={`${id}-t0`} aria-selected={tab() === 0} aria-controls={`${id}-p`} tabIndex={tab() === 0 ? 0 : -1} onClick={() => setTab(0)}>AI agents</button>
          <button type="button" role="tab" id={`${id}-t1`} aria-selected={tab() === 1} aria-controls={`${id}-p`} tabIndex={tab() === 1 ? 0 : -1} onClick={() => setTab(1)}>Pages they read</button>
        </div>
        <span class="colh">Views</span>
      </header>
      <Show when={a()} fallback={<p class="none">AI agents are not split by this filter.</p>}>
        {(g) => (
          <>
            <p class="agsum" data-agents-sum>
              <b>{fmtFull(g().hits)}</b> {g().hits === 1 ? "page view" : "page views"} by AI agents {p.inPeriod}
              <Show when={d().text}><span class="d" title={`${p.prevName}: ${fmtFull(g().prev.hits)}`}> · {d().text}</span></Show>
              <Show when={g().visitors !== null && g().hits}><span class="d"> · {fmtFull(g().visitors!)} {g().visitors === 1 ? "browser" : "browsers"}</span></Show>
            </p>
            <div id={`${id}-p`} role="tabpanel" aria-labelledby={`${id}-t${tab()}`}>
              <Show when={tab() === 0}>
                <Show when={g().top.length} fallback={<p class="none">No AI agents in this period. They are counted apart from your readers.</p>}>
                  <ol>
                    <For each={g().top}>
                      {(r) => (
                        <li>
                          <button type="button" class="row" classList={{ sel: pick()?.agent === r.key }} data-agent={r.key} aria-pressed={pick()?.agent === r.key}
                            aria-label={`${r.name}, ${fmtFull(r.hits)} page views${r.events ? `, ${fmtFull(r.events)} events` : ""}. Show the pages it read`}
                            onClick={() => choose(r.key, r.name)}>
                            <span class="fill" style={{ width: `${(100 * r.hits) / maxOf(g().top)}%` }} />
                            <span class="k">{r.name}<Show when={r.events}><span class="kp">{fmtN(r.events)} {r.events === 1 ? "event" : "events"}</span></Show></span>
                            <span class="n">{fmtN(r.hits)}</span>
                            <span class="s" aria-hidden="true">{g().hits ? Math.round((100 * r.hits) / g().hits) + "%" : ""}</span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ol>
                  <Show when={g().agents_total > g().top.length}><p class="none">and {fmtFull(g().agents_total - g().top.length)} more</p></Show>
                </Show>
              </Show>
              <Show when={tab() === 1}>
                <Show when={pick()}>{(k) => <button type="button" class="chip" data-agent-chip onClick={() => setPick(null)} aria-label={`Show the pages of every agent, not only ${k().name}`}><span>Agent</span><b>{k().name}</b><i aria-hidden="true">×</i></button>}</Show>
                <Show when={pagesShown().length} fallback={<p class="none">No pages read by AI agents in this period.</p>}>
                  <ol>
                    <For each={pagesShown()}>
                      {(r) => (
                        <li>
                          <button type="button" class="row" data-agent-page={r.key} title={`${r.title ? r.title + " (" + r.key + ")" : r.key}: ${fmtFull(r.hits)} views by ${r.agents} ${r.agents === 1 ? "agent" : "agents"}. Filter by this page`}
                            aria-label={`${r.title ? r.title + ", " + r.key : r.key}, ${fmtFull(r.hits)} views by AI agents. Filter`} onClick={(e) => p.onPage(r.key, e.currentTarget)}>
                            <span class="fill" style={{ width: `${(100 * r.hits) / maxOf(pagesShown())}%` }} />
                            <span class="k"><Show when={r.title} fallback={r.key}>{r.title} <span class="kp">{r.key}</span></Show></span>
                            <span class="n">{fmtN(r.hits)}</span>
                            <span class="s" aria-hidden="true" />
                          </button>
                        </li>
                      )}
                    </For>
                  </ol>
                </Show>
              </Show>
            </div>
          </>
        )}
      </Show>
    </section>
  );
}
