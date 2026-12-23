import { Show, createSignal } from "solid-js";

/** A private dashboard without a working key: one field for it. A real form with a user name, so that password managers
 *  save and fill the key. The whole owner link works too: it is what `node ~/humble-analytics/cli/humble.mjs link` prints. */
export function KeyForm(p: { why: string; signIn: (key: string) => Promise<boolean>; onOpen: () => void }) {
  const [wrong, setWrong] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  let field!: HTMLInputElement;
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const typed = field.value.trim();
    if (!typed || busy()) return;
    const key = /#(?:.*&)?token=([^&\s]+)/.exec(typed)?.[1] ?? typed;
    setBusy(true);
    setWrong(undefined);
    try {
      if (await p.signIn(key)) return p.onOpen();
      setWrong("This key does not work.");
      field.select();
    } catch { setWrong("The analytics API does not answer. Try again."); }
    setBusy(false);
  }
  return (
    <form class="keyform" method="post" onSubmit={submit}>
      <label for="hb-key"><b>{p.why}</b> Enter its key to open it.</label>
      <input class="sr" type="text" name="username" autocomplete="username" value="humble" readOnly tabIndex={-1} aria-hidden="true" />
      <div class="keyrow">
        <input ref={field} id="hb-key" type="password" name="password" autocomplete="current-password" placeholder="Key" required
          aria-invalid={!!wrong()} aria-describedby="hb-key-where" onInput={() => setWrong(undefined)} />
        <button type="submit" class="btn" disabled={busy()}>Open</button>
      </div>
      <Show when={wrong()}><p class="nerr" role="alert">{wrong()}</p></Show>
      <p id="hb-key-where" class="hint">Where it is: in the folder where you installed humble, run <code>node ~/humble-analytics/cli/humble.mjs link</code> (the path is that of your clone of humble).</p>
    </form>
  );
}
