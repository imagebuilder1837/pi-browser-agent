import type { ImageContent } from '@earendil-works/pi-ai';
import { DISCOVERY_GLOBALS, discover } from '@earendil-works/pi-codemode/discovery';
import { RemoteCodemodeSandbox, type CodemodeCall, type CodemodeOutputItem, type CodemodeRemoteMessage,
  type CodemodeRemoteReply, type CodemodeRemoteRequest, type CodemodeStoreWrites } from '@earendil-works/pi-codemode/portable';
import { browserToolCatalog, browserToolError, type InvokeBrowserTool, type ScreenshotResult } from '../browser/tool-contract.ts';

export type CodemodeStore = Record<string, unknown>;
export type CodemodeOutcome = { text: string; images?: ImageContent[]; calls: CodemodeCall[]; durationMs: number } & (
  { ok: true; storeWrites: CodemodeStoreWrites } | { ok: false }
);
export type CodemodeRequest = { type: 'start'; request: CodemodeRemoteRequest }
  | { type: 'reply'; id: number; reply: CodemodeRemoteReply };
export type CodemodeResponse = { type: 'exchange'; id: number; messages: CodemodeRemoteMessage[] } | { type: 'done' };

type WorkerPort = {
  onmessage: ((event: MessageEvent<CodemodeResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: CodemodeRequest): void;
  terminate(): void;
};
const imageBudget = 8 * 1024 * 1024;
const startWorker = () => new Worker(new URL('./codemode-worker.js', import.meta.url), { type: 'module' });

export async function executeCode(code: string, signal: AbortSignal, invoke: InvokeBrowserTool,
  { store = {}, spawn = startWorker, timeoutMs = 300_000 }: { store?: CodemodeStore; spawn?: () => WorkerPort; timeoutMs?: number } = {},
): Promise<CodemodeOutcome> {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const fail = (text: string, calls: CodemodeCall[] = []): CodemodeOutcome => ({ ok: false, text, calls, durationMs: elapsed() });
  if (signal.aborted) return fail('Code Mode stopped.');
  let worker: WorkerPort;
  try { worker = spawn(); } catch { return fail('Unable to start Code Mode.'); }

  const images: ImageContent[] = [];
  let imageChars = 0;
  let droppedImage = false;
  let release: (() => void) | undefined;
  function attach(image: Extract<CodemodeOutputItem, { type: 'image' }>) {
    if (imageChars + image.data.length > imageBudget) return;
    imageChars += image.data.length;
    return images.push(image);
  }
  const sandbox = new RemoteCodemodeSandbox({
    timeoutMs,
    tools: browserToolCatalog.tools.map(tool => ({ ...tool, async execute(args, { signal }) {
      const result = await invoke(tool.name, args, signal).catch(() =>
        browserToolError('BROWSER_UNAVAILABLE', 'Unable to complete the browser tool.', 'unknown'));
      if (tool.name !== 'take_screenshot' || (result as ScreenshotResult)?.status !== 'ok' || signal.aborted) return result;
      // Keep the screenshot bytes in the host; the VM only receives a receipt.
      const { image, ...receipt } = result as ScreenshotResult;
      const imageIndex = attach(image);
      return imageIndex ? { ...receipt, imageIndex } :
        browserToolError('SCREENSHOT_OUTPUT_LIMIT', 'Code Mode image output is full. Take fewer screenshots per call.', 'confirmed');
    } })),
    globals: DISCOVERY_GLOBALS.map(name => ({ name, spread: true, execute: args => discover(browserToolCatalog, name, args as unknown[]) })),
    remote: () => ({ execute: (request, exchange) => new Promise<void>((resolve, reject) => {
      release = resolve;
      worker.onerror = event => { event.preventDefault(); reject(new Error('Code Mode Worker failed.')); };
      worker.onmessage = ({ data }) => {
        if (data.type === 'done') { resolve(); return; }
        const messages = data.messages.filter(message => {
          if (message.type !== 'output' || message.item.type !== 'image') return true;
          if (attach(message.item) === undefined) droppedImage = true;
          return false;
        });
        void exchange(messages).then(reply => {
          if (worker.onmessage) worker.postMessage({ type: 'reply', id: data.id, reply });
        }).catch(reject);
      };
      worker.postMessage({ type: 'start', request });
    }) }),
  });
  try {
    const result = await sandbox.execute(code, { store, signal });
    if (!result.ok) {
      if (result.error.kind === 'aborted') return fail('Code Mode stopped.', result.calls);
      const warning = result.error.kind === 'timeout' ? ' Any pending browser action may already have taken effect.' : '';
      return fail(`Code Mode ${result.error.kind}: ${result.error.message}${warning}`, result.calls);
    }
    const returned = typeof result.value === 'string' ? result.value : JSON.stringify(result.value);
    const text = [...result.output.flatMap(item => item.type === 'text' ? [item.text] : []), returned,
      droppedImage ? 'Some image() output exceeded the Code Mode image limit and was omitted.' : undefined]
      .filter(value => value !== undefined).join('\n');
    return { ok: true, text: text || (images.length ? 'Images attached.' : 'Code Mode finished without text output.'),
      ...(images.length && { images }), calls: result.calls, durationMs: elapsed(), storeWrites: result.storeWrites };
  } finally {
    worker.onmessage = worker.onerror = null;
    worker.terminate();
    release?.();
    await sandbox.close();
  }
}
