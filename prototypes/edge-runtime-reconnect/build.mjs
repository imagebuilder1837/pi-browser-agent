import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

const out = process.argv[2] ?? "unpacked";
await mkdir(out, { recursive: true });
await cp("extension", out, { recursive: true });
await cp(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")), join(out, "quickjs.wasm"));
await build({
  entryPoints: ["worker.js"],
  outfile: join(out, "worker.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "chrome142",
});
