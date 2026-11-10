// The dashboard as shipped on Cloudflare: the server computes, this page renders (no Wasm).
import { run, token } from "./app.ts";
import { remoteBackend } from "./remote.ts";

run(remoteBackend(token));
