import { Show, createSignal } from "solid-js";

const KEY = "humble_ignore";
const read = () => { try { return !!localStorage.getItem(KEY); } catch { return false; } };

/** "Don't count this browser" (M5): sets localStorage.humble_ignore, which the tracker checks before sending.
 *  localStorage is per origin, so it works where the dashboard is served from the site's own address
 *  (dimailin.com/_a/); elsewhere (workers.dev) it says how to set it on the site. */
export function IgnoreToggle(p: { site?: string }) {
  const [on, setOn] = createSignal(read());
  const bare = (h: string) => h.replace(/^www\./, "");
  const here = () => !p.site || bare(location.hostname) === bare(p.site);
  const flip = () => {
    try {
      on() ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, "1");
    } catch { /* storage off: nothing to keep */ }
    setOn(read());
  };
  return (
    <Show when={here()} fallback={<p class="ignore">To skip your own visits, run <code>localStorage.humble_ignore = 1</code> in the console on {p.site}.</p>}>
      <div class="words ignore" role="group" aria-label="Your visits">
        <button type="button" aria-pressed={on()} onClick={flip}
          title={on() ? "Visits from this browser are not counted. Click to count them again" : "Stop counting visits from this browser"}>
          {on() ? "This browser is not counted" : "Don't count this browser"}
        </button>
      </div>
    </Show>
  );
}
