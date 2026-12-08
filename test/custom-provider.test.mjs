import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { emptyConfiguration, updateConfiguration } from '../src/configuration.ts';
import { customProviderRequest } from '../src/custom-provider.ts';
import { answer } from './support/pi-responses.mjs';

const oldAddress = 'https://old.example.test/v1';
const newAddress = 'http://new.example.test/v1';
const modelId = 'example/shared';
const importProviders = (configuration, providers) => updateConfiguration(configuration, {
  kind: 'import', json: JSON.stringify({ schemaVersion: 1, providers }),
}).configuration;

function chatAnswer(text) {
  const chunk = { id: 'chat_fixture', object: 'chat.completion.chunk', created: 1, model: modelId,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
}

test('custom Provider imports send the selected model and only its address-bound Key to the selected protocol', async () => {
  const starting = importProviders(emptyConfiguration(), {
    work: { baseUrl: oldAddress, apiKey: 'test-work-key', models: [{ id: modelId, maxTokens: 31 }] },
    other: { baseUrl: oldAddress, apiKey: 'test-other-key', models: [{ id: modelId, maxTokens: 29 }] },
  });
  const routes = [
    { provider: 'work', patch: { baseUrl: `${oldAddress}/` }, url: `${oldAddress}/responses`, key: 'test-work-key', max: 31 },
    { provider: 'other', patch: { baseUrl: oldAddress }, url: `${oldAddress}/responses`, key: 'test-other-key', max: 29 },
    { provider: 'work', patch: { baseUrl: newAddress, api: 'openai-completions',
      models: [{ id: modelId, compat: { maxTokensField: 'max_tokens' } }] }, url: `${newAddress}/chat/completions`, key: null, max: 31 },
    { provider: 'work', patch: { baseUrl: newAddress, apiKey: 'test-replacement-key' }, url: `${newAddress}/responses`, key: 'test-replacement-key', max: 31 },
    { provider: 'work', patch: { baseUrl: 'invalid address', apiKey: 'test-must-not-send' }, url: `${oldAddress}/responses`, key: 'test-work-key', max: 31 },
    { provider: 'work', patch: { apiKey: 'test-unbound-key' }, url: `${oldAddress}/responses`, key: 'test-work-key', max: 31 },
  ];
  const seen = [];
  for (const { provider, patch } of routes) {
    const configuration = importProviders(starting, { [provider]: patch });
    const request = customProviderRequest(configuration, { provider, id: modelId }, async (target, init) => {
      const url = String(target);
      const body = JSON.parse(init.body);
      const chat = url.endsWith('/chat/completions');
      seen.push({ url, method: init.method, auth: new Headers(init.headers).get('authorization'), model: body.model,
        stream: body.stream, max: chat ? body.max_tokens : body.max_output_tokens,
        prompt: (chat ? body.messages : body.input).find(message => message.role === 'user')?.content,
      });
      return chat ? chatAnswer('fixture reply') : answer('fixture reply');
    });
    const stream = await request.stream(request.model, normalizeContext({ messages: [
      { role: 'user', content: 'test request', timestamp: 1 },
    ] }));
    const result = await stream.result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  }
  assert.deepEqual(seen, routes.map(({ url, key, max }) => ({ url, method: 'POST',
    auth: key ? `Bearer ${key}` : null, model: modelId, stream: true, max,
    prompt: url.endsWith('/responses') ? [{ type: 'input_text', text: 'test request' }] : 'test request',
  })));
});
