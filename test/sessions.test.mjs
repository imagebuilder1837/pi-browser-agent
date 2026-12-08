import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { executeCode } from '../src/codemode.ts';
import { configurationPort, configurationRuntime } from '../src/configuration-runtime.ts';
import { credentialStore } from '../src/credential-store.ts';
import { customProviderRequest } from '../src/custom-provider.ts';
import { sessionStore } from '../src/session-store.ts';
import { createSessions } from '../src/sessions.ts';
import { createSubscription, SubscriptionAccessError } from '../src/subscription.ts';
import { browserEvent } from './support/browser-events.mjs';
import { browserWorker } from './support/browser-worker.mjs';
import { answer, subscriptionFixture, toolCall, toolCalls } from './support/pi-responses.mjs';

const originWindow = 32;
const model = { provider: 'openai', id: 'gpt-6-luna' };
const userTexts = body => body.input.filter(item => item.role === 'user')
  .flatMap(item => typeof item.content === 'string' ? [item.content] : item.content.map(part => part.text));
const toolResults = body => body.input.filter(item => item.type === 'function_call_output').map(item => item.output);
const visibleTools = session => session.history.flatMap(entry => entry.tools ?? []);
const waitFor = async predicate => {
  while (true) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

function disk(beforeCommit) {
  const rows = new Map();
  return {
    load: async () => structuredClone([...rows.values()]),
    async save(row) {
      await beforeCommit?.(row);
      rows.set(row.id, structuredClone(row));
    },
  };
}

function fixture(transport, { storage = disk(), invoke = async () => ({}), spawn = browserWorker, subscriptionOptions } = {}) {
  let latest = [];
  const requests = [];
  const sessions = createSessions({ store: storage,
    resolveModel: ref => subscriptionFixture((url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ ref, body, url: String(url), authorization: new Headers(init.headers).get('authorization') });
      return transport(body, ref);
    }, subscriptionOptions?.(ref)),
    executeCode: (origin, code, signal, store) => executeCode(code, signal,
      (name, args, active) => invoke(origin, name, args, active), { store, spawn }),
    changed() { latest = sessions.views(); },
  });
  const view = id => sessions.views().find(item => item.id === id);
  function panel() {
    let connected = true;
    const replies = [];
    const connection = { send: message => { if (connected) replies.push(structuredClone(message)); }, connected: () => connected };
    return {
      replies,
      initial: structuredClone(sessions.views()),
      async disconnect() { connected = false; await sessions.disconnect(connection); },
      command: (sessionId, command) => sessions.command({ ...command, sessionId }, connection),
    };
  }
  return {
    sessions, view, panel, requests,
    initialSession: async () => { await sessions.ready; return sessions.views()[0].id; },
    untilStatus: (id, status) => waitFor(() => latest.find(item => item.id === id && item.run?.status === status)),
  };
}

const start = (panel, id, text, selection = model) => panel.command(id,
  { kind: 'run', id: `id:${text}`, text, windowId: originWindow, model: selection });
const queue = (panel, id, runId, text, kind) => panel.command(id,
  { kind: 'queue', id: `id:${text}`, text, runId, queue: kind });

test('renaming a Provider changes the persisted Session model while a live Run keeps its original request', { timeout: 10000 }, async () => {
  const firstRequest = Promise.withResolvers();
  const firstReply = Promise.withResolvers();
  const storage = disk();
  const live = fixture(body => {
    if (userTexts(body).includes('Follow-up after rename')) return answer('Follow-up completed');
    firstRequest.resolve();
    return firstReply.promise;
  }, { storage });
  const sessionId = await live.initialSession();
  const panel = live.panel();
  const original = { provider: 'original', id: 'vendor/model' };
  await start(panel, sessionId, 'Start original Run', original);
  await firstRequest.promise;
  await live.sessions.renameProvider({ from: original.provider, to: 'renamed' });
  await queue(panel, sessionId, live.view(sessionId).run.id, 'Follow-up after rename', 'follow-up');
  firstReply.resolve(answer('Original request completed'));
  await live.untilStatus(sessionId, 'completed');

  const reopened = fixture(() => answer('New Run completed'), { storage });
  await reopened.sessions.ready;
  await start(reopened.panel(), sessionId, 'Send after reopening', reopened.view(sessionId).model);
  await reopened.untilStatus(sessionId, 'completed');
  assert.deepEqual([...live.requests, ...reopened.requests].map(({ ref }) => ref),
    [original, original, { ...original, provider: 'renamed' }]);
});

