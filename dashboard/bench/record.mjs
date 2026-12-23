// Motion check on the phone viewport against a Worker (wrangler dev, test mode): a video plus a per-frame log.
//   node bench/record.mjs <name> --base http://127.0.0.1:8797/_a/ --now <µs> [--dark] [--net none|fast4g|slow4g] [--cpu 4]
//        [--filter-dim country]
// Script: the default view (7 days) -> tap "30 days" -> tap the first row of --filter-dim -> tap the chip away ->
// tap an AI agent (v0.6; its pages, the chip and the tab in one frame) -> "More" -> "12 months" (v0.5) -> reload (of the 30-day view)
// (this browser now keeps a copy of the view, so the reload draws it at once and revalidates it by etag).
// Writes shots/<name>.mp4 and .gif (CDP screencast frames, timed by their timestamps) and shots/<name>.frames.json:
// what was on screen in every animation frame (the big number, the tiles, the words about the period, the chip
// row, the y of the chart). The rules are checked from that log, not by eye alone:
//   - never blank: no frame after the first view shows an empty or "–" number;
//   - one frame: the frame where the numbers change for a new period is the frame where the period words change;
//   - no dimming: no element on the page has opacity < 1 / a filter (except the chip fade-in and the loading line);
//   - reserved filter row: the chart's y never changes;
//   - reload: the first frame with numbers shows the kept copy (no skeleton frame), the answer replaces it.
// Prints JSON {ok, fails, ...}; exit 1 on failure.
import { launch, phone, goto, until, sleep } from "./cdp.mjs";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
const name = process.argv[2], arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const CPU = +arg("--cpu", 1), DARK = process.argv.includes("--dark"), NET = arg("--net", "none"), DIM = arg("--filter-dim", "country");
const root = arg("--base", "http://127.0.0.1:8797/_a/"), now = arg("--now", ""), token = arg("--token", "test-token");
const OUT = new URL("../shots/", import.meta.url).pathname, TMP = `/tmp/runs/motion/rec-${name}`;
const NETS = { // DevTools presets, as scripts/v04-measure.mjs
  fast4g: { latency: 60 * 2.75, downloadThroughput: (9e6 / 8) * 0.9, uploadThroughput: (1.5e6 / 8) * 0.9 },
  slow4g: { latency: 150 * 3.75, downloadThroughput: (1.6e6 / 8) * 0.9, uploadThroughput: (750e3 / 8) * 0.9 },
};
rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }); mkdirSync(OUT, { recursive: true });
let nav = 0;
const url = () => `${root}?n=${++nav}${now ? "&now=" + now : ""}#token=${token}`;
// the per-frame sampler, installed in every document before the app runs
const SAMPLER = `(() => { const log = window.__frames = []; const q = (s) => document.querySelector(s);
  const tx = (s) => q(s)?.textContent ?? null;
  const dimmed = () => { for (const e of document.querySelectorAll('main, main *, .head, .bar2, .foot')) { const cs = getComputedStyle(e);
    if (e.closest('.chip')) continue; if (+cs.opacity < 1 && !e.matches('.bar.part')) return e.className || e.tagName; if (cs.filter !== 'none') return e.className || e.tagName; } return null; };
  const tick = (t) => { const fig = q('.figure');
    log.push({ t: Math.round(t), big: tx('.answer .v'), cmp: tx('.answer .cmp'), tiles: [...document.querySelectorAll('.tile .v')].map((e) => e.textContent).join('|'),
      legend: tx('.legend span:last-child'), period: tx('.bar2 [aria-pressed=true]'), foot: tx('.foot p'), chips: document.querySelectorAll('.chip').length,
      rows: document.querySelectorAll('.list .row').length, ag: tx('[data-agents-sum]') ?? tx('[data-agents] .none'), agChip: tx('[data-agent-chip] b'),
      agPage: q('[data-agent-page]')?.dataset.agentPage ?? null, skel: !!q('.skel'), busy: q('.app')?.getAttribute('aria-busy'), busyBar: !!q('.busy-bar'),
      y: fig ? Math.round(fig.getBoundingClientRect().top + scrollY) : null, dim: log.length % 6 ? undefined : dimmed() });
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })()`;
const b = await launch();
const frames = [];
b.on((d) => { if (d.method === "Page.screencastFrame") { frames.push({ t: d.params.metadata.timestamp, data: d.params.data }); b.cdp("Page.screencastFrameAck", { sessionId: d.params.sessionId }).catch(() => {}); } });
const tap = async (sel) => { // a real touch at the element's centre
  const r = await b.evalJs(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await b.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x, y: r.y }] }); await sleep(90);
  await b.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const stamp = async (what) => ({ what, t: Math.round(await b.evalJs("performance.now()")), at: await b.evalJs("window.__frames.length") });
