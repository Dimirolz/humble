// No visitor's address or browser name in what the program prints or in its files: sends hits of every kind with
// marked ones, then looks for the marks.
//   node targets/vps/test/private.mjs      HUMBLE_BIN for another build
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { start } from "./server.mjs";

const IPS = ["203.0.113.77", "2001:db8::77"], MARK = "Zebra77";
const chrome = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 ${MARK}é`;
const s = await start(8973, { test: false, config: { trusted_proxies: ["127.0.0.0/8"] } });
const seen = {};
const hit = async (body, ua, headers) => {
  const r = await fetch(s.url + "/api/event", { method: "POST", body, headers: { "user-agent": Buffer.from(ua).toString("latin1"), ...headers } });
  seen[r.status] = (seen[r.status] ?? 0) + 1;
};
const view = (o) => JSON.stringify({ d: "a.test", u: "https://a.test/p", s: "desktop", ...o });
for (const ip of IPS)
  for (const ua of [chrome, `GPTBot/1.0 ${MARK}`, `curl/8 ${MARK}`, `HeadlessChrome/142 ${MARK}`, MARK])
    for (const body of [view(), view({ d: "other.test" }), view({ u: "nonsense" }), view({ s: 5 }), "{", "", "[]", "\u0000"])
      await hit(body, ua, { "x-forwarded-for": ip });
await hit(view(), chrome, {}); // the warning about the missing header
await hit(view(), chrome, { "x-forwarded-for": "nonsense" });
const o = await fetch(s.url + "/api/v1/realtime?site=a.test", { headers: { authorization: "Bearer test-token" } }).then((r) => r.json(), () => ({}));
await s.kill("SIGTERM");

const files = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
// here the test itself is a visitor who comes from 127.0.0.1; only the line "listening on" may name that
const found = [["the program's output", s.out().replace(/^listening on .*$/m, "")], ...files(s.dir).map((f) => [f.slice(s.dir.length + 1), readFileSync(f, "latin1")])];
const bad = found.flatMap(([n, t]) => [...IPS, MARK, ...(n.includes("output") || n.includes("/log/") ? ["127.0.0.1"] : [])].filter((m) => t.includes(m)).map((m) => `${m} in ${n}`));
const stored = found.some(([n, t]) => n.includes("/log/") && t.includes("a.test")), warned = s.out().includes("without X-Forwarded-For");
rmSync(s.dir, { recursive: true });
console.log(`answers ${JSON.stringify(seen)}, on the dashboard now ${JSON.stringify(o).slice(0, 60)}, ${found.length - 1} files; views stored: ${stored}; warned: ${warned}; ${bad.length ? "FOUND " + bad.join(", ") : "no address, no browser name"}`);
console.log(s.out().trim().replace(/^/gm, "  | "));
process.exit(bad.length || !stored || !warned ? 1 : 0);
