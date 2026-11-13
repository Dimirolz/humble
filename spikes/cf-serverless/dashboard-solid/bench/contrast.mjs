// WCAG contrast of the token pairs the UI uses, light and dark, computed in Chrome (oklch -> sRGB via canvas,
// alpha composited over the surface below), plus the first Tab stops. Blue palette (the only one), against a Worker:
//   node bench/contrast.mjs --base http://127.0.0.1:8798/_a/ --now 1794318560000000 [--token test-token]
import { launch, phone, goto, until, sleep } from "./cdp.mjs";
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
let nav = 0;
const URL_ = () => `${arg("--base", "http://127.0.0.1:8798/_a/")}?n=${++nav}&now=${arg("--now", "")}#token=${arg("--token", "test-token")}`;
const PAIRS = [ // [fg, bg, under-bg (unused here: all tokens are opaque), min ratio, what]
  ["--ink", "--bg", null, 4.5, "text, values"], ["--ink2", "--bg", null, 4.5, "secondary text"], ["--ink3", "--bg", null, 4.5, "tertiary text (labels, axis)"],
  ["--accent", "--bg", null, 4.5, "accent: links (text), bars, dots, selection, focus"],
  ["--ink", "--fill", null, 4.5, "row text on the tint"], ["--ink2", "--fill", null, 4.5, "share on the tint"], ["--ink2", "--fill", null, 4.5, "path under a page title, on the tint (as the share)"],
  ["--ink", "--fill2", null, 4.5, "row text on the selected / hovered tint"], ["--ink2", "--fill2", null, 4.5, "share on the selected tint"],
  ["--accent", "--fill", null, 3, "bar over the highlighted column (non-text)"],
  ["--prev", "--bg", null, 3, "previous-period tick (non-text)"],
];
const ACCENTS = ["blue"];
const b = await launch();
const out = {};
try {
  for (const acc of ACCENTS) for (const dark of [false, true]) {
    await phone(b, { dark });
    await goto(b, URL_());
    await until(b, `document.querySelectorAll('.list .row').length >= 1`);
    out[acc + (dark ? "-dark" : "-light")] = await b.evalJs(`(() => {
      const cs = getComputedStyle(document.documentElement), cv = document.createElement('canvas'); cv.width = cv.height = 1;
      const g = cv.getContext('2d', { willReadFrequently: true });
      const rgb = (v, under) => { g.clearRect(0,0,1,1); if (under) { g.fillStyle = cs.getPropertyValue(under); g.fillRect(0,0,1,1); } g.fillStyle = cs.getPropertyValue(v); g.fillRect(0,0,1,1); return [...g.getImageData(0,0,1,1).data].slice(0,3); };
      const L = (c) => { const [r,gg,bb] = c.map(x => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126*r + 0.7152*gg + 0.0722*bb; };
      const ratio = (a, c) => { const [x, y] = [L(a), L(c)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      return ${JSON.stringify(PAIRS)}.map(([f, bg, under, min, what]) => { const bgc = rgb(bg, under), fgc = rgb(f, under ? bg : null); const r = ratio(under ? rgb(f, bg) : rgb(f), bgc);
        return { what, pair: f + ' on ' + bg, ratio: +r.toFixed(2), min, ok: r >= min }; });
    })()`);
  }
  // Tab order from the top of the page (light)
  await phone(b, { dark: false });
  await goto(b, URL_());
  await until(b, `document.querySelectorAll('.list .row').length >= 1`);
  const stops = [];
  for (let i = 0; i < 16; i++) {
    await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await sleep(30);
    stops.push(await b.evalJs(`(()=>{const e=document.activeElement; return (e.getAttribute('aria-label')||e.textContent).trim().slice(0,48) + (e.getAttribute('role')?' ['+e.getAttribute('role')+']':'')})()`));
  }
  out.tabStops = stops;
} finally { b.close(); }
const bad = ACCENTS.flatMap((a) => [a + "-light", a + "-dark"]).flatMap((m) => out[m].filter((x) => !x.ok).map((x) => m + ": " + x.what + " " + x.ratio));
console.log(JSON.stringify({ ok: !bad.length, bad, ...out }, null, 1));
