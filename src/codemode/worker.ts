import { serveCodemodeRemote, type CodemodeRemoteReply } from '@earendil-works/pi-codemode/portable';
import type { CodemodeRequest, CodemodeResponse } from './execute.ts';

const worker = self as unknown as DedicatedWorkerGlobalScope;
const send = (message: CodemodeResponse) => worker.postMessage(message);
const pending = new Map<number, (reply: CodemodeRemoteReply) => void>();
let nextId = 0;

worker.onmessage = async ({ data }: MessageEvent<CodemodeRequest>) => {
  if (data.type === 'reply') {
    const resolve = pending.get(data.id);
    pending.delete(data.id);
    resolve?.(data.reply);
    return;
  }
  const wasm = WebAssembly.compileStreaming(fetch(new URL('./quickjs.wasm', worker.location.href)));
  await serveCodemodeRemote(data.request, messages => new Promise(resolve => {
    const id = ++nextId;
    pending.set(id, resolve);
    send({ type: 'exchange', id, messages });
  }), { wasm, maxInterruptBudget: 20000, maxMemoryLimitBytes: 32 * 1024 * 1024 });
  send({ type: 'done' });
};
