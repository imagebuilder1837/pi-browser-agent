// Throwaway: a local-only capability in a portable QuickJS VM in a dedicated MV3 Worker.
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable";

self.onmessage = async ({data: {code}}) => {
  let sandbox;
  try {
    const marker = "CODEMODE-" + crypto.randomUUID();
    const wasm = await WebAssembly.compileStreaming(fetch(new URL("./quickjs.wasm", self.location.href)));
    sandbox = new InlineCodemodeSandbox({
      wasm, timeoutMs: 3000, interruptBudget: 20_000,
      tools: [{name: "read_probe", description: "Return this run's random test marker.",
        execute: async () => marker}],
    });
    const result = await sandbox.execute(code);
    const text = [...result.output.filter(x => x.type === "text").map(x => x.text), result.value]
      .filter(x => typeof x === "string").join("\n").trim();
    // Only the expected synthetic marker ever crosses back; arbitrary VM output is omitted.
    self.postMessage({ok: result.ok && text === marker &&
      result.calls.some(call => call.status === "ok"), marker, kind: result.error?.kind ?? "result"});
  } catch (error) {
    self.postMessage({ok: false, kind: error instanceof WebAssembly.CompileError ? "wasm/CSP" : "worker"});
  } finally {
    await sandbox?.close();
  }
};
