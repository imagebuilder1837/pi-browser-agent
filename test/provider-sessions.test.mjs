import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { emptyConfiguration } from '../src/providers/configuration.ts';
import { createProviderSessions } from '../src/session/provider-sessions.ts';

const provider = { api: 'openai-responses', baseUrl: 'https://example.test', models: [{ id: 'model' }] };
const ref = provider => ({ provider, id: 'model' });
const testSession = id => ({ id, model: ref('old'), history: [], queue: [], store: {} });
const rename = { kind: 'save-provider', previousId: 'old', id: 'new', provider };
const reuse = { kind: 'save-provider', id: 'old', provider };
const select = (sessionId, provider, providerRevision) =>
  ({ kind: 'select-model', sessionId, model: ref(provider), providerRevision });
const run = (sessionId, id, provider, providerRevision) =>
  ({ kind: 'run', sessionId, id, model: ref(provider), providerRevision, windowId: 1, text: 'Hello' });

function setup() {
  let saved = { ...emptyConfiguration(), providers: { old: provider } };
  const rows = new Map(['a', 'b'].map(id => [id, testSession(id)]));
  const replies = [];
  const panel = { connected: () => true, send: reply => replies.push(reply) };
  const disk = {
    configuration: { read: async () => structuredClone(saved), save: async next => { saved = structuredClone(next); } },
    sessions: {
      load: async () => structuredClone([...rows.values()]),
      save: async row => { rows.set(row.id, structuredClone(row)); },
    },
  };
  const open = (options = {}) => createProviderSessions(disk.configuration, {
    store: disk.sessions, changed() {}, resolveModel() {}, ...options,
  });
  return { disk, rows, panel, replies, open };
}

test('a renamed ID can be reused without retargeting stale commands or an active Run', async () => {
  const { open, panel, replies, rows } = setup();
  const started = Promise.withResolvers();
  const completed = Promise.withResolvers();
  const stream = createAssistantMessageEventStream();
  const runtime = open({
    resolveModel: ({ provider, id }) => ({
      model: { provider, id },
      stream: model => { started.resolve(model.provider); return stream; },
    }),
    changed() { if (rows.get('a').run?.status === 'completed') completed.resolve(); },
  });
  await runtime.ready;
  const before = runtime.providerRevision();
  await runtime.command(run('a', 'active', 'old', before), panel);
  assert.equal(await started.promise, 'old');
  await runtime.changeConfiguration(rename);
  await runtime.changeConfiguration(reuse);

  await runtime.command(select('b', 'old', before), panel);
  await runtime.command(run('b', 'stale', 'old', before), panel);
  assert.deepEqual(replies.slice(-2).map(reply => reply.reason), ['command-rejected', 'command-rejected']);
  assert.equal(rows.get('b').model.provider, 'new');
  await runtime.command(select('b', 'old', runtime.providerRevision()), panel);
  assert.equal(rows.get('b').model.provider, 'old');
  await runtime.command(select('b', 'openai', before), panel);
  assert.equal(rows.get('b').model.provider, 'openai');

  stream.end({ role: 'assistant', content: [], provider: 'old', model: 'model', stopReason: 'stop', timestamp: Date.now() });
  await completed.promise;
  assert.equal(rows.get('a').model.provider, 'new');
});

test('an incomplete rewrite survives restart and is retried before old ID reuse', async () => {
  const { disk, rows, open } = setup();
  const save = disk.sessions.save;
  disk.sessions.save = async row => {
    if (row.id === 'b') throw new Error('disk full');
    await save(row);
  };
  const running = open();
  await running.ready;
  await assert.rejects(running.changeConfiguration(rename));
  assert.equal(rows.get('a').model.provider, 'new');
  assert.equal(rows.get('b').model.provider, 'old');
  await assert.rejects(running.changeConfiguration(reuse));
  assert.equal((await disk.configuration.read()).providers.old, undefined);

  disk.sessions.save = save;
  const restarted = open();
  await restarted.ready;
  await restarted.changeConfiguration(reuse);
  assert.equal(rows.get('a').model.provider, 'new');
  assert.equal(rows.get('b').model.provider, 'new');
  assert.ok((await restarted.readConfiguration()).providers.old);
  assert.equal((await disk.configuration.read()).pendingRename, undefined);
});