for (const restart of [false, true]) {
  test(`a partial Provider rename prevents old ID reuse until Session recovery ${restart ? 'after restart' : 'in the live backend'}`,
    { timeout: 10000 }, async t => {
      globalThis.indexedDB = new IDBFactory();
      const runtime = { id: 'fixture', getURL: path => `chrome-extension://fixture/${path}` };
      globalThis.chrome = { runtime };
      t.after(() => { delete globalThis.chrome; delete globalThis.indexedDB; });
      const original = { provider: 'original', id: 'vendor/model' };
      const renamed = { ...original, provider: 'renamed' };
      const originalProvider = { baseUrl: 'https://original.test/v1', apiKey: 'original-test-key', models: [{ id: original.id }] };
      const replacement = { ...originalProvider, baseUrl: 'https://replacement.test/v1', apiKey: 'replacement-test-key' };
      const requests = [];
      function backend() {
        const configuration = configurationRuntime(rename => sessions.renameProvider(rename), () => {});
        const sessions = createSessions({ store: sessionStore(), changed() {},
          resolveModel: ref => customProviderRequest(configuration.current(), ref, (url, init) => {
            requests.push([String(url), new Headers(init.headers).get('authorization')]);
            return answer('fixture reply');
          }), executeCode() { assert.fail('Unexpected tool call'); },
        });
        const replies = [];
        const panel = { send: message => replies.push(message), connected: () => true };
        function settings() {
          let reply = Promise.withResolvers();
          const onMessage = browserEvent();
          assert.equal(configuration.connect({ name: configurationPort, sender: { id: runtime.id, url: runtime.getURL('settings.html') },
            onMessage, onDisconnect: browserEvent(), postMessage: message => reply.resolve(message) }), true);
          return { initial: reply.promise, send(change) { reply = Promise.withResolvers(); onMessage.emit(change); return reply.promise; } };
        }
        return { configuration, sessions, replies, settings,
          view: id => sessions.views().find(item => item.id === id),
          command: (input, revision = configuration.providerRevision()) => sessions.command(input, panel,
            () => configuration.isCurrentProvider(input.model.provider, revision)),
        };
      }
      const live = backend();
      await live.sessions.ready;
      const first = live.sessions.views()[0].id;
      const second = 'second-session';
      await live.command({ kind: 'create-session', sessionId: second });
      const settings = live.settings();
      await settings.initial;
      await settings.send({ kind: 'save-provider', id: original.provider, provider: originalProvider });
      for (const sessionId of [first, second]) await live.command({ kind: 'select-model', sessionId, model: original });
      const staleRevision = live.configuration.providerRevision();
      let fail = true;
      const put = IDBObjectStore.prototype.put;
      t.mock.method(IDBObjectStore.prototype, 'put', function (value, ...args) {
        const request = put.call(this, value, ...args);
        if (fail && value.id === second && value.model?.provider === renamed.provider) {
          request.addEventListener('success', () => this.transaction.abort());
        }
        return request;
      });
      assert.equal((await settings.send({ kind: 'save-provider', previousId: original.provider, id: renamed.provider,
        provider: originalProvider })).kind, 'configuration-unavailable');
      assert.deepEqual(live.view(first).model, renamed);
      assert.deepEqual(live.view(second).model, original);
      const active = restart ? backend() : live;
      await active.configuration.ready;
      const editor = restart ? active.settings() : settings;
      if (restart) assert.equal((await editor.initial).kind, 'configuration-unavailable');
      const reuse = { kind: 'import', json: JSON.stringify({ schemaVersion: 1, providers: { original: replacement } }) };
      assert.equal((await editor.send(reuse)).kind, 'configuration-unavailable');
      const run = (id, model) => ({ kind: 'run', sessionId: second, id, text: id, windowId: originWindow, model });
      await active.command(run('blocked before recovery', original));
      assert.equal(active.replies.at(-1).reason, 'command-rejected');
      assert.deepEqual(requests, []);

      fail = false;
      assert.equal((await editor.send(reuse)).kind, 'configuration-result');
      assert.deepEqual(active.view(second).model, renamed);
      if (!restart) {
        await active.command({ kind: 'select-model', sessionId: second, model: original }, staleRevision);
        assert.equal(active.replies.at(-1).reason, 'command-rejected');
        await active.command(run('stale after reuse', original), staleRevision);
        assert.equal(active.replies.at(-1).reason, 'command-rejected');
        assert.deepEqual(active.view(second).model, renamed);
      }
      await active.command(run('send on recovered route', active.view(second).model));
      await waitFor(() => active.view(second).run?.status === 'completed');
      assert.deepEqual(requests, [['https://original.test/v1/responses', 'Bearer original-test-key']]);
      await active.command(run('explicitly choose replacement', original));
      await waitFor(() => active.view(second).run?.status === 'completed');
      assert.deepEqual(requests.at(-1), ['https://replacement.test/v1/responses', 'Bearer replacement-test-key']);
    });
}

