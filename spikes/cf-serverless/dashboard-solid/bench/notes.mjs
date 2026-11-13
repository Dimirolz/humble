// Annotations on the phone (v0.5 N4): screenshots and a frame check against a Worker (test mode)
// that already holds notes. Owner key (the add flow), light or dark.
//   node bench/notes.mjs <name> --base http://127.0.0.1:8797/_a/ --now <µs> [--dark] [--add-day 2025-04-08] [--pick-day 2025-04-03]
// Steps: 30 days -> shot; tap the --pick-day bucket (its notes open) -> shot; tap --add-day -> "+ Add a note" -> type ->
// Save -> shot (the new note on screen); close; "7 days" (period switch with notes visible); "30 days" back.
// Frame rules (from a per-frame log): no blank number; the chart and the tiles never move (the card lies over them);
// on a period switch the markers change in the same frame as the numbers and the period words.
// Writes shots/<name>-*.png, shots/<name>.mp4 and shots/<name>.frames.json; prints JSON {ok, fails, notes}.
import { launch, phone, goto, until, sleep } from "./cdp.mjs";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
const name = process.argv[2], arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const DARK = process.argv.includes("--dark"), root = arg("--base", "http://127.0.0.1:8797/_a/"), now = arg("--now", ""), token = arg("--token", "test-token");
const PICK = arg("--pick-day", "2025-04-03"), ADD = arg("--add-day", "2025-04-08"), TEXT = arg("--text", "Changed the home page title");
const OUT = new URL("../shots/", import.meta.url).pathname, TMP = `/tmp/runs/motion/notes-${name}`;
rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }); mkdirSync(OUT, { recursive: true });
const url = (p = "") => `${root}?n=${Date.now()}${p}${now ? "&now=" + now : ""}#token=${token}`;
const SAMPLER = `(() => { const log = window.__frames = []; const q = (s) => document.querySelector(s);
  const tx = (s) => q(s)?.textContent ?? null; const top = (s) => { const e = q(s); return e ? Math.round(e.getBoundingClientRect().top + scrollY) : null; };
  const tick = (t) => { log.push({ t: Math.round(t), big: tx('.answer .v'), cmp: tx('.answer .cmp'), tiles: [...document.querySelectorAll('.tile .v')].map((e) => e.textContent).join('|'),
      period: tx('.bar2 [aria-pressed=true]'), marks: [...document.querySelectorAll('.lane .mk')].map((e) => e.style.left + (e.classList.contains('agent') ? 'a' : '')).join(' '),
      card: !!q('.notecard'), cardText: tx('.notecard ul'), legend: tx('.legend'), y: top('.figure'), tilesY: top('.tiles'), listsY: top('.lists') });
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })()`;
const b = await launch();
const frames = [];
b.on((d) => { if (d.method === "Page.screencastFrame") { frames.push({ t: d.params.metadata.timestamp, data: d.params.data }); b.cdp("Page.screencastFrameAck", { sessionId: d.params.sessionId }).catch(() => {}); } });
const at = async (js) => b.evalJs(`(() => { const e = ${js}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
const touch = async (r) => { await b.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x, y: r.y }] }); await sleep(90); await b.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
const tap = async (sel) => touch(await at(`document.querySelector(${JSON.stringify(sel)})`));
// a bucket of the chart by its local date (the series of the overview on screen)
const tapDay = async (day) => touch(await at(`[...document.querySelectorAll('.plot .col')][window.humbleSeriesIndex(${JSON.stringify(day)})]`));
const shot = async (file) => { const r = await b.cdp("Page.captureScreenshot", { format: "png" }); writeFileSync(`${OUT}/${name}-${file}.png`, Buffer.from(r.data, "base64")); };
const stamp = async (what) => ({ what, t: Math.round(await b.evalJs("performance.now()")), at: await b.evalJs("window.__frames.length") });
const ready = "document.querySelector('.app')?.getAttribute('aria-busy') === 'false' && document.querySelectorAll('.list .row').length >= 1";
const steps = [];
let log;
try {
  await phone(b, { dark: DARK });
  await b.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SAMPLER + `; window.humbleSeriesIndex = (d) => { const xs = [...document.querySelectorAll('.xlab span')]; return -1; };` });
  await goto(b, url("&p=30d"));
  await until(b, ready); await sleep(1200);
  // the day -> column index: from the x labels' range (30 days, one column per day; the footer names from/to)
  await b.evalJs(`window.humbleSeriesIndex = (d) => { const m = /: (\\d{4}-\\d{2}-\\d{2}) to (\\d{4}-\\d{2}-\\d{2})/.exec(document.querySelector('.foot p').textContent); return Math.round((Date.parse(d) - Date.parse(m[1])) / 864e5); }`);
  await b.cdp("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });
  await sleep(400);
  await shot("30d");
  steps.push(await stamp("pick a day with notes")); await tapDay(PICK); await until(b, "!!document.querySelector('.notecard')"); await sleep(700);
  await shot("card");
  steps.push(await stamp("pick a day without notes")); await tapDay(ADD); await until(b, "!!document.querySelector('.addnote')"); await sleep(600);
  await shot("addrow");
  steps.push(await stamp("add")); await tap(".addnote"); await until(b, "!!document.querySelector('.notecard form')"); await sleep(400);
  await b.cdp("Input.insertText", { text: TEXT }); await sleep(300);
  await shot("form");
  steps.push(await stamp("save")); await tap('[data-note="save"]'); await until(b, `document.querySelector('.notecard ul')?.textContent.includes(${JSON.stringify(TEXT)})`); await sleep(800);
  await shot("saved");
  steps.push(await stamp("close")); await tap(".notecard .close"); await sleep(600);
  steps.push(await stamp("period 7d")); await tap('[data-period="7d"]'); await until(b, ready); await sleep(1400);
  await shot("7d");
  steps.push(await stamp("period 30d")); await tap('[data-period="30d"]'); await until(b, ready); await sleep(1400);
  log = await b.evalJs("window.__frames");
  await b.cdp("Page.stopScreencast"); await sleep(200);
} finally { b.close(); }

const fails = [], notes = {};
const drawn = log.findIndex((f) => f.big !== null);
log.slice(drawn).forEach((f, i) => { if (!f.big || f.big === "–") fails.push(`blank number at frame ${drawn + i}`); });
for (const k of ["y", "tilesY", "listsY"]) { const s = new Set(log.slice(drawn).map((f) => f[k])); notes[k] = [...s]; if (s.size !== 1) fails.push(`${k} moved: ${[...s].join(",")}`); }
for (const p of ["period 7d", "period 30d"]) {
  const s = steps.find((x) => x.what === p), a = s.at, f0 = log[a];
  const first = Object.fromEntries(["big", "tiles", "cmp", "period", "marks"].map((k) => [k, log.findIndex((f, i) => i >= a && f[k] !== f0[k])]));
  notes[p] = first;
  const changed = new Set(Object.entries(first).filter(([k, i]) => i >= 0 && k !== "period").map(([, i]) => i)); // the pressed word moves at the tap
  if (changed.size > 1) fails.push(`${p}: numbers, words and markers changed in different frames ${JSON.stringify(first)}`);
  if (first.marks < 0) fails.push(`${p}: the markers did not change`);
}
const add = steps.find((x) => x.what === "save");
notes.save = { framesToNote: log.findIndex((f, i) => i >= add.at && f.cardText?.includes(TEXT)) - add.at, marksBefore: log[add.at].marks, marksAfter: log.at(-1).marks };
writeFileSync(`${OUT}/${name}.frames.json`, JSON.stringify({ steps, log }));
let list = "";
frames.forEach((f, i) => { const p = `${TMP}/${String(i).padStart(4, "0")}.jpg`; writeFileSync(p, Buffer.from(f.data, "base64")); const dur = i + 1 < frames.length ? frames[i + 1].t - f.t : 0.5; list += `file '${p}'\nduration ${dur.toFixed(4)}\n`; });
list += `file '${TMP}/${String(frames.length - 1).padStart(4, "0")}.jpg'\n`;
writeFileSync(`${TMP}/list.txt`, list);
execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", `${TMP}/list.txt`, "-vf", "scale=390:-2,fps=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "26", "-movflags", "+faststart", `${OUT}/${name}.mp4`]);
console.log(JSON.stringify({ ok: !fails.length, name, fails: fails.slice(0, 10), notes, steps: steps.map((s) => s.what), video_frames: frames.length }, null, 1));
process.exit(fails.length ? 1 : 0);
