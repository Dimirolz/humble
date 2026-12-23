import { For, Show, createSignal } from "solid-js";
import type { Granularity, Note, NoteEdit, Point } from "../data/contract.ts";
import { bucketLabel, dateLabel } from "../format.ts";

/** Annotations (N4) on the chart: a quiet lane of markers under the bars, and a card for the picked bucket.
 *  Owner notes are small dots; agent notes are small diamonds (the agent glyph), same colour: no extra noise. */

/** bucket index of each note: hour buckets by its time (no time: midnight), day by date, week/month: the bucket it falls in */
export function bucketsOf(notes: Note[], series: Point[], gran: Granularity): Map<number, Note[]> {
  const m = new Map<number, Note[]>();
  if (!series.length) return m;
  for (const n of notes) {
    let k = -1;
    if (gran === "hour") {
      const t = `${n.date}T${(n.time ?? "00:00").slice(0, 2)}:00`;
      k = series.findIndex((s) => s.t.slice(0, 16) === t);
    } else for (let i = series.length - 1; i >= 0; i--) if (series[i].t.slice(0, 10) <= n.date) { k = i; break; }
    if (k < 0 || (gran === "day" && series[k].t.slice(0, 10) !== n.date)) continue;
    (m.get(k) ?? m.set(k, []).get(k)!).push(n);
  }
  return m;
}

export function NoteLane(p: { n: number; at: Map<number, Note[]>; sel: number | null }) {
  return (
    <div class="lane" aria-hidden="true">
      <For each={[...p.at.entries()]}>
        {([k, ns]) => (
          <i class="mk" classList={{ agent: ns.every((x) => x.by === "agent"), on: p.sel === k }} style={{ left: `${((k + 0.5) * 100) / p.n}%` }} />
        )}
      </For>
    </div>
  );
}

const Glyph = (p: { by: Note["by"] }) => <i class={p.by === "agent" ? "g agent" : "g"} aria-hidden="true" />;

/** the picked bucket's notes and, for a key that may annotate, add / edit / delete. Laid over the tiles, so nothing moves. */
export function NoteCard(p: {
  t: string; gran: Granularity; notes: Note[]; canEdit: boolean; canPublish: boolean;
  save: (id: number | null, e: NoteEdit | null) => Promise<void>; close: () => void;
}) {
  const [edit, setEdit] = createSignal<Note | "new" | null>(p.notes.length ? null : "new");
  const [confirm, setConfirm] = createSignal<number | null>(null);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const day = () => p.t.slice(0, 10);
  const run = async (id: number | null, e: NoteEdit | null) => {
    setBusy(true); setErr("");
    try { await p.save(id, e); setEdit(null); setConfirm(null); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  const submit = (ev: SubmitEvent) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget as HTMLFormElement), cur = edit();
    const e: NoteEdit = { date: String(f.get("date")), text: String(f.get("text") ?? "").trim(), url: String(f.get("url") ?? "").trim() || null };
    if (p.gran === "hour") e.time = String(f.get("time") || "") || null;
    if (p.canPublish) e.visibility = f.get("pub") ? "public" : "private";
    if (!e.text) { setErr("Write what happened."); return; }
    run(cur === "new" ? null : cur!.id, e);
  };
  return (
    <div class="notecard" role="dialog" aria-label={`Notes for ${bucketLabel(p.t, p.gran)}`} onKeyDown={(e) => e.key === "Escape" && p.close()}>
      <Show when={edit()} fallback={
        <>
          <ul>
            <For each={p.notes}>
              {(n) => (
                <li>
                  <p class="nt"><Glyph by={n.by} />{n.text}</p>
                  <p class="nm">
                    <span>{n.by === "agent" ? `${n.author} (agent)` : "You"} · {dateLabel(n.date, false)}{n.time ? " " + n.time : ""}{n.visibility === "public" ? " · public" : ""}</span>
                    <Show when={n.url && /^https?:\/\//i.test(n.url)}><a href={n.url} target="_blank" rel="noopener noreferrer">Link</a></Show>
                    <Show when={p.canEdit}>
                      <Show when={confirm() === n.id} fallback={<>
                        <button type="button" onClick={() => setEdit(n)}>Edit</button>
                        <button type="button" onClick={() => setConfirm(n.id)}>Delete</button></>}>
                        <button type="button" class="danger" disabled={busy()} onClick={() => run(n.id, null)}>Delete it</button>
                        <button type="button" onClick={() => setConfirm(null)}>Keep</button>
                      </Show>
                    </Show>
                  </p>
                </li>
              )}
            </For>
          </ul>
          <div class="nact">
            <Show when={p.canEdit && p.notes.length < 10}><button type="button" data-note="add" onClick={() => setEdit("new")}>Add a note</button></Show>
            <button type="button" class="close" onClick={p.close}>Close</button>
          </div>
        </>
      }>
        {(cur) => {
          const n = () => (cur() === "new" ? null : (cur() as Note));
          return (
            <form onSubmit={submit}>
              <label class="ntext"><span class="sr">Note</span>
                <input name="text" maxLength={280} required placeholder="What happened? e.g. Posted to Hacker News" value={n()?.text ?? ""} ref={(el) => queueMicrotask(() => el.focus())} />
              </label>
              <div class="nrow">
                <label>Date <input name="date" type="date" required value={n()?.date ?? day()} /></label>
                <Show when={p.gran === "hour"}><label>Time <input name="time" type="time" value={n()?.time ?? p.t.slice(11, 16)} /></label></Show>
              </div>
              <label class="nurl"><span class="sr">Link</span><input name="url" type="url" placeholder="Link (optional)" value={n()?.url ?? ""} /></label>
              <Show when={p.canPublish}>
                <label class="npub"><input name="pub" type="checkbox" checked={n()?.visibility === "public"} /> Show on the public dashboard</label>
              </Show>
              <div class="nact">
                <button type="submit" class="btn" data-note="save" disabled={busy()}>Save</button>
                <button type="button" onClick={() => (p.notes.length ? setEdit(null) : p.close())}>Cancel</button>
              </div>
            </form>
          );
        }}
      </Show>
      <Show when={err()}><p class="nerr" role="alert">{err()}</p></Show>
    </div>
  );
}
