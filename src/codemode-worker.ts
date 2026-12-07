import { InlineCodemodeSandbox } from '@earendil-works/pi-codemode/portable';
import { browserToolDescriptions, type BrowserToolName } from './browser-tool-contract.ts';
import type { CodemodeRequest, CodemodeResponse } from './codemode.ts';

const worker = self as unknown as DedicatedWorkerGlobalScope;
const send = (message: CodemodeResponse) => worker.postMessage(message);
const pending = new Map<number, (result: unknown) => void>();
let nextId = 0;

worker.onmessage = async ({ data }: MessageEvent<CodemodeRequest>) => {
  if (data.type === 'tool-result') {
    const finish = pending.get(data.id);
    pending.delete(data.id);
    finish?.(data.result);
    return;
  }
  let sandbox: InlineCodemodeSandbox | undefined;
  try {
    const wasm = await WebAssembly.compileStreaming(fetch(new URL('./quickjs.wasm', worker.location.href)));
    sandbox = new InlineCodemodeSandbox({ wasm, timeoutMs: 12000, interruptBudget: 20000, memoryLimitBytes: 32 * 1024 * 1024,
      tools: (Object.keys(browserToolDescriptions) as BrowserToolName[]).map(name => ({
        name, description: browserToolDescriptions[name], execute: args => new Promise(resolve => {
          const id = ++nextId;
          pending.set(id, resolve);
          send({ type: 'tool', id, name, args });
        }),
      })),
    });
    const result = await sandbox.execute(data.code, { store: data.store });
    if (!result.ok) {
      send({ type: 'done', ok: false, text: `Code Mode ${result.error.kind}: ${result.error.message}` });
      return;
    }
    const returned = typeof result.value === 'string' ? result.value : JSON.stringify(result.value);
    const text = [...result.output.filter(item => item.type === 'text').map(item => item.text), returned]
      .filter(value => value !== undefined).join('\n');
    send({ type: 'done', ok: true, text: text || 'Code Mode finished without text output.', storeWrites: result.storeWrites });
  } catch {
    send({ type: 'done', ok: false, text: 'Unable to execute Code Mode.' });
  } finally {
    await sandbox?.close();
  }
};
