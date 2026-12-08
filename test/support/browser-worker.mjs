import { Worker } from 'node:worker_threads';

export function browserWorker() {
  const thread = new Worker(new URL('./worker-entry.mjs', import.meta.url));
  const worker = { postMessage: message => thread.postMessage(message), terminate: () => thread.terminate() };
  thread.on('message', data => worker.onmessage?.({ data }));
  thread.on('error', () => worker.onerror?.({ preventDefault() {} }));
  return worker;
}