test('concurrent failed Runs persist their own redacted model request errors', { timeout: 10000 }, async () => {
  const receivedHttp = Promise.withResolvers();
  const releaseHttp = Promise.withResolvers();
  const http = { ...model, id: 'http-error' };
  const refresh = { ...model, id: 'refresh-error' };
  const storage = disk();
  const host = fixture((_body, ref) => {
    if (ref.id !== http.id) assert.fail('An access failure must not send a model request');
    receivedHttp.resolve();
    return releaseHttp.promise;
  }, { storage, subscriptionOptions: ref => ref.id === refresh.id ? {
    access: { async getAccessToken() { throw new SubscriptionAccessError('refresh-failed'); }, assertCanRequest() {} },
  } : undefined });
  const first = await host.initialSession();
  const second = 'other-session';
  const panel = host.panel();
  await panel.command(second, { kind: 'create-session' });
  await start(panel, first, 'Send first request', http);
  await receivedHttp.promise;
  await start(panel, second, 'Send second request', refresh);
  await host.untilStatus(second, 'failed');
  releaseHttp.resolve(Response.json({ error: { message: 'fixture secret and https://private.test/path' } }, { status: 429 }));
  await host.untilStatus(first, 'failed');
  const reopened = fixture(() => answer('retry completed'), { storage });
  await reopened.sessions.ready;
  assert.deepEqual(reopened.view(first).run.requestError, { kind: 'model-http', status: 429 });
  assert.deepEqual(reopened.view(second).run.requestError, { kind: 'refresh-failed' });
  assert.doesNotMatch(JSON.stringify(reopened.sessions.views()), /fixture secret|private\.test/);
  await start(reopened.panel(), first, 'Retry first request', http);
  assert.equal((await reopened.untilStatus(first, 'completed')).run.requestError, undefined);
});

test('a Run borrows subscription parameters without changing the selected ID, freezes them across a tool call, and gets fresh auth', { timeout: 10000 }, async () => {
  const working = Promise.withResolvers();
  const release = Promise.withResolvers();
  const selection = { provider: 'openai', id: 'fixture-new-model' };
  const reference = { provider: 'openai', id: 'fixture-known-model', api: 'openai-responses',
    baseUrl: 'https://unselected.example.test/v1', name: 'Fixture reference', reasoning: true, input: ['text'],
    contextWindow: 67000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsToolSearch: true, supportsMaxOutputTokens: true },
    headers: { Authorization: 'must-not-use-catalog-authorization' },
    samplingParams: { temperature: 0.5, top_p: 0.3, model: 'must-not-use-catalog-id', store: true, stream: false } };
  let online = [{ ...reference, thinkingLevelMap: { off: 'minimal' } }];
  let token = 'fixture-token-1';
  const host = fixture(body => {
    if (userTexts(body).includes('Next Run')) return answer('New parameters applied');
    if (toolResults(body).length) return answer('Tool finished');
    return toolCall('return await tools.list_pages()');
  }, {
    invoke() { working.resolve(); return release.promise; },
    subscriptionOptions(ref) {
      const option = { ...ref, name: 'New account model' };
      return { option, available: [option, reference], online, access: { getAccessToken: async () => token, assertCanRequest() {} } };
    },
  });
  const sessionId = await host.initialSession();
  const panel = host.panel();
  await start(panel, sessionId, 'First Run', selection);
  await working.promise;
  online = [{ ...reference, thinkingLevelMap: { off: 'low' } }];
  token = 'fixture-token-2';
  release.resolve({ status: 'ok', pages: [] });
  await host.untilStatus(sessionId, 'completed');
  await start(panel, sessionId, 'Next Run', selection);
  await host.untilStatus(sessionId, 'completed');
  assert.deepEqual(host.view(sessionId).model, selection);
  assert.deepEqual(host.requests.map(({ body }) => body.reasoning?.effort), ['minimal', 'minimal', 'low']);
  assert.deepEqual(host.requests.map(({ authorization }) => authorization),
    ['Bearer fixture-token-1', 'Bearer fixture-token-2', 'Bearer fixture-token-2']);
  for (const { url, body } of host.requests) {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(body.model, selection.id);
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(body.max_output_tokens, undefined);
    assert.equal(body.temperature, undefined);
    assert.equal(body.top_p, undefined);
    assert.deepEqual(body.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools.map(tool => tool.name)), ['codemode']);
  }
});

