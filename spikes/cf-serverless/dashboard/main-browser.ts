// The browser-compute dashboard (`node scripts/build-dashboard.mjs --compute browser`): the Wasm core runs
// in this page over the chunk cache. For targets without a Durable Object.
import { run, token, watchSync } from "./app.ts";
import { localBackend } from "./local.ts";

run(localBackend(token, watchSync));
