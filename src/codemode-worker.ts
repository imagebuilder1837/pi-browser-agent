import type { ImageContent } from '@earendil-works/pi-ai';
import { InlineCodemodeSandbox } from '@earendil-works/pi-codemode/portable';
import { browserToolDescriptions, browserToolError, type BrowserToolName, type ScreenshotResult } from './browser-tool-contract.ts';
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
  const images: ImageContent[] = [];
  let imageChars = 0;
  try {
    const wasm = await WebAssembly.compileStreaming(fetch(new URL('./quickjs.wasm', worker.location.href)));
    // The host watchdog owns wall time, including Worker startup and browser tools.
    sandbox = new InlineCodemodeSandbox({ wasm, timeoutMs: Infinity, interruptBudget: 20000, memoryLimitBytes: 32 * 1024 * 1024,
      tools: (Object.keys(browserToolDescriptions) as BrowserToolName[]).map(name => ({
        name, description: browserToolDescriptions[name], execute: (args, { signal }) => new Promise(resolve => {
          const id = ++nextId;
          pending.set(id, result => {
            if (signal.aborted) return resolve(undefined);
            if (name !== 'take_screenshot' || (result as ScreenshotResult)?.status !== 'ok') return resolve(result);
            // The script gets the receipt; Pi gets the PNG separately, outside QuickJS's JSON output.
            const { image, ...receipt } = result as ScreenshotResult;
            if (imageChars + image.data.length > 8 * 1024 * 1024) {
              return resolve(browserToolError('SCREENSHOT_OUTPUT_LIMIT', 'Code Mode image output is full. Take fewer screenshots per call.', 'confirmed'));
            }
            imageChars += image.data.length;
            resolve({ ...receipt, imageIndex: images.push(image) });
          });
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
    send({ type: 'done', ok: true, text: text || (images.length ? 'Screenshots attached.' : 'Code Mode finished without text output.'),
      ...(images.length && { images }), storeWrites: result.storeWrites });
  } catch {
    send({ type: 'done', ok: false, text: 'Unable to execute Code Mode.' });
  } finally {
    await sandbox?.close();
  }
};
