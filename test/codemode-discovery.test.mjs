import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { browserToolCatalog, browserToolError } from '../src/browser/tool-contract.ts';
import { executeCode } from '../src/codemode/execute.ts';

function workerPort() {
  const worker = new Worker(new URL('./codemode-web-worker.mjs', import.meta.url));
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const port = { postMessage: data => worker.postMessage(data), terminate: () => void worker.terminate() };
  worker.on('message', data => port.onmessage?.({ data }));
  worker.on('error', error => port.onerror?.({ error, preventDefault() {} }));
  return { spawn: () => port, exited };
}

test('Code Mode discovery finds callable flat tools and describes their resolved receipts', async () => {
  const screenshotNamespace = browserToolCatalog.tools.find(tool => tool.name === 'take_screenshot').namespace;
  const screenshot = { status: 'ok', width: 2, height: 1, image: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' } };
  const error = browserToolError('BROWSER_UNAVAILABLE', 'Browser tools disconnected.');
  const dialog = { status: 'dialog_pending', pageId: 'page', dialogId: 'dialog', type: 'alert',
    message: 'Alert!', summary: 'A page dialog is waiting for an answer.', when: 'during', progress: 'unknown', confirmed: [] };
  const result = await executeCode(`
    const namespace = await describeNamespace(load('screenshotNamespace'));
    const matches = await searchTools('take_screenshot', { namespace: namespace.name });
    const screenshotTool = matches.find(match => match.name === 'take_screenshot').name;
    const pending = await tools.evaluate_script({ pageId: 'page', function: '() => alert("Hello")' });
    const handled = await tools.handle_dialog({ pageId: pending.pageId, dialogId: pending.dialogId, action: 'accept' });
    return {
      descriptor: await api(screenshotTool),
      screenshot: await tools[screenshotTool]({ pageId: 'page' }),
      listedInNamespace: namespace.tools.includes(screenshotTool),
      evaluate: await describeTool('evaluate_script'),
      list: await describeTool('list_pages'),
      handled,
      error: await tools.list_pages(),
    };
  `, new AbortController().signal, async (name, args) => {
    if (name === 'take_screenshot' && args.pageId === dialog.pageId) return screenshot;
    if (name === 'evaluate_script') return dialog;
    if (name === 'handle_dialog' && args.dialogId === dialog.dialogId) return { status: 'ok', ...args };
    if (name === 'list_pages') return error;
    throw new Error(`Unexpected browser tool call: ${name}`);
  }, { ...workerPort(), store: { screenshotNamespace } });
  assert.ok(result.ok, result.text);
  const { descriptor, evaluate, list, handled, error: received, listedInNamespace, screenshot: receipt } = JSON.parse(result.text);
  assert.equal(listedInNamespace, true);
  assert.deepEqual(receipt, { status: 'ok', width: 2, height: 1, imageIndex: 1 });
  assert.deepEqual(result.images, [screenshot.image]);
  assert.match(descriptor, /tools\.take_screenshot\(/);
  assert.match(descriptor, /imageIndex: number/);
  assert.match(descriptor, /status: "error"/);
  assert.match(evaluate, /status: "dialog_pending"/);
  assert.doesNotMatch(list, /status: "dialog_pending"/);
  assert.deepEqual(handled, { status: 'ok', pageId: 'page', dialogId: 'dialog', action: 'accept' });
  assert.deepEqual(received, error);
});

test('Code Mode preserves accepted image indices and successful output within the shared image budget', async () => {
  const native = 'iVBORw0KGgo=';
  const image = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(8 * 1024 * 1024 - 2 * native.length) };
  const result = await executeCode(`
    const attach = () => image('data:image/png;base64,${native}');
    attach();
    const first = await tools.take_screenshot({ pageId: 'page' });
    attach();
    attach();
    const next = await tools.take_screenshot({ pageId: 'page' });
    text(first.imageIndex);
    store('once', true);
    return next.code;
  `, new AbortController().signal, async () => ({ status: 'ok', width: 2, height: 1, image }), workerPort());
  assert.ok(result.ok, result.text);
  assert.match(result.text, /^2\nSCREENSHOT_OUTPUT_LIMIT\n.*image limit/);
  assert.deepEqual(result.images.map(block => block.data), [native, image.data, native]);
  assert.deepEqual(result.storeWrites, { set: { once: true }, delete: [] });
  assert.deepEqual(result.calls.map(call => call.name), ['take_screenshot', 'take_screenshot']);
  assert.ok(result.durationMs > 0 && result.calls.every(call => call.durationMs >= 0));
});

test('Code Mode terminates its Worker and cancels pending tools when stopped', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const worker = workerPort();
  const stopped = executeCode('return await tools.list_pages()', controller.signal, (_, _args, signal) => {
    pending.resolve(signal);
    return new Promise(() => {});
  }, worker);
  const toolSignal = await pending.promise;
  controller.abort();
  assert.match((await stopped).text, /stopped/);
  assert.ok(toolSignal.aborted);
  await worker.exited;

  const timedWorker = workerPort();
  const timed = await executeCode('return 1', new AbortController().signal, async () => {}, { ...timedWorker, timeoutMs: 0 });
  assert.equal(timed.ok, false);
  assert.match(timed.text, /timed? ?out|timeout/i);
  await timedWorker.exited;
});