test('a saved screenshot replays as image content with a text-only receipt in a reopened Session', { timeout: 10000 }, async () => {
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/bXcAAAAASUVORK5CYII=';
  const storage = disk();
  const original = fixture(body => toolResults(body).length ? answer('Saw the image') :
    toolCall('return await tools.take_screenshot({pageId: "fixture"})'), {
    storage, invoke: async () => ({ status: 'ok', width: 1, height: 1, image: { type: 'image', mimeType: 'image/png', data } }),
  });
  const id = await original.initialSession();
  await start(original.panel(), id, 'Take a screenshot');
  await original.untilStatus(id, 'completed');
  const reopened = fixture(() => answer('Remembered the image'), { storage });
  await reopened.sessions.ready;
  await start(reopened.panel(), id, 'Review the screenshot');
  await reopened.untilStatus(id, 'completed');
  const text = JSON.stringify({ status: 'ok', width: 1, height: 1, imageIndex: 1 });
  for (const { body } of [original.requests.at(-1), reopened.requests[0]]) {
    assert.deepEqual(toolResults(body), [[{ type: 'input_text', text },
      { type: 'input_image', detail: 'auto', image_url: `data:image/png;base64,${data}` }]]);
  }
  assert.equal(visibleTools(reopened.view(id))[0].text, text);
  assert.equal(JSON.stringify(reopened.view(id)).includes(data), false);
});

test('a reconnect sees the same live Run; Pi sends Steering after tools and Follow-up at its idle boundary', { timeout: 10000 }, async () => {
  const working = Promise.withResolvers();
  const release = Promise.withResolvers();
  const savingQueue = Promise.withResolvers();
  const commitQueue = Promise.withResolvers();
  const writingHistory = Promise.withResolvers();
  const commitHistory = Promise.withResolvers();
  const storage = disk(async row => {
    if (row.queue.some(item => item.text === 'Steering input' && item.state === 'waiting')) {
      savingQueue.resolve();
      await commitQueue.promise;
    }
    if (row.history.some(item => item.message.content === 'Steering input')) {
      writingHistory.resolve();
      await commitHistory.promise;
    }
  });
  const host = fixture(body => {
    const users = userTexts(body);
    if (users[0] === 'Independent Run') return answer('Independent answer');
    if (!toolResults(body).length) return toolCall('return await tools.list_pages()');
    return answer(users.at(-1) === 'Follow-up input' ? 'Follow-up answer' : 'Steered answer');
  }, { storage, invoke(origin) { working.resolve(origin); return release.promise; } });
  const id = await host.initialSession();
  const firstPanel = host.panel();
  await start(firstPanel, id, 'Read pages');
  const runId = host.view(id).run.id;
  assert.deepEqual(await working.promise, { sessionId: id, windowId: originWindow });
  const enqueue = queue(firstPanel, id, runId, 'Steering input', 'steering');
  await savingQueue.promise;
  assert.deepEqual(host.view(id).queue, []);
  assert.equal(firstPanel.replies.some(reply => reply.id === 'id:Steering input'), false);
  commitQueue.resolve();
  await enqueue;
  assert.deepEqual(firstPanel.replies.at(-1), { kind: 'accepted', id: 'id:Steering input' });
  await queue(firstPanel, id, runId, 'Follow-up input', 'follow-up');
  await firstPanel.disconnect();
  const secondPanel = host.panel();
  const reattached = secondPanel.initial.find(item => item.id === id);
  assert.deepEqual(reattached.run, { id: runId, status: 'running' });
  assert.deepEqual(reattached.queue.map(item => item.text), ['Steering input', 'Follow-up input']);
  assert.equal(visibleTools(reattached)[0].status, 'started');
  await secondPanel.command(id, { kind: 'stop', runId: 'stale-run' });
  await start(secondPanel, id, 'Duplicate Run');
  assert.equal(secondPanel.replies.filter(reply => reply.kind === 'problem').length, 2);
  await secondPanel.command('independent', { kind: 'create-session' });
  await start(secondPanel, 'independent', 'Independent Run');
  await host.untilStatus('independent', 'completed');
  assert.equal(host.view(id).run.status, 'running');
  release.resolve('browser result');
  await writingHistory.promise;
  assert.deepEqual(host.view(id).queue.map(item => item.state), ['taken', 'waiting']);
  assert.equal(host.requests.length, 2);
  const crashCopy = disk();
  for (const row of await storage.load()) await crashCopy.save(row);
  const recovered = fixture(() => { throw new Error('Unexpected automatic resume'); }, { storage: crashCopy });
  await recovered.sessions.ready;
  assert.deepEqual(recovered.view(id).queue.map(item => item.state), ['review', 'review']);
  assert.deepEqual(recovered.view(id).history.filter(item => item.role === 'user').map(item => item.text), ['Read pages']);
  commitHistory.resolve();
  const complete = await host.untilStatus(id, 'completed');
  assert.deepEqual(host.requests.map(({ body }) => userTexts(body)), [
    ['Read pages'], ['Independent Run'], ['Read pages', 'Steering input'], ['Read pages', 'Steering input', 'Follow-up input'],
  ]);
  assert.deepEqual(toolResults(host.requests[2].body), ['browser result']);
  assert.deepEqual(complete.queue, []);
  assert.deepEqual(complete.history.filter(item => item.role === 'user').map(item => item.text),
    ['Read pages', 'Steering input', 'Follow-up input']);
});

