import { Show, batch, createSignal, onCleanup, onMount } from "solid-js";
import type { Adapter, Realtime } from "../data/contract.ts";
import { ignored, onSite, countAgain } from "./IgnoreToggle.tsx";
import "./FirstRun.css";

// The first run: a site with no views yet shows the snippet, a copy button, a live
// "waiting for the first view…" line and how to connect an agent. While it waits it asks realtime every 5 s
// (only on this screen, only while the tab is visible; 30 s after 15 minutes), then flips to "counted" and
// hands over to the normal overview.
const FAST_MS = 5_000, SLOW_MS = 30_000, FAST_FOR_MS = 15 * 60_000, SHOW_MS = 1_500;

export function FirstRun(p: { api: Adapter; site: string; onLive: (r: Realtime) => void; onArrived: () => void }) {
  const base = () => new URL("./", location.origin + location.pathname);
  // same origin as the blog (a zone route): a root-relative src; otherwise the full URL (workers.dev, local)
  const src = () => (location.hostname === p.site ? base().pathname : base().href) + "script.js";
  // a local trial (wrangler dev on localhost) counts localhost pages only with data-allow-local
  const local = /^(localhost|127\.)/.test(location.hostname);
  const snippet = () => `<script defer src="${src()}" data-site="${p.site}"${local ? " data-allow-local" : ""}></script>`;
  const mcp = () => base().href + "api/mcp";
  const [copied, setCopied] = createSignal(false);
  const [hit, setHit] = createSignal<string>();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function poll() {
    clearTimeout(timer);
    try {
      const r = await p.api.realtime();
      if (r.visitors > 0) {
        // the line and the header's "reading now" change in the same frame
        batch(() => { setHit(r.pages[0]?.key ?? "/"); p.onLive(r); });
        timer = setTimeout(p.onArrived, SHOW_MS);
        return;
      }
    } catch { /* keep waiting */ }
    if (!document.hidden) timer = setTimeout(poll, Date.now() - started < FAST_FOR_MS ? FAST_MS : SLOW_MS);
  }
  const onVis = () => { if (!document.hidden && !hit()) poll(); else if (document.hidden) clearTimeout(timer); };
  onMount(() => { timer = setTimeout(poll, FAST_MS); document.addEventListener("visibilitychange", onVis); });
  onCleanup(() => { clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); });
  async function copy() {
    try { await navigator.clipboard.writeText(snippet()); } catch {
      const r = document.createRange(); r.selectNodeContents(document.getElementById("hb-snippet")!);
      getSelection()?.removeAllRanges(); getSelection()?.addRange(r);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }
  return (
    <section class="firstrun" aria-label="Set up">
      <p class="wait" role="status" aria-live="polite">
        <i class="dot" classList={{ on: !!hit() }} aria-hidden="true" />
        <Show when={hit()} fallback={<span>Waiting for the first view…</span>}>
          <b>First view counted</b><span class="path">{hit()}</span>
        </Show>
      </p>
      <Show when={ignored() && onSite(p.site)}>
        <p class="hint">This browser is not counted (“Don’t count this browser” below), so its visits will not show here.
          {" "}<button type="button" class="linkbtn" onClick={countAgain}>Count it again</button> or open the site in another browser.</p>
      </Show>
      <h2>Add this line to every page of {p.site}</h2>
      <p class="hint">Before <code>&lt;/head&gt;</code>, in your layout or theme. No cookies, no banner needed.
        Optional: add <code>data-outbound</code> to count clicks on links to other sites, <code>data-files</code> for file downloads.</p>
      <div class="snip">
        <code id="hb-snippet">{snippet()}</code>
        <button type="button" class="btn" onClick={copy} aria-label="Copy the snippet">{copied() ? "Copied" : "Copy"}</button>
      </div>
      <h2>Connect your agent</h2>
      <p class="hint">Run <code>node ~/humble-analytics/cli/humble.mjs connect</code> in the folder you installed from (the path is that of your clone of humble): it makes a key for your agent and adds humble to Claude Code.
        The agent reads your numbers and may add private notes to this chart; only you publish them.
        Other agents: MCP at <code>{mcp()}</code> with that key, or point them at <a href={base().href + "llms.txt"}>llms.txt</a>.</p>
    </section>
  );
}
