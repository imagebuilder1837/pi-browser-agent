import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserTools } from '../src/browser-tools.ts';
import { executeCode } from '../src/codemode.ts';
import { runPrompt } from '../src/run.ts';
import { answer, subscriptionFixture, toolCall } from './support/pi-responses.mjs';
import { browserWorker } from './support/browser-worker.mjs';

const marker = 'fixture-only-marker-6f1';
const target = 'http://127.0.0.1/target';
const evaluate = '() => document.body.innerText';

function launch({ code, evaluatePage = async () => marker, signal = new AbortController().signal }) {
  const tabs = [
    { id: 3, windowId: 1, url: 'http://127.0.0.1/foreground', active: true },
    { id: 8, windowId: 1, url: target, active: false },
    { id: 11, windowId: 1, url: 'https://example.test/redirected-sign-in', active: false },
    { id: 12, windowId: 1, url: 'chrome-extension://example/settings.html', active: false },
    { id: 13, windowId: 1, url: 'http://127.0.0.1:50001/auth/callback', active: false },
  ];
  const commands = [];
  const browser = {
    tabs: { query: async () => tabs, get: async id => tabs.find(tab => tab.id === id) },
    debugger: {
      attach: async ({ tabId }, version) => commands.push(['attach', tabId, version]),
      sendCommand: async ({ tabId }, name, params) => {
        commands.push([name, tabId, params.expression]);
        return { result: { type: 'string', value: await evaluatePage() } };
      },
      detach: async ({ tabId }) => commands.push(['detach', tabId]),
    },
  };
  const invoke = createBrowserTools(browser, async () => new Set([11]));
  const requests = [];
  const model = subscriptionFixture(async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), body });
    if (requests.length === 1) return toolCall(code);
    const { output } = body.input.find(item => item.type === 'function_call_output');
    return answer(JSON.parse(output).value);
  });
  const finished = runPrompt({ model, prompt: { role: 'user', content: 'Read the marker from the background test page.', timestamp: Date.now() },
    signal, executeCode: (_callId, script, active) => executeCode(script, active, invoke, { spawn: browserWorker }),
  });
  return { finished, commands, requests };
}

const read = pageId => `tools.evaluate_script({pageId: ${pageId}, function: ${JSON.stringify(evaluate)}})`;
const expectedCommands = [['attach', 8, '1.3'], ['Runtime.evaluate', 8, `(${evaluate})()`], ['detach', 8]];

test('subscription Run uses only codemode to read a background page and replays the original call_id', async () => {
  const { finished, commands, requests } = launch({ code: `
    const { pages } = await tools.list_pages();
    const selected = pages.find(page => !page.active && page.url === ${JSON.stringify(target)});
    const protectedPage = await ${read(11)};
    const result = await ${read('selected.pageId')};
    return { ...result, listedPageIds: pages.map(page => page.pageId), protectedPage: protectedPage.code };
  ` });
  assert.deepEqual(await finished, { status: 'completed', text: marker });
  assert.equal(requests.length, 2);
  const [{ url, body }, replay] = requests;
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(body.model, 'gpt-6-luna');
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.equal('max_output_tokens' in body, false);
  assert.deepEqual(body.tools ?? [], []);
  assert.equal(body.input.some(item => item.role === 'system'), false);
  assert.ok(body.input.some(item => item.role === 'developer' && item.type !== 'additional_tools'));
  const additional = body.input.filter(item => item.type === 'additional_tools');
  assert.deepEqual(additional.map(item => [item.role, item.tools.map(tool => [tool.type, tool.name])]),
    [['developer', [['function', 'codemode']]]]);
  assert.deepEqual(Object.keys(additional[0].tools[0].parameters.properties), ['code']);
  const output = replay.body.input.find(item => item.type === 'function_call_output');
  assert.equal(output.call_id, 'call_original_fixture');
  assert.deepEqual(JSON.parse(output.output), {
    status: 'ok', value: marker, listedPageIds: [3, 8], protectedPage: 'PAGE_UNAVAILABLE',
  });
  assert.deepEqual(commands, expectedCommands);
});

test('stopping during CDP discards its late result and sends no further tool or model work', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const { finished, commands, requests } = launch({
    code: `await ${read(8)}; return await ${read(8)};`, signal: controller.signal,
    evaluatePage() { started.resolve(); return pending.promise; },
  });
  await started.promise;
  controller.abort();
  assert.deepEqual(await finished, { status: 'stopped' });
  pending.resolve('late-test-value');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commands, expectedCommands);
  assert.equal(requests.length, 1);
});
