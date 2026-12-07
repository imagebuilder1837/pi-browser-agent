import { readFile } from 'node:fs/promises';
import { parentPort } from 'node:worker_threads';

// Host the extension's actual Worker entry with Node's worker_threads and packaged WASM.
globalThis.self = {
  location: new URL('../../src/codemode-worker.ts', import.meta.url),
  postMessage(data) { parentPort.postMessage(data); },
};
globalThis.fetch = async url => {
  if (String(url) !== new URL('./quickjs.wasm', self.location).href) throw new Error('Unexpected worker fetch');
  const wasm = await readFile(new URL('../../node_modules/quickjs-wasi/quickjs.wasm', import.meta.url));
  return new Response(wasm, { headers: { 'Content-Type': 'application/wasm' } });
};
await import('../../src/codemode-worker.ts');
parentPort.on('message', data => self.onmessage({ data }));
