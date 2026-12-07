import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserTools } from '../src/browser-tools.ts';
import { browserEvent } from './support/browser-events.mjs';

const url = 'http://127.0.0.1/actions';
const pageId = 'epoch:8';

function browserTools(onCommand = () => undefined) {
  const onEvent = browserEvent();
  const onDetach = browserEvent();
  const commands = [];
  const target = { tabId: 8 };
  const browser = {
    tabs: { get: async () => ({ id: target.tabId, url }), onRemoved: browserEvent() },
    debugger: {
      onEvent, onDetach, attach: async () => {}, detach: async () => {},
      async sendCommand(_target, name, params) {
        commands.push(name);
        const response = onCommand(name, params, emit);
        if (name === 'Page.getFrameTree') return response ?? { frameTree: { frame: { id: 'main', loaderId: 'old', url } } };
        if (name === 'Runtime.enable') emit('Runtime.executionContextCreated', {
          context: { id: 1, uniqueId: 'main-context', auxData: { frameId: 'main', isDefault: true } },
        });
        return response;
      },
    },
  };
  const emit = (name, params) => onEvent.emit(target, name, params);
  const invoke = createBrowserTools(browser, async () => new Set(), async () => 'epoch')({ sessionId: 'fixture', windowId: 1 });
  return { invoke, commands, disconnect: () => onDetach.emit(target, 'canceled_by_user') };
}

test('navigation timeout preserves the committed document and attempts to remove the init script', async () => {
  const removed = Promise.withResolvers();
  const { invoke } = browserTools((name, params, emit) => {
    if (name === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'init' };
    if (name === 'Page.navigate') {
      emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new', url: params.url } });
      return { loaderId: 'new' };
    }
    if (name === 'Page.removeScriptToEvaluateOnNewDocument') removed.resolve(params.identifier);
  });
  const target = `${url}?pending`;
  const receipt = await invoke('navigate_page', { pageId, url: target, initScript: 'window.ready = true;', timeout: 50 },
    new AbortController().signal);
  assert.equal(receipt.code, 'TIMEOUT');
  assert.equal(receipt.progress, 'confirmed');
  assert.equal(receipt.pageId, pageId);
  assert.deepEqual(receipt.navigation, { status: 'committed', url: target });
  assert.deepEqual(receipt.readiness, { status: 'unknown' });
  assert.equal(receipt.documentAccess, 'ordinary_page');
  assert.deepEqual(receipt.confirmed, ['register_init_script', 'request_navigation']);
  assert.deepEqual(receipt.initScript, { registration: 'registered', execution: 'unknown', cleanup: 'unknown' });
  assert.equal(await removed.promise, 'init');
});

test('a dialog opening during navigation preflight is reported without dispatching navigation', async () => {
  const awaitingFrame = Promise.withResolvers();
  const { invoke, commands } = browserTools((name, _params, emit) => {
    if (name === 'Page.getFrameTree') {
      emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Continue?' });
      return awaitingFrame.promise;
    }
  });
  const receipt = await invoke('navigate_page', { pageId, url, timeout: 50 }, new AbortController().signal);
  assert.equal(receipt.status, 'dialog_pending');
  assert.equal(receipt.when, 'during');
  assert.equal(receipt.progress, 'not_executed');
  assert.equal(receipt.type, 'confirm');
  assert.ok(!commands.includes('Page.navigate'));
  awaitingFrame.resolve();
});

test('cancellation before dispatch issues no browser command', async () => {
  const { invoke, commands } = browserTools();
  const result = await invoke('evaluate_script', { pageId, function: '() => 42' }, AbortSignal.abort());
  assert.equal(result.code, 'CANCELLED');
  assert.equal(result.progress, 'not_executed');
  assert.deepEqual(commands, []);
});

for (const code of ['CANCELLED', 'CDP_UNAVAILABLE']) {
  test(`an in-flight navigation keeps earlier confirmations on ${code}`, async () => {
    const sent = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const { invoke, disconnect } = browserTools(name => {
      if (name === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'init' };
      if (name === 'Page.navigate') { sent.resolve(); return pending.promise; }
    });
    const controller = new AbortController();
    const result = invoke('navigate_page', { pageId, url, initScript: 'window.ready = true;' }, controller.signal);
    await sent.promise;
    if (code === 'CANCELLED') controller.abort(); else disconnect();
    const receipt = await result;
    pending.resolve({ loaderId: 'late' });
    assert.equal(receipt.code, code);
    assert.equal(receipt.progress, 'unknown');
    assert.deepEqual(receipt.confirmed, ['register_init_script']);
    assert.equal(receipt.navigation.status, 'unknown');
  });
}
