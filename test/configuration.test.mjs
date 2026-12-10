import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyConfiguration, exportConfiguration, updateConfiguration } from '../src/providers/configuration.ts';

const work = 'e45fe176-2232-4d85-a8a7-d282364d3fb0';
const importProviders = (configuration, providers) => updateConfiguration(configuration, {
  kind: 'import', json: JSON.stringify({ schemaVersion: 1, providers }),
});

test('sharing omits the Key and a backup restores it', () => {
  const { configuration } = importProviders(emptyConfiguration(), {
    [work]: { baseUrl: 'https://example.test/v1', apiKey: 'test-key', models: [{ id: 'a' }] },
  });
  const restore = json => updateConfiguration(emptyConfiguration(), { kind: 'import', json }).configuration.providers[work];
  const shared = exportConfiguration(configuration);
  assert.ok(!shared.includes('test-key'));
  assert.deepEqual(restore(shared).models, [{ id: 'a' }]);
  assert.equal(restore(exportConfiguration(configuration, true)).apiKey, 'test-key');
});

test('partial import preserves unmentioned models and reports invalid values', () => {
  const { configuration } = importProviders(emptyConfiguration(), {
    [work]: { baseUrl: 'https://example.test/v1', models: [{ id: 'a', maxTokens: 100 }, { id: 'b' }] },
  });
  const result = importProviders(configuration, { [work]: { models: [{ id: 'a', name: 'A', maxTokens: 0 }] } });
  assert.deepEqual(result.configuration.providers[work].models, [{ id: 'a', name: 'A', maxTokens: 100 }, { id: 'b' }]);
  assert.deepEqual(result.issues, [{ path: `providers.${work}.models.0.maxTokens`, reason: 'invalid' }]);
});

test('an imported address change does not carry the old Key to the new address', () => {
  const { configuration } = importProviders(emptyConfiguration(), {
    [work]: { baseUrl: 'https://old.example.test/v1', apiKey: 'old-key' },
  });
  const result = importProviders(configuration, { [work]: { baseUrl: 'https://new.example.test/v1' } });
  assert.equal(result.configuration.providers[work].baseUrl, 'https://new.example.test/v1');
  assert.equal(result.configuration.providers[work].apiKey, undefined);
});

test('an address edit preserves the saved Key unless the edit explicitly clears it', () => {
  const { configuration } = importProviders(emptyConfiguration(), {
    [work]: { baseUrl: 'https://old.example.test/v1', apiKey: 'saved-key' },
  });
  const edit = { kind: 'save-provider', id: work, provider: { baseUrl: 'https://new.example.test/v1', models: [] } };
  assert.equal(updateConfiguration(configuration, edit).configuration.providers[work].apiKey, 'saved-key');
  assert.equal(updateConfiguration(configuration, { ...edit, provider: { ...edit.provider, apiKey: '' } })
    .configuration.providers[work].apiKey, undefined);
});

test('saving a stale edit cannot recreate a deleted Provider', () => {
  const provider = { baseUrl: 'https://example.test/v1', models: [{ id: 'a' }] };
  const { configuration } = importProviders(emptyConfiguration(), { [work]: provider });
  const deleted = updateConfiguration(configuration, { kind: 'delete-provider', id: work });
  const stale = updateConfiguration(deleted.configuration, { kind: 'save-provider', id: work, provider });
  assert.equal(stale.configuration, undefined);
  assert.deepEqual(stale.issues, [{ path: 'provider', reason: 'invalid' }]);
});

test('invalid JSON and unsupported export versions are rejected', () => {
  for (const [json, reason] of [['{', 'syntax'], ['{"schemaVersion":2,"providers":{}}', 'version']]) {
    const result = updateConfiguration(emptyConfiguration(), { kind: 'import', json });
    assert.equal(result.fileError, reason);
    assert.equal(result.configuration, undefined);
  }
});
