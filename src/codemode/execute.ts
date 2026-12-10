import type { ImageContent } from '@earendil-works/pi-ai';
import type { CodemodeResult } from '@earendil-works/pi-codemode/portable';
import { browserToolError, type BrowserToolName, type InvokeBrowserTool } from '../browser/tool-contract.ts';

export type CodemodeStore = Record<string, unknown>;
export type CodemodeOutcome = { text: string; images?: ImageContent[] } & (
  { ok: true; storeWrites: Extract<CodemodeResult, { ok: true }>['storeWrites'] } | { ok: false }
);
export type CodemodeRequest = { type: 'start'; code: string; store: CodemodeStore }
  | { type: 'tool-result'; id: number; result: unknown };
export type CodemodeResponse = { type: 'tool'; id: number; name: BrowserToolName; args: unknown }
  | ({ type: 'done' } & CodemodeOutcome);

type WorkerPort = {
  onmessage: ((event: MessageEvent<CodemodeResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: CodemodeRequest): void;
  terminate(): void;
};

const codemodeTimeoutMs = 300_000;
const startWorker = () => new Worker(new URL('./codemode-worker.js', import.meta.url), { type: 'module' });

export function executeCode(code: string, signal: AbortSignal, invoke: InvokeBrowserTool,
  { store = {}, spawn = startWorker }: { store?: CodemodeStore; spawn?: () => WorkerPort } = {}) {
  return new Promise<CodemodeOutcome>(resolve => {
    const fail = (text: string): CodemodeOutcome => ({ ok: false, text });
    if (signal.aborted) return resolve(fail('Code Mode stopped.'));
    let worker: WorkerPort;
    try { worker = spawn(); } catch { return resolve(fail('Unable to start Code Mode.')); }
    const tools = new AbortController();
    const timer = setTimeout(() => finish(fail(
      `Code Mode timed out after ${codemodeTimeoutMs} ms. Any pending browser action may already have taken effect.`,
    )), codemodeTimeoutMs);
    const stop = () => finish(fail('Code Mode stopped.'));
    function finish(result: CodemodeOutcome) {
      if (tools.signal.aborted) return;
      tools.abort();
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      worker.terminate();
      resolve(result);
    }
    signal.addEventListener('abort', stop, { once: true });
    worker.onerror = event => { event.preventDefault(); finish(fail('Code Mode Worker failed.')); };
    worker.onmessage = async ({ data }) => {
      if (tools.signal.aborted) return;
      if (data.type === 'done') {
        const { type: _, ...result } = data;
        return finish(result);
      }
      const result = await invoke(data.name, data.args, tools.signal).catch(() =>
        browserToolError('BROWSER_UNAVAILABLE', 'Unable to complete the browser tool.', 'unknown'));
      if (!tools.signal.aborted) worker.postMessage({ type: 'tool-result', id: data.id, result });
    };
    worker.postMessage({ type: 'start', code, store });
  });
}