test('Alt+Q hands waiting text to the requesting panel only; disconnect leaves review text until a confirmed handoff', { timeout: 10000 }, async () => {
  const release = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const host = fixture(() => { requested.resolve(); return release.promise; });
  const id = await host.initialSession();
  const first = host.panel();
  const owner = host.panel();
  await start(first, id, 'Outstanding model response');
  await requested.promise;
  const runId = host.view(id).run.id;
  await queue(first, id, runId, 'Bring back first', 'follow-up');
  await queue(owner, id, runId, 'Bring back second', 'steering');
  await owner.command(id, { kind: 'recall', runId });
  const handoff = owner.replies.find(reply => reply.kind === 'return');
  assert.deepEqual(handoff.messages.map(item => item.text), ['Bring back first', 'Bring back second']);
  assert.equal(first.replies.some(reply => reply.kind === 'return'), false);
  await first.command(id, { kind: 'confirm-return', returnId: handoff.returnId });
  assert.deepEqual(host.view(id).queue.map(item => item.state), ['returning', 'returning']);
  await owner.disconnect();
  assert.deepEqual(host.view(id).queue.map(item => item.state), ['review', 'review']);
  const reopened = host.panel();
  await reopened.command(id, { kind: 'return-to-draft', id: handoff.messages[0].id });
  const retry = reopened.replies.find(reply => reply.kind === 'return');
  await reopened.command(id, { kind: 'confirm-return', returnId: retry.returnId });
  assert.deepEqual(host.view(id).queue.map(({ state, text }) => [state, text]), [['review', 'Bring back second']]);
  assert.deepEqual(host.view(id).run, { id: runId, status: 'running' });
  release.resolve(answer('Done'));
  await host.untilStatus(id, 'completed');
  assert.equal(host.requests.length, 1);
});

