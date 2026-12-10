import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialSystemMessage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { PI_AI_VERSION } from '@earendil-works/pi-ai/utils/version';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { customProvider, defaultModelParameters } from '../src/providers/configuration.ts';
import { createProviderRuntime } from '../src/providers/provider-runtime.ts';
import { runPrompt } from '../src/session/run.ts';
import { createSubscription } from '../src/subscription/subscription.ts';
import { authorizationIssuer, subscriptionResource } from '../src/subscription/openai-addresses.ts';

const scope = 'chatgpt.tokens.use.direct';
const oauth = (fields = {}) => ({ type: 'oauth', access: 'access-first', refresh: 'refresh-first',
  expires: Date.now() + 60000, scope: [scope], accountId: 'account-first', clientId: 'client-first', email: 'first@example.test', ...fields });
const first = { provider: 'openai', id: 'known' };
const catalogEntry = (id, fields) => ({ ...defaultModelParameters(), provider: 'openai', id, name: id,
  baseUrl: subscriptionResource, api: 'openai-responses', ...fields });
const accountCatalog = (...ids) => Response.json({ models: [
  ...ids.map(id => ({ visibility: 'list', slug: id, display_name: `Account ${id}` })), { visibility: 'hidden', slug: 'hidden' },
] });
const cached = (...ids) => ({ models: [], piVersion: PI_AI_VERSION, checkedAt: Date.now(),
  account: { accountId: 'account-first', checkedAt: Date.now(), models: ids.map(id => ({ id, name: id })) } });
const modelHttpError = () => Response.json({ error: { message: 'Test reply' } }, { status: 400 });
const prompt = { role: 'user', content: 'Hello', timestamp: 1 };
const context = { messages: [createInitialSystemMessage('Use this instruction.', []), prompt] };
const authorization = init => new Headers(init.headers).get('authorization');

function disk({ credential, catalog, state, pending } = {}) {
  const keys = new Map(credential ? [['openai', credential]] : []);
  let configuration;
  return {
    keys, catalog, state, pending,
    readCredential: async id => structuredClone(keys.get(id)),
    async saveConfiguration(next) {
      for (const id of keys.keys()) if (id !== 'openai') keys.delete(id);
      for (const [id, provider] of Object.entries(next.providers)) {
        if (customProvider(provider) && provider.apiKey) keys.set(id, { type: 'api_key', key: provider.apiKey });
      }
      configuration = structuredClone(next);
    },
    readConfiguration: async () => structuredClone(configuration),
    async modifyCredential(id, action, options) {
      const next = await action(structuredClone(keys.get(id)));
      options?.signal?.throwIfAborted();
      if (next !== undefined) keys.set(id, structuredClone(next));
      return structuredClone(keys.get(id));
    },
    async clearCredential(next, signal) {
      signal?.throwIfAborted();
      keys.delete('openai');
      this.state = structuredClone(next);
    },
  };
}

async function open(saved, transport, tabs = {}) {
  const credentials = {
    read: id => saved.readCredential(id),
    list: async () => Array.from(saved.keys, ([providerId, credential]) => ({ providerId, type: credential.type })),
    modify: (...args) => saved.modifyCredential(...args),
    delete: async id => { saved.keys.delete(id); },
  };
  const subscription = createSubscription({ credentials, transport, publish() {},
    tabs: { async open() {}, async close() {}, async closeOrphan() { return false; }, ...tabs },
    store: {
      read: async () => structuredClone(saved.state),
      saveSigningOut: async next => { saved.state = structuredClone(next); },
      clearCredential: (...args) => saved.clearCredential(...args),
      authorizationPending: async () => saved.pending,
      beginAuthorization: async id => { saved.pending = id; },
      endAuthorization: async () => { saved.pending = undefined; },
      hostId: async () => 'urn:uuid:test-host',
    }, requestModelRefresh() { void runtime.refreshModels(true); },
  });
  const runtime = createProviderRuntime({ transport, credentials, subscription, changed() {},
    store: { read: saved.readConfiguration, save: next => saved.saveConfiguration(next) },
    modelsStore: {
      read: async () => structuredClone(saved.catalog),
      write: async (_id, next, { signal }) => { signal.throwIfAborted(); saved.catalog = structuredClone(next); },
      delete: async () => { saved.catalog = undefined; },
    },
  });
  await runtime.ready;
  return { runtime, subscription };
}

