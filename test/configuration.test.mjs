import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyConfiguration, exportConfiguration, updateConfiguration } from '../src/configuration.ts';

const versioned = fields => JSON.stringify({ schemaVersion: 1, ...fields });
const importFile = (configuration, fields) => updateConfiguration(configuration, { kind: 'import', json: versioned(fields) });

const address = 'https://example.test/v1';
const models = [{ id: 'a', name: 'A', input: ['text', 'image'], cost: { input: 1, output: 4 } }, { id: 'b' }];
const file = { settings: { swapSteeringAndFollowUp: true }, providers: {
  openai: { modelOverrides: { subscriptionModel: { contextWindow: 20000 } } },
  work: { baseUrl: address, apiKey: 'fixture-only-key', models },
} };

test('configuration export defaults to sharing and only the explicit backup carries custom Keys', () => {
  const configuration = importFile(emptyConfiguration(), file).configuration;
  const explicit = exportConfiguration(configuration, true);
  const shared = exportConfiguration(configuration);
  const { apiKey, ...work } = configuration.providers.work;
  assert.deepEqual(updateConfiguration(emptyConfiguration(), { kind: 'import', json: shared }).configuration,
    { ...configuration, providers: { openai: file.providers.openai, work } });
  assert.deepEqual(updateConfiguration(emptyConfiguration(), { kind: 'import', json: explicit }).configuration, configuration);
  assert.ok(!shared.includes(apiKey));
});

test('configuration import merges valid fields and models and reports skipped entries together', () => {
  const starting = importFile(emptyConfiguration(), file).configuration;
  const emptyList = importFile(starting, { providers: { work: { models: [] } } }).configuration;
  const next = importFile(emptyList, { settings: { swapSteeringAndFollowUp: 'invalid' }, providers: {
    openai: { apiKey: 'ignored-subscription-key', modelOverrides: { subscriptionModel: { reasoning: true } } },
    work: { name: 'Work API', baseUrl: 'not a URL', apiKey: 'ignored-custom-key', models: [
      { id: 'a', name: 'Renamed A', input: ['text'], maxTokens: 0, cost: { input: 'bad', cacheRead: 0.4 } },
      { id: 'c', name: 'C' }, { name: 'Missing ID' },
    ] },
  } });
  assert.deepEqual(next.issues, [
    { path: 'settings.swapSteeringAndFollowUp', reason: 'invalid' },
    { path: 'providers.openai.apiKey', reason: 'unsupported' },
    { path: 'providers.work.baseUrl', reason: 'invalid' },
    { path: 'providers.work.apiKey', reason: 'missingAddress' },
    { path: 'providers.work.models.0.maxTokens', reason: 'invalid' },
    { path: 'providers.work.models.0.cost.input', reason: 'invalid' },
    { path: 'providers.work.models.2.id', reason: 'invalid' },
  ]);
  const { settings, providers } = next.configuration;
  assert.deepEqual(settings, file.settings);
  assert.deepEqual(providers.openai.modelOverrides.subscriptionModel, { contextWindow: 20000, reasoning: true });
  assert.equal(providers.work.name, 'Work API');
  assert.deepEqual(providers.work.models, [
    { id: 'a', name: 'Renamed A', input: ['text'], cost: { input: 1, output: 4, cacheRead: 0.4 } },
    { id: 'b' }, { id: 'c', name: 'C' },
  ]);
});

test('manual address change keeps the saved Key and an earlier export still imports under its old Provider ID', () => {
  const starting = importFile(emptyConfiguration(), file).configuration;
  const oldFile = exportConfiguration(starting);
  const changed = updateConfiguration(starting, { kind: 'save-provider', previousId: 'work', id: 'renamed',
    provider: { baseUrl: 'http://localhost:9123/v1/', models } });
  assert.equal(changed.addressChanged, true);
  const reimport = updateConfiguration(changed.configuration, { kind: 'import', json: oldFile }).configuration;
  assert.deepEqual(Object.fromEntries(Object.entries(reimport.providers).map(([id, provider]) => [id, [provider.baseUrl, provider.apiKey]])), {
    openai: [undefined, undefined], renamed: ['http://localhost:9123/v1', 'fixture-only-key'], work: [address, undefined],
  });
});

test('an address edit that omits the Key keeps the concurrent rotation, but an explicit clear wins', () => {
  const initial = importFile(emptyConfiguration(), file).configuration;
  const { apiKey: _loadedKey, ...form } = initial.providers.work;
  const rotated = updateConfiguration(initial, { kind: 'save-provider', previousId: 'work', id: 'work',
    provider: { ...form, apiKey: 'rotated-fixture-key' } }).configuration;
  const edit = { kind: 'save-provider', previousId: 'work', id: 'work', provider: { ...form, baseUrl: 'https://moved.test/v1' } };
  const saved = updateConfiguration(rotated, edit);
  assert.equal(saved.addressChanged, true);
  assert.equal(saved.configuration.providers.work.apiKey, 'rotated-fixture-key');
  const cleared = updateConfiguration(rotated, { ...edit, provider: { ...edit.provider, apiKey: '' } });
  assert.equal(cleared.configuration.providers.work.apiKey, undefined);
});

test('invalid JSON and unsupported versions are file-level errors', () => {
  for (const [json, reason] of [['{', 'syntax'], ['{"schemaVersion":2,"providers":{}}', 'version']]) {
    const result = updateConfiguration(emptyConfiguration(), { kind: 'import', json });
    assert.equal(result.fileError, reason);
    assert.equal(result.configuration, undefined);
  }
});
