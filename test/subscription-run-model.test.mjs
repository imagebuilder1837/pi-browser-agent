import assert from 'node:assert/strict';
import test from 'node:test';
import { subscriptionModelResolver } from '../src/subscription-run-model.ts';

test('subscription estimates use an available model and keep the selected model identity', () => {
  const known = { id: 'known', name: 'Known' };
  const selected = { id: 'selected', name: 'Selected' };
  const entry = { ...known, provider: 'openai', api: 'openai-responses', contextWindow: 60000, maxTokens: 9000 };
  const resolve = subscriptionModelResolver([known, selected], [
    entry, { ...entry, id: 'unavailable', contextWindow: 2900 },
  ]);

  assert.equal(resolve(known).estimated, false);
  const estimate = resolve(selected, { maxTokens: 4000 });
  assert.equal(estimate.estimated, true);
  assert.equal(estimate.model.id, selected.id);
  assert.equal(estimate.model.contextWindow, 60000);
  assert.equal(estimate.model.maxTokens, 4000);
});
