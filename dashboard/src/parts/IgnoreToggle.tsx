import { Show, createSignal } from "solid-js";

const KEY = "humble_ignore";
const read = () => { try { return !!localStorage.getItem(KEY); } catch { return false; } };
const bare = (h: string) => h.replace(/^www\./, "");
/** this browser skips counting (shared with the first-run screen, which must not wait for a view that is never sent) */
const [ignored, setIgnored] = createSignal(read());
export { ignored };
/** the dashboard runs on the site's own origin, so the flag here is the tracker's flag */
export const onSite = (site?: string) => !site || bare(location.hostname) === bare(site);
export const countAgain = () => { try { localStorage.removeItem(KEY); } catch {} setIgnored(read()); };

/** "Don't count this browser": sets localStorage.humble_ignore, which the tracker checks before sending.
 *  localStorage is per origin, so it works where the dashboard is served from the site's own address
 *  (blog.example.com/_a/); elsewhere (workers.dev) it says how to set it on the site. */
export function IgnoreToggle(p: { site?: string }) {
  const on = ignored, setOn = setIgnored;
  const here = () => onSite(p.site);
  const flip = () => {
    try {
      on() ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, "1");
    } catch { /* storage off: nothing to keep */ }
    setOn(read());
  };
  return (
    <Show when={here()} fallback={
      <details class="ignore">
        <summary>Skip my own visits</summary>
        On {p.site}, run <code>localStorage.humble_ignore = 1</code> in the browser console.
      </details>
    }>
      <div class="words ignore" role="group" aria-label="Your visits">
        <button type="button" aria-pressed={on()} onClick={flip}
          title={on() ? "Visits from this browser are not counted. Click to count them again" : "Stop counting visits from this browser"}>
          {on() ? "This browser is not counted" : "Don't count this browser"}
        </button>
      </div>
    </Show>
  );
}