const ready = "document.querySelector('.app')?.getAttribute('aria-busy') === 'false' && document.querySelectorAll('.list .row').length >= 1";
const steps = [];
let logA, logB;
try {
  await phone(b, { dark: DARK });
  await b.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SAMPLER });
  await goto(b, url());
  await until(b, ready); await sleep(1200);
  if (CPU > 1) await b.cdp("Emulation.setCPUThrottlingRate", { rate: CPU });
  if (NETS[NET]) await b.cdp("Network.emulateNetworkConditions", { offline: false, ...NETS[NET] });
  await b.cdp("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });
  await sleep(600);
  steps.push(await stamp("period 30d")); await tap('[data-period="30d"]'); await until(b, ready); await sleep(1400);
  steps.push(await stamp("filter")); await tap(`.list .row[data-dim=${DIM}]`); await until(b, ready + " && document.querySelectorAll('.chip').length === 1"); await sleep(1400);
  steps.push(await stamp("unfilter")); await tap(".filters .chip"); await until(b, ready + " && !document.querySelector('.chip')"); await sleep(1400);
  // v0.6: an AI agent's pages: the chip, the tab and the agent's pages land in one frame (no blank list between)
  if (await b.evalJs("!!document.querySelector('[data-agent]')")) {
    steps.push(await stamp("agent pages")); await tap("[data-agent]"); await until(b, "!!document.querySelector('[data-agent-chip]')"); await sleep(1400);
  }
  // v0.5: a period from the "More" menu (12 months, month buckets): the menu closes and the answer lands in one frame
  await tap(".pmore"); await sleep(500);
  steps.push(await stamp("period 12mo")); await tap('.pmenu [data-period="12mo"]'); await until(b, ready + " && !document.querySelector('.pmenu')"); await sleep(1600);
  logA = await b.evalJs("window.__frames");
  // reload: the kept copy of this view (30 days, no filter) is in localStorage now
  await b.cdp("Page.navigate", { url: url().replace("?", "?p=30d&") });
  await sleep(300); await until(b, ready, 30000); await sleep(1500);
  logB = await b.evalJs("window.__frames");
  await b.cdp("Page.stopScreencast"); await sleep(200);
} finally { b.close(); }

// ---- checks over the frame log
const fails = [], notes = {};
const blank = (f) => f.big === "" || f.big === "–" || /\|\||^\||\|$|–/.test(f.tiles);
const drawn = logA.findIndex((f) => f.big !== null && !f.skel);
logA.slice(drawn).forEach((f, i) => { if (blank(f)) fails.push(`blank number at frame ${drawn + i}: ${JSON.stringify(f)}`); });
logA.slice(drawn).forEach((f, i) => { if (f.ag === null || f.ag === "") fails.push(`agents line blank at frame ${drawn + i}`); });
const dims = [...logA, ...logB].filter((f) => f.dim); if (dims.length) fails.push("dimmed: " + dims[0].dim);
const ys = new Set(logA.slice(drawn).map((f) => f.y)); if (ys.size !== 1) fails.push("chart moved: y " + [...ys].join(","));
notes.chartY = [...ys];
// each step: the first frame where each field differs from the step's start; every field that changes must change in
// the same frame (numbers, the comparison line, the legend, the footer's dates)
const FIELDS = ["big", "tiles", "cmp", "legend", "foot", "ag", "agChip", "agPage"];
for (let s = 0; s < steps.length; s++) {
  const a = steps[s].at, z = s + 1 < steps.length ? steps[s + 1].at : logA.length, f0 = logA[a];
  const first = Object.fromEntries(FIELDS.map((k) => [k, logA.findIndex((f, i) => i >= a && i < z && f[k] !== f0[k])]));
  const changed = [...new Set(Object.values(first).filter((i) => i >= 0))];
  const at = changed.length ? Math.min(...changed) : -1;
  notes[steps[s].what] = { swapFrame: at, fieldsFirstChange: first, ms_to_swap: at >= 0 ? logA[at].t - steps[s].t : null,
    busyBarShown: logA.slice(a, z).some((f) => f.busyBar), framesBusy: logA.slice(a, z).filter((f) => f.busy === "true").length };
  if (changed.length > 1) fails.push(`${steps[s].what}: fields changed in different frames ${JSON.stringify(first)}`);
  if (at < 0) fails.push(`${steps[s].what}: nothing changed`);
}
// reload: no skeleton frame, numbers from the first frame that has any
const firstB = logB.findIndex((f) => f.big !== null || f.skel);
notes.reload = { firstFrame: logB[firstB], frames: logB.length, skeletonFrames: logB.filter((f) => f.skel).length,
  changes: logB.filter((f, i) => i > firstB && f.big !== logB[i - 1].big).length };
if (firstB < 0 || logB[firstB].skel || blank(logB[firstB])) fails.push("reload: first drawn frame is not the kept copy: " + JSON.stringify(logB[firstB]));
logB.slice(firstB).forEach((f, i) => { if (blank(f) || f.skel) fails.push(`reload: blank at frame ${firstB + i}`); });
writeFileSync(`${OUT}/${name}.frames.json`, JSON.stringify({ steps, logA, logB }));

// ---- video: ffmpeg concat with per-frame durations (screencast only sends frames when something changes)
let list = "";
frames.forEach((f, i) => { const p = `${TMP}/${String(i).padStart(4, "0")}.jpg`; writeFileSync(p, Buffer.from(f.data, "base64")); const dur = i + 1 < frames.length ? frames[i + 1].t - f.t : 0.5; list += `file '${p}'\nduration ${dur.toFixed(4)}\n`; });
list += `file '${TMP}/${String(frames.length - 1).padStart(4, "0")}.jpg'\n`;
writeFileSync(`${TMP}/list.txt`, list);
const ff = (...a) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...a]);
ff("-f", "concat", "-safe", "0", "-i", `${TMP}/list.txt`, "-vf", "scale=390:-2,fps=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "26", "-movflags", "+faststart", `${OUT}/${name}.mp4`);
ff("-i", `${OUT}/${name}.mp4`, "-vf", "fps=20,scale=300:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", `${OUT}/${name}.gif`);
console.log(JSON.stringify({ ok: !fails.length, name, net: NET, cpu: CPU, fails: fails.slice(0, 10), notes, video_frames: frames.length, seconds: +(frames.at(-1).t - frames[0].t).toFixed(2) }, null, 1));
process.exit(fails.length ? 1 : 0);
