import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createPanelController } from '../src/ui/panel-controller.ts';

const snapshot = (queue = [], history = []) => ({
  kind: 'snapshot', sessions: [{ id: 'a', queue, history }], providerRevision: 3,
});
const model = { provider: 'local', id: 'model' };
const returnMessage = { kind: 'return', sessionId: 'a', returnId: 'return', messages: [{ id: 'sent', text: 'Returned' }] };

function setup() {
  let saved = { selected: 'a', drafts: { a: 'abc' }, returning: [] };
  const sent = [];
  let disconnected = 0;
  let problem;
  let persist = async () => {};
  const open = async (next = snapshot()) => {
    const draft = createPanelController({
      load: async () => structuredClone(saved),
      async save(state) { await persist(state); saved = state; },
      changed() {},
      problem: reason => { problem = reason; },
    });
    await draft.restore();
    draft.connected({ send: command => sent.push(command), disconnect: () => { disconnected++; draft.receive(); } });
    draft.receive(next);
    return draft;
  };
  return { open, sent, disconnected: () => disconnected, problem: () => problem, block: save => { persist = save; } };
}

test('submission waits for storage and acceptance removes only untouched spans', async () => {
  const { open, sent, block } = setup();
  const draft = await open();
  const write = Promise.withResolvers();
  block(state => state.submission && write.promise);
  draft.submit('abc', model, 1, 'steering');
  draft.edit('a新c', 'insertText', [1, 2]);
  await flush();
  assert.deepEqual(sent, []);

  write.resolve();
  await flush();
  assert.equal(sent[0].text, 'abc');
  assert.equal(sent[0].providerRevision, 3);
  draft.receive({ kind: 'accepted', id: sent[0].id });
  assert.equal(draft.view().draft.text, '新');
  await flush();
  assert.equal((await open()).view().draft.text, '新');
});

test('reopen reconciles a submission with its committed history', async () => {
  const { open, sent } = setup();
  const draft = await open();
  draft.submit('abc', model, 1, 'steering');
  await flush();
  draft.edit('abc新', 'insertText', [3, 3]);
  await flush();
  draft.receive();
  const reopened = await open(snapshot([], [{ role: 'user', id: sent[0].id }]));
  assert.deepEqual(reopened.view().draft, { text: '新', readOnly: false });
});

test('return confirmation waits for storage and reconnect reconciles it against the queue', async () => {
  for (const committed of [true, false]) {
    const { open, sent, block } = setup();
    const draft = await open();
    const write = Promise.withResolvers();
    block(() => write.promise);
    draft.receive(returnMessage);
    assert.deepEqual(draft.view().draft, { text: 'abc\nReturned', readOnly: true });
    await flush();
    assert.deepEqual(sent, []);

    write.resolve();
    await flush();
    assert.equal(sent[0].kind, 'confirm-return');
    draft.receive();
    const reopened = await open(snapshot(committed ? [] : [{ id: 'sent', state: 'review' }]));
    assert.deepEqual(reopened.view().draft, { text: committed ? 'abc\nReturned' : 'abc', readOnly: false });
  }
});

test('a failed submission write restores editing; a failed return write disconnects without confirming', async () => {
  const { open, sent, block, problem, disconnected } = setup();
  const draft = await open();
  block(async () => { throw new Error('disk full'); });
  draft.submit('abc', model, 1, 'steering');
  assert.equal(draft.view().canWrite, false);
  await flush();
  assert.equal(draft.view().canWrite, true);
  assert.equal(draft.view().draft.text, 'abc');
  assert.equal(problem(), 'session-storage-failed');
  draft.receive(returnMessage);
  await flush();
  assert.equal(disconnected(), 1);
  assert.deepEqual(sent, []);
});