test('a failed tool transaction or Offscreen loss retains the last complete tool/store pair, distinct intent and start, and review text', { timeout: 10000 }, async t => {
  globalThis.indexedDB = new IDBFactory();
  t.after(() => { delete globalThis.indexedDB; });
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (row) {
    const request = put.call(this, row);
    if (row.store.fixture === 'uncommitted') request.addEventListener('success', () => this.transaction.abort());
    return request;
  });
  const writing = Promise.withResolvers();
  const attemptCommit = Promise.withResolvers();
  const durable = sessionStore();
  const storage = { ...durable, async save(row) {
    if (row.store.fixture === 'uncommitted') {
      writing.resolve();
      await attemptCommit.promise;
    }
    await durable.save(row);
  } };
  const nextTools = Promise.withResolvers();
  let spawned = 0;
  const host = fixture(body => {
    if (!toolResults(body).length) return toolCall('store("fixture", "committed"); return "first result"', 'first');
    return nextTools.promise;
  }, { storage, spawn() { spawned++; return browserWorker(); } });
  const id = await host.initialSession();
  const panel = host.panel();
  await start(panel, id, 'Remember data');
  await waitFor(() => host.requests.length === 2);
  const oldRun = host.view(id).run.id;
  await queue(panel, id, oldRun, 'Keep this after loss', 'follow-up');
  await panel.command(id, { kind: 'recall', runId: oldRun });
  await queue(panel, id, oldRun, 'Waiting when lost', 'follow-up');
  nextTools.resolve(toolCalls([
    ['store("fixture", "uncommitted"); return "uncommitted result"', 'second'],
    ['return "never executed"', 'third'],
  ]));
  await writing.promise;
  assert.equal(spawned, 2);
  assert.deepEqual(visibleTools(host.view(id)).map(tool => tool.status), ['succeeded', 'started', 'intent']);

  // Simulate losing Offscreen at the transaction boundary, before its Run can record a terminal status.
  const recoveredStorage = disk();
  for (const row of await storage.load()) await recoveredStorage.save(row);
  attemptCommit.resolve();
  const failed = await host.untilStatus(id, 'failed');
  assert.deepEqual(visibleTools(failed).map(tool => tool.status), ['succeeded', 'unknown', 'not-executed']);
  assert.equal((await durable.load())[0].store.fixture, 'committed');
  assert.equal(host.requests.length, 2);
  assert.equal(spawned, 2);

  const restored = fixture(body => toolResults(body).length === 3 ? toolCall('return load("fixture")', 'probe') : answer('Recovered'),
    { storage: recoveredStorage });
  await restored.sessions.ready;
  const restoredPanel = restored.panel();
  const recovered = restoredPanel.initial.find(item => item.id === id);
  assert.deepEqual(recovered.run, { id: oldRun, status: 'interrupted' });
  assert.deepEqual(visibleTools(recovered).map(tool => tool.status), ['succeeded', 'unknown', 'not-executed']);
  assert.deepEqual(recovered.queue.map(({ text, state }) => [text, state]),
    [['Keep this after loss', 'review'], ['Waiting when lost', 'review']]);
  assert.equal(restored.requests.length, 0);
  await start(restoredPanel, id, 'Read saved data');
  const complete = await restored.untilStatus(id, 'completed');
  assert.notEqual(complete.run.id, oldRun);
  assert.deepEqual(visibleTools(complete).map(({ status, text }) => [status, text]),
    [['succeeded', 'first result'], ['unknown', undefined], ['not-executed', undefined], ['succeeded', 'committed']]);
  assert.match(toolResults(restored.requests[0].body)[1], /Result unknown/);
  assert.match(toolResults(restored.requests[0].body)[2], /not executed/);
  assert.deepEqual(userTexts(restored.requests[0].body), ['Remember data', 'Read saved data']);
});

test('a late Worker success after explicit Stop cannot commit or trigger a request; the other Provider continues', { timeout: 10000 }, async () => {
  const readyToDeliver = Promise.withResolvers();
  const otherRequested = Promise.withResolvers();
  const otherResponse = Promise.withResolvers();
  const newRunStarted = Promise.withResolvers();
  let spawnCount = 0;
  const host = fixture((body, ref) => {
    if (ref.provider === 'other') { otherRequested.resolve(); return otherResponse.promise; }
    if (userTexts(body).at(-1) === 'Check after stop') {
      newRunStarted.resolve(body);
      return toolResults(body).length > 1 ? answer('checked') : toolCall('return load("late") ?? "empty after stop"', 'probe');
    }
    return toolCall('store("late", true); return "late Worker success"', 'late');
  }, { spawn() {
    const worker = browserWorker();
    if (++spawnCount > 1) return worker;
    const port = { postMessage: message => worker.postMessage(message), terminate: () => worker.terminate() };
    worker.onmessage = event => {
      if (event.data.type === 'done') readyToDeliver.resolve(() => port.onmessage(event));
      else port.onmessage(event);
    };
    worker.onerror = error => port.onerror(error);
    return port;
  } });
  const id = await host.initialSession();
  const panel = host.panel();
  await start(panel, id, 'Wait on Worker');
  const late = await readyToDeliver.promise;
  await queue(panel, id, host.view(id).run.id, 'Review after stop', 'steering');
  await panel.command('different-provider', { kind: 'create-session' });
  await start(panel, 'different-provider', 'Other provider', { ...model, provider: 'other' });
  await otherRequested.promise;
  await panel.command(id, { kind: 'stop', runId: host.view(id).run.id });
  late();
  const stopped = await host.untilStatus(id, 'stopped');
  assert.deepEqual(stopped.queue.map(item => item.state), ['review']);
  assert.deepEqual(visibleTools(stopped).map(item => item.status), ['unknown']);
  assert.deepEqual(host.requests.map(request => request.ref.provider), ['openai', 'other']);
  assert.equal(host.view('different-provider').run.status, 'running');
  otherResponse.resolve(answer('other complete'));
  await host.untilStatus('different-provider', 'completed');
  await start(panel, id, 'Check after stop');
  assert.deepEqual(userTexts(await newRunStarted.promise), ['Wait on Worker', 'Check after stop']);
  const complete = await host.untilStatus(id, 'completed');
  assert.equal(visibleTools(complete).at(-1).text, 'empty after stop');
});

