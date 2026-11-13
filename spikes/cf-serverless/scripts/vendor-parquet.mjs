// Vendors hyparquet-writer (MIT, https://github.com/hyparam/hyparquet-writer) as one ESM file, so the Worker
// source the installer copies (cli/pack.mjs: src/ only, no node_modules) still bundles. Re-run after a version bump:
//   node scripts/vendor-parquet.mjs     ->  src/vendor/parquet-writer.js
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync(new URL("../node_modules/hyparquet-writer/package.json", import.meta.url), "utf8"));
const r = await build({
  stdin: { contents: 'export { parquetWriteBuffer } from "hyparquet-writer";', resolveDir: new URL("..", import.meta.url).pathname },
  bundle: true, minify: true, format: "esm", platform: "browser", write: false, legalComments: "none",
});
const head = `// hyparquet-writer ${pkg.version} (MIT, (c) Hyperparam), bundled by scripts/vendor-parquet.mjs. Do not edit.\n`;
writeFileSync(new URL("../src/vendor/parquet-writer.js", import.meta.url), head + r.outputFiles[0].text);
console.log(JSON.stringify({ version: pkg.version, bytes: r.outputFiles[0].text.length }));
