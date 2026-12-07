import { browserToolError, type BrowserToolName, type InvokeBrowserTool } from './browser-tool-contract.ts';

export type CodemodeRequest = { type: 'start'; code: string } | { type: 'tool-result'; id: number; result: unknown };
export type CodemodeResponse = { type: 'tool'; id: number; name: BrowserToolName; args: unknown }
  | { type: 'done'; text: string; ok: boolean };

type WorkerPort = {
  onmessage: ((event: MessageEvent<CodemodeResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: CodemodeRequest): void;
  terminate(): void;
};

const startWorker = () => new Worker(new URL('./codemode-worker.js', import.meta.url), { type: 'module' });

export function executeCode(code: string, signal: AbortSignal, invoke: InvokeBrowserTool, spawn: () => WorkerPort = startWorker) {
  return new Promise<{ text: string; ok: boolean }>(resolve => {
    const fail = (text: string) => ({ ok: false, text });
    if (signal.aborted) return resolve(fail('Code Mode stopped.'));
    let worker: WorkerPort;
    try { worker = spawn(); } catch { return resolve(fail('Unable to start Code Mode.')); }
    const tools = new AbortController();
    const timer = setTimeout(() => finish(fail('Code Mode timed out.')), 15000);
    const stop = () => finish(fail('Code Mode stopped.'));
    function finish(result: { text: string; ok: boolean }) {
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
      if (data.type === 'done') return finish({ ok: data.ok, text: data.text });
      const result = await invoke(data.name, data.args, tools.signal).catch(() =>
        browserToolError('BROWSER_UNAVAILABLE', 'Unable to complete the browser tool.', 'unknown'));
      if (!tools.signal.aborted) worker.postMessage({ type: 'tool-result', id: data.id, result });
    };
    worker.postMessage({ type: 'start', code });
  });
}
