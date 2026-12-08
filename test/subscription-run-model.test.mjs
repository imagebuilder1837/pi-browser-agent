import assert from 'node:assert/strict';
import test from 'node:test';
import { subscriptionModelResolver } from '../src/subscription-run-model.ts';

const option = id => ({ id, name: `Listed ${id}` });
const exact = option('gpt-4.1');
const otherBundled = option('gpt-4.1-mini');
const unknown = option('fixture-unknown');
const otherApi = option('fixture-other-api');
const unavailable = option('fixture-unlisted');
const onlineEntry = { ...exact, name: 'Catalog name', provider: 'openai', api: 'openai-responses',
  baseUrl: 'https://unselected.example.test/v1', contextWindow: 60000, maxTokens: 9000, reasoning: true,
  input: ['text', 'image'], cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  compat: { supportsStrictMode: false }, inputLimits: { images: { maxPerRequest: 12, resize: { maxWidth: 300, maxHeight: 400 } } } };

test('subscription parameters replace whole Pi entries, estimate in Pi order, and apply only the selected model overrides', () => {
  const online = [onlineEntry, { ...onlineEntry, id: otherApi.id, api: 'openai-completions', contextWindow: 1700 },
    { ...onlineEntry, id: unavailable.id, contextWindow: 2900 }];
  const available = [otherApi, otherBundled, unknown, exact];
  const resolve = subscriptionModelResolver(available, online);
  const precise = resolve(exact);
  assert.equal(precise.estimated, false);
  assert.equal(precise.model.name, exact.name);
  assert.equal(precise.model.contextWindow, 60000);
  assert.equal(precise.model.inputLimits.maxRequestBytes, undefined); // Bundled-only field is discarded.
  assert.equal(precise.model.compat.supportsStrictMode, false);

  const borrowed = resolve(unknown);
  assert.equal(borrowed.estimated, true);
  assert.equal(borrowed.model.contextWindow, resolve(otherBundled).model.contextWindow);
  assert.notEqual(borrowed.model.contextWindow, precise.model.contextWindow);

  const overridden = subscriptionModelResolver([otherApi, unknown, exact], online)(unknown, {
    name: 'My estimate', input: ['text'], contextWindow: 93000, cost: { output: 5 },
    compat: { supportsDeveloperRole: false, supportsToolSearch: true, supportsMaxOutputTokens: true },
    inputLimits: { images: { resize: { maxHeight: 256 } } },
  });
  const { model } = overridden;
  assert.equal(overridden.estimated, true);
  assert.deepEqual([model.id, model.provider, model.api, model.baseUrl, model.name],
    [unknown.id, 'openai', 'openai-responses', 'https://api.openai.com/v1', 'My estimate']);
  assert.deepEqual([model.input, model.contextWindow, model.maxTokens, model.cost],
    [['text'], 93000, 9000, { input: 1, output: 5, cacheRead: 3, cacheWrite: 4 }]);
  assert.deepEqual(model.inputLimits.images, { maxPerRequest: 12, resize: { maxWidth: 300, maxHeight: 256 } });
  assert.deepEqual([model.compat.supportsStrictMode, model.compat.supportsDeveloperRole,
    model.compat.supportsToolSearch, model.compat.supportsMaxOutputTokens], [false, false, false, false]);

  const defaults = subscriptionModelResolver([otherApi, unknown], online)(unknown);
  assert.equal(defaults.estimated, true);
  assert.deepEqual([defaults.model.input, defaults.model.contextWindow, defaults.model.maxTokens, defaults.model.reasoning],
    [['text'], 128000, 16384, false]);
});
