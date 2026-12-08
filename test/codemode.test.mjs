import assert from 'node:assert/strict';
import test from 'node:test';
import { executeCode } from '../src/codemode.ts';
import { browserWorker } from './support/browser-worker.mjs';

test('Code Mode cancels a pending browser tool at the 300-second call deadline', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const finished = executeCode('return await tools.list_pages();', controller.signal, (_name, _args, signal) => {
    started.resolve(signal);
    return pending.promise;
  }, { spawn: browserWorker });
  const toolSignal = await started.promise;
  t.mock.timers.tick(299_999);
  assert.equal(toolSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(toolSignal.aborted, true);
  const outcome = await finished;
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /timed out after 300000 ms/);
  assert.match(outcome.text, /pending browser action may already have taken effect/);
  pending.resolve({ status: 'ok', pages: [] });
});

test('Code Mode interrupts a CPU-bound script without waiting for the wall deadline', { timeout: 10000 }, async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const outcome = await executeCode('for (;;) {}', controller.signal, async () => {}, { spawn: browserWorker });
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /exceeded its interrupt budget/);
});
