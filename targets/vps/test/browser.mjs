// A visit and the dashboard in a real Chrome, on a running install:
//   CHROME=/path/to/chrome node targets/vps/test/browser.mjs https://blog.example.com "<the owner link>" [views expected]
import { goto, launch, sleep, until } from "../../../test/chrome.mjs";
const [site, link, want] = process.argv.slice(2);
const b = await launch({ width: 1200, height: 900, person: true });
await b.cdp("Security.setIgnoreCertificateErrors", { ignore: true });
await goto(b, site + "/");
await sleep(1200); // the tracker sends in the background
await goto(b, link);
await until(b, "!!document.querySelector('.tile .v')");
await sleep(500);
const text = await b.evalJs("document.body.innerText.replace(/\\s+/g, ' ').slice(0, 700)");
const errors = b.errors.filter((e) => !e.includes("favicon.ico")); // the blog of the test has none
const n = await b.evalJs("document.querySelector('.tile .v').textContent");
console.log(`visitors on the dashboard: ${n}\n${text}\nerrors: ${JSON.stringify(errors)}`);
b.close();
process.exit(errors.length || (want !== undefined && n.trim() !== want) ? 1 : 0);
