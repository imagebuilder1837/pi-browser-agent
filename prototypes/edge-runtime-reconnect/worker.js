import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable";

self.onmessage = async ({ data: { id, limit, saved } }) => {
  try {
    const wasm = await WebAssembly.compileStreaming(fetch(new URL("./quickjs.wasm", import.meta.url)));
    const sandbox = new InlineCodemodeSandbox({
      wasm,
      timeoutMs: 10 * 60_000,
      tools: [{
        name: "tick",
        execute: async ({ step, token, sum }) => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          self.postMessage({ step, token, sum });
        },
      }],
    });
    const result = await sandbox.execute(`
      const token = Math.random().toString(36).slice(2);
      let sum = 0;
      const count = (load("completed") ?? 0) + 1;
      store("completed", count); // Staged immediately; host commits only on success.
      for (let step = 1; step <= ${limit}; step++) {
        sum += step;
        await tools.tick({ step, token, sum });
      }
      return { sum, count, token };
    `, { store: saved });
    await sandbox.close();
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};
