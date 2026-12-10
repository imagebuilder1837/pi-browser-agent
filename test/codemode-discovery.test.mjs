import assert from 'node:assert/strict';
import test from 'node:test';
import { loadQuickJSWasm } from '@earendil-works/pi-codemode';
import { InlineCodemodeSandbox } from '@earendil-works/pi-codemode/portable';
import { browserToolCatalog, browserToolError } from '../src/browser/tool-contract.ts';
import { browserBindings } from '../src/codemode/browser-bindings.ts';

test('Code Mode discovery finds callable flat tools and describes their resolved receipts', async () => {
  const screenshotNamespace = browserToolCatalog.tools.find(tool => tool.name === 'take_screenshot').namespace;
  const screenshot = { status: 'ok', width: 2, height: 1, imageIndex: 1 };
  const error = browserToolError('BROWSER_UNAVAILABLE', 'Browser tools disconnected.');
  const dialog = { status: 'dialog_pending', pageId: 'page', dialogId: 'dialog', type: 'alert',
    message: 'Alert!', summary: 'A page dialog is waiting for an answer.', when: 'during', progress: 'unknown', confirmed: [] };
  const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), ...browserBindings(async (name, args) => {
    if (name === 'take_screenshot' && args.pageId === dialog.pageId) return screenshot;
    if (name === 'evaluate_script') return dialog;
    if (name === 'handle_dialog' && args.dialogId === dialog.dialogId) return { status: 'ok', ...args };
    if (name === 'list_pages') return error;
    throw new Error(`Unexpected browser tool call: ${name}`);
  }) });
  try {
    const result = await sandbox.execute(`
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
    `, { store: { screenshotNamespace } });
    assert.ok(result.ok, result.error?.message);
    const { descriptor, evaluate, list, handled, error: received } = result.value;
    assert.equal(result.value.listedInNamespace, true);
    assert.deepEqual(result.value.screenshot, screenshot);
    assert.match(descriptor, /tools\.take_screenshot\(/);
    assert.match(descriptor, /imageIndex: number/);
    assert.match(descriptor, /status: "error"/);
    assert.match(evaluate, /status: "dialog_pending"/);
    assert.doesNotMatch(list, /status: "dialog_pending"/);
    assert.deepEqual(handled, { status: 'ok', pageId: 'page', dialogId: 'dialog', action: 'accept' });
    assert.deepEqual(received, error);
  } finally { await sandbox.close(); }
});