test('sign-out lets the current model and tools settle, then stops only the next subscription request', { timeout: 10000 }, async t => {
  globalThis.indexedDB = new IDBFactory();
  t.after(() => { delete globalThis.indexedDB; });
  await credentialStore().save({ accountId: 'fixture-account', clientId: 'fixture-client', access: 'fixture-access',
    expiresAt: Number.MAX_SAFE_INTEGER, scope: ['chatgpt.tokens.use.direct'] });
  const subscription = createSubscription({ async open() { assert.fail('Unexpected authorization'); }, async close() {},
    async closeOrphan() { assert.fail('Unexpected authorization recovery'); } }, () => {});
  await subscription.restore();
  const storage = disk();
  const working = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  const finishModel = Promise.withResolvers();
  const finishOther = Promise.withResolvers();
  const host = fixture((body, ref) => {
    if (ref.provider === 'other') return finishOther.promise;
    if (userTexts(body)[0] === 'Finish current model') return finishModel.promise;
    return toolCalls([
      ['const result = await tools.list_pages(); store("after-exit", result); return result', 'first'],
      ['return `Saved: ${load("after-exit")}`', 'second'],
    ]);
  }, { storage, subscriptionOptions: ref => ref.provider === model.provider ? { access: subscription.runAccess() } : undefined,
    invoke(_origin, _name, _args, signal) { working.resolve(signal); return releaseTool.promise; } });
  const id = await host.initialSession();
  const panel = host.panel();
  await start(panel, id, 'Complete current tools');
  const toolSignal = await working.promise;
  const runId = host.view(id).run.id;
  await queue(panel, id, runId, 'Steering after the tool', 'steering');
  await queue(panel, id, runId, 'Keep follow-up', 'follow-up');
  await panel.command('natural', { kind: 'create-session' });
  await start(panel, 'natural', 'Finish current model');
  await panel.command('other', { kind: 'create-session' });
  await start(panel, 'other', 'Other provider', { ...model, provider: 'other' });
  await waitFor(() => host.requests.length === 3);

  await subscription.signOut();
  assert.equal(subscription.view().status, 'signed-out');
  assert.equal(toolSignal.aborted, false);
  assert.equal(host.view(id).run.status, 'running');
  assert.equal(visibleTools(host.view(id))[0].status, 'started');
  releaseTool.resolve('browser result');
  finishModel.resolve(answer('natural completion'));
  const stopped = await host.untilStatus(id, 'stopped');
  assert.deepEqual(visibleTools(stopped).map(({ status, text }) => [status, text]),
    [['succeeded', 'browser result'], ['succeeded', 'Saved: browser result']]);
  const saved = (await storage.load()).find(row => row.id === id);
  assert.equal(saved.store['after-exit'], 'browser result');
  assert.deepEqual(stopped.history.filter(item => item.role === 'user').map(item => item.text),
    ['Complete current tools', 'Steering after the tool']);
  assert.deepEqual(stopped.queue.map(({ state, text }) => [state, text]), [['review', 'Keep follow-up']]);
  assert.equal((await host.untilStatus('natural', 'completed')).history.at(-1).text, 'natural completion');
  assert.equal(host.view('other').run.status, 'running');
  finishOther.resolve(answer('other complete'));
  await host.untilStatus('other', 'completed');
  assert.equal(host.requests.length, 3);
});