const provider = { baseUrl: 'https://example.test/v1', name: 'Custom', models: [{ id: 'm', maxTokens: 100 }] };
const saveProvider = (runtime, fields, id) => runtime.changeConfiguration({ kind: 'save-provider', id, provider: { ...provider, ...fields } });
const stream = async (request, options) => (await request.stream(request.model, context, options)).result();

test('configuration changes commit in order, keep Provider identity, and can retry after a failed write', async () => {
  const saved = disk();
  const { runtime } = await open(saved);
  const { providerId } = await saveProvider(runtime, { apiKey: 'old-key' });
  assert.match(providerId, /^[a-f0-9]{8}(?:-[a-f0-9]{4})-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const save = saved.saveConfiguration;
  const write = Promise.withResolvers();
  let attempts = 0;
  saved.saveConfiguration = async next => {
    if (++attempts === 1) {
      await write.promise;
      throw new Error('disk unavailable');
    }
    await save(next);
  };
  const failed = saveProvider(runtime, { name: 'Draft', apiKey: 'failed-key' }, providerId);
  const edited = saveProvider(runtime, { name: 'Renamed' }, providerId);
  assert.equal(runtime.choices()[0].providerName, 'Custom');
  write.resolve();
  await assert.rejects(failed, /disk unavailable/);
  assert.equal((await edited).providerId, providerId);
  assert.equal(runtime.choices()[0].providerName, 'Renamed');
  assert.equal(runtime.readConfiguration().providers[providerId].apiKey, 'old-key');
});

test('a same-endpoint Key change applies to the next request while Run parameters stay fixed', async () => {
  const seen = [];
  const { runtime } = await open(disk(), async (url, init) => {
    seen.push([String(url), authorization(init), JSON.parse(init.body).max_output_tokens]);
    return modelHttpError();
  });
  const { providerId } = await saveProvider(runtime, { apiKey: 'old-key' });
  const ref = { provider: providerId, id: 'm' };
  const original = runtime.resolveRunModel(ref);
  await stream(original);
  await saveProvider(runtime, { apiKey: 'new-key', models: [{ id: 'm', maxTokens: 200 }] }, providerId);
  await stream(original);
  await stream(runtime.resolveRunModel(ref));
  assert.deepEqual(seen, [
    [`${provider.baseUrl}/responses`, 'Bearer old-key', 100],
    [`${provider.baseUrl}/responses`, 'Bearer new-key', 100],
    [`${provider.baseUrl}/responses`, 'Bearer new-key', 200],
  ]);
});

test('old Runs cannot send after a destination change or deletion; a dispatched request can finish', { timeout: 5000 }, async () => {
  for (const change of [{ baseUrl: 'https://new.example.test/v1' }, { api: 'openai-completions' }, null]) {
    const sent = Promise.withResolvers();
    const reply = Promise.withResolvers();
    let requests = 0;
    const { runtime } = await open(disk(), (_url, init) => {
      requests++;
      sent.resolve(init);
      return reply.promise;
    });
    const { providerId } = await saveProvider(runtime, { apiKey: 'original' });
    const original = runtime.resolveRunModel({ provider: providerId, id: 'm' });
    const inFlight = stream(original);
    const request = await sent.promise;
    if (change) await saveProvider(runtime, { ...change, apiKey: 'replacement' }, providerId);
    else await runtime.changeConfiguration({ kind: 'delete-provider', id: providerId });
    assert.equal(authorization(request), 'Bearer original');
    assert.equal(request.signal.aborted, false);
    reply.resolve(modelHttpError());
    await inFlight;
    assert.deepEqual(original.requestError(), { kind: 'model-http', status: 400 });
    await assert.rejects(stream(original), /destination changed/);
    assert.equal(requests, 1);
  }
});

test('a save overlapping Pi request setup cannot send a new Key to the old endpoint', { timeout: 5000 }, async () => {
  const saved = disk();
  let requests = 0;
  const { runtime } = await open(saved, async () => { requests++; return modelHttpError(); });
  const { providerId } = await saveProvider(runtime, { apiKey: 'old-key' });
  const original = runtime.resolveRunModel({ provider: providerId, id: 'm' });
  const loadingKey = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const read = saved.readCredential;
  saved.readCredential = async id => { loadingKey.resolve(); await resume.promise; return read(id); };
  const payload = Promise.withResolvers();
  const pending = stream(original, { onPayload() { payload.resolve(); } });
  await loadingKey.promise;
  const save = saved.saveConfiguration;
  const keyed = Promise.withResolvers();
  const commit = Promise.withResolvers();
  saved.saveConfiguration = async next => { await save(next); keyed.resolve(); await commit.promise; };
  const changed = saveProvider(runtime, { baseUrl: 'https://new.example.test/v1', apiKey: 'new-key' }, providerId);
  await keyed.promise;
  resume.resolve();
  await payload.promise;
  commit.resolve();
  await changed;
  assert.equal((await pending).stopReason, 'error');
  assert.equal(requests, 0);
});

test('anonymous requests omit credentials and report HTTP and network failures separately', async () => {
  const seen = [];
  const { runtime } = await open(disk(), async (url, init) => {
    seen.push([String(url), authorization(init), init.credentials, init.cache, init.redirect]);
    if (seen.length === 1) return modelHttpError();
    throw new TypeError('Network unavailable');
  });
  const { providerId } = await saveProvider(runtime, { api: 'openai-completions' });
  const request = runtime.resolveRunModel({ provider: providerId, id: 'm' });
  await stream(request);
  assert.deepEqual(request.requestError(), { kind: 'model-http', status: 400 });
  await stream(request);
  assert.deepEqual(request.requestError(), { kind: 'model-network' });
  assert.deepEqual(seen, Array.from({ length: 2 }, () => [`${provider.baseUrl}/chat/completions`, null, 'omit', 'no-store', 'error']));
});

test('Model Pool combines account availability, Pi parameters, and overrides and restores the last successful catalog', async () => {
  const saved = disk({ credential: oauth() });
  const bundledId = openaiProvider().getModels().find(model => model.api === 'openai-responses').id;
  let fail = false;
  const seen = [];
  const transport = async (target, init) => {
    const url = new URL(target);
    seen.push([url.hostname, authorization(init), new Headers(init.headers).get('if-none-match')]);
    if (fail) return new Response(null, { status: 503 });
    if (url.hostname === 'pi.dev') return Response.json([
      catalogEntry('known', { contextWindow: 60_000, maxTokens: 9_000 }),
      catalogEntry(bundledId, { api: 'openai-completions' }), catalogEntry('catalog-only', { contextWindow: 2_900 }),
    ], { headers: { 'last-modified': new Date('2099-01-01').toUTCString(), etag: '"pi"' } });
    return accountCatalog('known', 'estimate', bundledId);
  };
  const { runtime } = await open(saved, transport);
  assert.deepEqual(seen, []);
  await runtime.changeConfiguration({ kind: 'save-subscription-overrides', models: [{ id: 'estimate', name: 'Override', maxTokens: 4_000 }] });
  await runtime.refreshModels();
  const choices = runtime.choices();
  assert.deepEqual(choices.map(({ id, name, contextWindow, maxTokens, estimated }) => [id, name, contextWindow, maxTokens, estimated]), [
    ['known', 'Account known', 60_000, 9_000, false],
    ['estimate', 'Override', 60_000, 4_000, true],
    [bundledId, `Account ${bundledId}`, 60_000, 9_000, true],
  ]);
  for (const choice of choices) {
    const { model } = runtime.resolveRunModel(choice);
    for (const key of ['id', 'name', 'contextWindow', 'maxTokens']) assert.equal(model[key], choice[key]);
  }
  assert.equal(runtime.resolveRunModel({ provider: 'openai', id: 'catalog-only' }), undefined);
  assert.ok(seen.some(([host, auth]) => host === 'api.openai.com' && auth === 'Bearer access-first'));
  fail = true;
  await runtime.refreshModels(true);
  assert.ok(seen.some(([host, , etag]) => host === 'pi.dev' && etag === '"pi"'));
  assert.deepEqual(runtime.choices(), choices);
  const reopened = await open(saved, () => assert.fail('Startup only restores cached models'));
  assert.deepEqual(reopened.runtime.choices(), choices);
});

test('non-reasoning ChatGPT requests send developer instructions and a Run uses the next signed-in account', { timeout: 5000 }, async () => {
  const saved = disk({ credential: oauth(), catalog: cached('known') });
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const sent = [];
  let authorizationTab;
  const transport = async (target, init) => {
    const url = new URL(target);
    if (url.pathname === '/api/accounts/oauth/revoke') {
      assert.equal(init.body.get('token'), 'refresh-first');
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/accounts/oauth/token') {
      const nonce = new URL(authorizationTab.url).searchParams.get('nonce');
      const id_token = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256' }).setIssuer(authorizationIssuer)
        .setAudience('client-second').setSubject('account-second').setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({ id_token, token_type: 'Bearer', expires_in: 60, scope, access_token: 'access-second', refresh_token: 'refresh-second' });
    }
    if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    if (url.pathname === '/v1/models') return accountCatalog('second-only');
    if (url.hostname === 'pi.dev') return new Response(null, { status: 503 });
    sent.push([authorization(init), JSON.parse(init.body).input.map(item => item.role)]);
    return modelHttpError();
  };
  const { runtime, subscription } = await open(saved, transport, { async open(tab) { authorizationTab = tab; } });
  const request = runtime.resolveRunModel(first);
  assert.equal(request.model.reasoning, false);
  const pi = createModels();
  pi.setProvider(openaiProvider());
  await pi.streamSimple(request.model, context, { apiKey: 'pi-test', fetch: transport, maxRetries: 0 }).result();
  await stream(request);
  await subscription.signOut();
  assert.equal(saved.keys.has('openai'), false);
  assert.deepEqual(subscription.view().signOut, { local: 'cleared', remote: 'revoked' });
  assert.deepEqual(runtime.choices(), []);
  const denied = await runPrompt({ model: request, prompt, signal: new AbortController().signal });
  assert.equal(denied.status, 'failed');
  assert.equal(sent.length, 2);
  await subscription.signIn('switch-account');
  await subscription.authorizationEvent({ kind: 'authorization-callback', attemptId: authorizationTab.attemptId,
    state: new URL(authorizationTab.url).searchParams.get('state'), clientId: 'client-second', code: 'synthetic', denied: false });
  await runtime.refreshModels();
  assert.equal(subscription.view().status, 'connected');
  assert.deepEqual(runtime.choices().map(choice => choice.id), ['second-only']);
  await stream(request);
  assert.deepEqual(sent, [
    ['Bearer pi-test', ['system', 'user']], ['Bearer access-first', ['developer', 'user']], ['Bearer access-second', ['developer', 'user']],
  ]);
});

test('concurrent subscription requests share renewal and retry a failed token write without rotating twice', async () => {
  const saved = disk({ credential: oauth({ expires: 0 }), catalog: cached('known') });
  const modify = saved.modifyCredential.bind(saved);
  let writes = 0;
  saved.modifyCredential = (...args) => {
    if (++writes === 1) throw new Error('disk unavailable');
    return modify(...args);
  };
  let refreshes = 0;
  const started = Promise.withResolvers();
  const rotated = Promise.withResolvers();
  const sent = [];
  const { runtime, subscription } = await open(saved, async (url, init) => {
    if (new URL(url).pathname === '/api/accounts/oauth/token') {
      refreshes++;
      started.resolve();
      return rotated.promise;
    }
    sent.push(authorization(init));
    return modelHttpError();
  });
  const firstAttempt = stream(runtime.resolveRunModel(first));
  await started.promise;
  const concurrent = stream(runtime.resolveRunModel(first));
  // Let the second request reach the renewal while the token response is still pending.
  await new Promise(resolve => setImmediate(resolve));
  rotated.resolve(Response.json({ token_type: 'Bearer', expires_in: 60, access_token: 'new-access', refresh_token: 'new-refresh' }));
  for (const result of await Promise.all([firstAttempt, concurrent])) assert.equal(result.stopReason, 'error');
  assert.deepEqual(sent, []);
  assert.equal(subscription.view().notice, 'storage-failed');
  await stream(runtime.resolveRunModel(first));
  assert.equal(refreshes, 1);
  assert.equal(saved.keys.get('openai').refresh, 'new-refresh');
  assert.deepEqual(sent, ['Bearer new-access']);
  assert.equal(subscription.view().notice, undefined);
});

test('renewal respects the earliest refresh time and sign-out reports uncertain rotation', async () => {
  for (const tooEarly of [true, false]) {
    const saved = disk({ credential: oauth({ expires: 0, earliestRefreshAt: tooEarly ? Date.now() + 60_000 : 0 }),
      catalog: cached('known') });
    const seen = [];
    const { runtime, subscription } = await open(saved, async (target, init) => {
      seen.push([new URL(target).pathname, init.body.get('token')]);
      if (new URL(target).pathname.endsWith('/token')) throw new TypeError('Refresh response lost');
      return new Response(null, { status: 204 });
    });
    assert.equal((await stream(runtime.resolveRunModel(first))).stopReason, 'error');
    assert.equal(subscription.view().notice, 'refresh-failed');
    await subscription.signOut();
    assert.deepEqual(seen, [
      ...(tooEarly ? [] : [['/api/accounts/oauth/token', null]]), ['/api/accounts/oauth/revoke', 'refresh-first'],
    ]);
    assert.deepEqual(subscription.view().signOut, { local: 'cleared', remote: tooEarly ? 'revoked' : 'unconfirmed' });
  }
});

test('a sign-out marker prevents restored access after local clearing fails; orphaned tabs still require confirmation', async () => {
  const saved = disk({ credential: oauth(), catalog: cached('known') });
  const { subscription } = await open(saved, async () => new Response(null, { status: 204 }));
  const clear = saved.clearCredential;
  saved.clearCredential = async () => { throw new Error('disk unavailable'); };
  await subscription.signOut();
  assert.deepEqual(subscription.view().signOut, { local: 'failed', remote: 'revoked' });
  assert.equal(saved.keys.has('openai'), true);
  saved.clearCredential = clear;
  saved.pending = 'orphaned-auth';
  const reopened = await open(saved, () => assert.fail('Recovery does not contact external services'));
  assert.deepEqual(reopened.runtime.choices(), []);
  assert.equal(saved.keys.has('openai'), false);
  assert.deepEqual(reopened.subscription.view().signOut, { local: 'cleared', remote: 'unconfirmed' });
  assert.equal(reopened.subscription.view().authorizationNeedsConfirmation, true);
  await reopened.subscription.signIn();
  assert.equal(reopened.subscription.view().authorizing, false);
  await reopened.subscription.confirmAuthorizationClosed();
  assert.equal(reopened.subscription.view().authorizationNeedsConfirmation, false);
});
