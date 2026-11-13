// A reader opens one page (headless Chrome with a normal desktop UA; "HeadlessChrome" is dropped as a bot).
//   node cli/proof/reader.mjs URL
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const url = process.argv[2];
const bin = process.env.CHROME ?? "/home/user/.agent-browser/browsers/chrome-153.0.8010.52/chrome";
const dir = mkdtempSync(join(tmpdir(), "reader-"));
const c = spawn(bin, ["--headless=new", "--no-sandbox", `--user-data-dir=${dir}`, "--no-first-run", "--remote-debugging-port=0",
  "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", url], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 4000));
const ok = existsSync(join(dir, "DevToolsActivePort"));
c.kill("SIGKILL");
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ opened: url, chrome: ok }));
