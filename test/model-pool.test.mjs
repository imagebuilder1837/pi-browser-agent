import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyConfiguration } from '../src/providers/configuration.ts';
import { createModelPool } from '../src/providers/model-pool.ts';

test('Model Pool choices and Run parameters agree and only account models are available', () => {
  let models = [{ id: 'known', name: 'Known' }, { id: 'estimate', name: 'Estimate' }];
  const online = { id: 'known', name: 'Catalog name', provider: 'openai', api: 'openai-responses',
    contextWindow: 60_000, maxTokens: 9_000 };
  let config = { ...emptyConfiguration(), providers: {
    openai: { modelOverrides: { estimate: { name: 'Override', maxTokens: 4_000 } } },
    local: { api: 'openai-completions', baseUrl: 'https://example.test/v1', models: [{ id: 'estimate', contextWindow: 12_000 }] },
  } };
  let runAccesses = 0;
  const pool = createModelPool(() => config, {
    view: () => ({ models }),
    parameterModels: () => [online, { ...online, id: 'catalog-only' }],
    runAccess: () => { runAccesses++; return {}; },
  });

  const choices = pool.choices();
  assert.equal(runAccesses, 0);
  assert.deepEqual(choices.map(({ provider, id, name, contextWindow, maxTokens, estimated }) =>
    [provider, id, name, contextWindow, maxTokens, estimated]), [
    ['openai', 'known', 'Known', 60_000, 9_000, false],
    ['openai', 'estimate', 'Override', 60_000, 4_000, true],
    ['local', 'estimate', 'estimate', 12_000, 16_384, undefined],
  ]);
  for (const ref of choices) {
    const { model } = pool.resolveRunModel(ref);
    for (const field of ['provider', 'id', 'name', 'contextWindow', 'maxTokens']) assert.equal(model[field], ref[field]);
  }
  assert.equal(runAccesses, 2);
  assert.equal(pool.resolveRunModel({ provider: 'openai', id: 'catalog-only' }), undefined);

  const frozen = pool.resolveRunModel({ provider: 'openai', id: 'estimate' });
  config = emptyConfiguration();
  assert.notEqual(pool.resolveRunModel({ provider: 'openai', id: 'estimate' }).model.maxTokens, frozen.model.maxTokens);
  assert.equal(frozen.model.maxTokens, 4_000);
  assert.equal(pool.resolveRunModel({ provider: 'local', id: 'estimate' }), undefined);
  models = [];
  assert.deepEqual(pool.choices(), []);
  assert.equal(pool.resolveRunModel({ provider: 'openai', id: 'known' }), undefined);
});
