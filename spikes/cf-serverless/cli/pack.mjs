#!/usr/bin/env node
// Packs the installer as an npm tarball with its runtime (Worker source, core wasm, built dashboard, agent docs):
//   node cli/pack.mjs   ->  cli/humble-analytics-<version>.tgz   (then: npx --yes --package ./humble-analytics-0.6.0.tgz humble-analytics init)
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = dirname(fileURLToPath(import.meta.url)), root = join(cli, "..");
execFileSync(process.execPath, [join(root, "scripts/build-dashboard.mjs"), "--prefix", "/_a"], { cwd: root, stdio: "inherit" });
const rt = join(cli, "runtime");
rmSync(rt, { recursive: true, force: true });
mkdirSync(join(rt, "core"), { recursive: true });
cpSync(join(root, "src"), join(rt, "src"), { recursive: true });
cpSync(join(root, "core/hbcore.wasm"), join(rt, "core/hbcore.wasm"));
cpSync(join(root, "public"), join(rt, "public"), { recursive: true });
cpSync(join(root, "agent"), join(rt, "agent"), { recursive: true });
for (const f of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) cpSync(join(root, f), join(cli, f));
const out = execFileSync("npm", ["pack", "--json"], { cwd: cli, shell: process.platform === "win32" }).toString();
console.log(JSON.stringify(JSON.parse(out).map((p) => ({ file: join(cli, p.filename), size: p.size, unpacked: p.unpackedSize, files: p.entryCount }))));
