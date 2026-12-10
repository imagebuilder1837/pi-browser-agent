import { readFile } from 'node:fs/promises';
import { parentPort } from 'node:worker_threads';

// Use the browser entry and protocol; Node only substitutes the Worker and the extension WASM URL.
globalThis.self = { location: { href: import.meta.url }, postMessage: data => parentPort.postMessage(data) };
globalThis.fetch = async () => new Response(await readFile(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm'))), {
  headers: { 'content-type': 'application/wasm' },
});
await import('../src/codemode/worker.ts');
parentPort.on('message', data => self.onmessage({ data }));
