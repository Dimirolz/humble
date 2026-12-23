// A reader opens one page: headless Chrome made to look like a person's (v0.6: "HeadlessChrome", navigator.webdriver or
// a User-Agent that disagrees with Chrome's own version make it an AI agent, not a view). AutomationControlled off
// hides webdriver; the UA names the binary's real version, so userAgentData (https pages) agrees with it.
//   node cli/proof/reader.mjs URL
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const url = process.argv[2];
const bin = process.env.CHROME ?? "/home/user/.agent-browser/browsers/chrome-153.0.8010.52/chrome";
const ver = /(\d+)\.\d+\.\d+\.\d+/.exec(execFileSync(bin, ["--version"], { encoding: "utf8" }))?.[1] ?? "142";
const dir = mkdtempSync(join(tmpdir(), "reader-"));
const c = spawn(bin, ["--headless=new", "--no-sandbox", `--user-data-dir=${dir}`, "--no-first-run", "--remote-debugging-port=0",
  "--disable-blink-features=AutomationControlled", `--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver}.0.0.0 Safari/537.36`, url], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 4000));
const ok = existsSync(join(dir, "DevToolsActivePort"));
c.kill("SIGKILL");
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ opened: url, chrome: ok }));
