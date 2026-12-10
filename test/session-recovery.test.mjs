import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createSessions } from '../src/session/sessions.ts';

const model = { api: 'openai-responses', provider: 'custom', id: 'model' };
const toolCall = (id) => ({ type: 'toolCall', id, name: 'codemode', arguments: { code: id } });
const success = (code) => ({ ok: true, text: code, calls: [], durationMs: 0, storeWrites: { set: { [code]: true }, delete: [] } });

function open(initial, exchanges, executeCode) {
  let committed = initial;
  const completed = Promise.withResolvers();
  const sessions = createSessions({
    store: {
      load: async () => initial ? [initial] : [],
      save: async next => { committed = structuredClone(next); },
    },
    changed() {
      if (sessions.views()[0].run?.status === 'completed') completed.resolve();
    },
    resolveModel: () => ({ model, stream: (_, { messages }) => {
      const reply = exchanges.shift()(messages);
      const stream = createAssistantMessageEventStream();
      stream.end({ ...reply, role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() });
      return stream;
    } }),
    executeCode,
  });
  return { sessions, completed: completed.promise, snapshot: () => structuredClone(committed) };
}

test('a restarted Session reuses committed tool replies and store, and accounts for unsettled calls', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = open(undefined, [
    () => ({ content: ['first', 'second', 'third'].map(toolCall), stopReason: 'toolUse' }),
    () => ({ content: [], stopReason: 'stop' }),
  ], async (_, code) => {
    if (code === 'second') { entered.resolve(); await resume.promise; }
    return success(code);
  });
  const replies = [];
  const panel = { send: reply => replies.push(reply), connected: () => true };
  await original.sessions.ready;
  const sessionId = original.sessions.views()[0].id;
  const submit = (sessions, id) => sessions.command({
    kind: 'run', sessionId, id, model, windowId: 1, text: id,
  }, panel);
  await submit(original.sessions, 'prompt');
  await entered.promise;
  const interrupted = original.snapshot();
  resume.resolve();
  await original.completed;

  let priorResults;
  let priorStore;
  const reopened = open(interrupted, [
    messages => {
      priorResults = messages.filter(message => message.role === 'toolResult');
      return { content: [toolCall('after')], stopReason: 'toolUse' };
    },
    () => ({ content: [], stopReason: 'stop' }),
  ], async (_, code, _signal, store) => {
    priorStore = store;
    return success(code);
  });
  await reopened.sessions.ready;
  assert.equal(reopened.sessions.views()[0].run.status, 'interrupted');
  assert.deepEqual(reopened.sessions.views()[0].history[1].tools.map(tool => tool.status), ['succeeded', 'unknown', 'not-executed']);
  await submit(reopened.sessions, 'prompt');
  assert.deepEqual(replies.at(-1), { kind: 'accepted', id: 'prompt' });
  assert.equal(reopened.sessions.views()[0].run.status, 'interrupted');

  await submit(reopened.sessions, 'next');
  await reopened.completed;
  assert.deepEqual(priorStore, { first: true });
  assert.deepEqual(priorResults.map(({ toolCallId, isError, content }) => [toolCallId, isError, content[0].text]), [
    ['first', false, 'first'], ['second', true, 'Result unknown; the tool began, but no result was saved.'], ['third', true, 'Tool not executed.'],
  ]);
});
