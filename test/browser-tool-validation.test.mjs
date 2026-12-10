import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserTools } from '../src/browser/tools.ts';

test('the privileged tool entry validates arguments before accessing the browser', async () => {
  const event = { addListener() {} };
  let access = 0;
  const tools = createBrowserTools({
    debugger: { onEvent: event, onDetach: event },
    tabs: { onRemoved: event, query: async () => [] },
  }, async () => new Set(), async () => { access++; return 'epoch'; })({ sessionId: 'session', windowId: 1 });
  const invoke = (name, args) => tools(name, args, new AbortController().signal);
  for (const [name, args, code = 'INVALID_ARGUMENTS'] of [
    ['list_pages', []],
    ['navigate_page', { pageId: 'epoch:1', type: 'back', url: 'https://example.test' }],
    ['fill_form', { pageId: 'epoch:1', elements: [{ uid: 'field', value: false }] }],
    ['take_screenshot', { pageId: 'epoch:1', uid: 'field', fullPage: true }],
    ['evaluate_script', { pageId: 'epoch:1', function: '   ' }],
    ['new_page', { url: '/relative' }],
    ['new_page', { url: 'http://127.0.0.1:50000/auth/callback' }, 'PAGE_UNAVAILABLE'],
  ]) {
    const result = await invoke(name, args);
    assert.equal(result.code, code, name);
    assert.equal(result.progress, 'not_executed', name);
  }
  assert.equal(access, 0);
  assert.deepEqual(await invoke('list_pages'), { status: 'ok', pages: [] });
});
