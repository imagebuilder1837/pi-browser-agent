import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authorizationTabs } from '../src/authorization-tab.ts';
import { credentialStore } from '../src/credential-store.ts';
import { authorizationIssuer } from '../src/openai-addresses.ts';
import { runPrompt } from '../src/run.ts';
import { createSubscription } from '../src/subscription.ts';
import { answer, subscriptionFixture } from './support/pi-responses.mjs';
import { browserEvent } from './support/browser-events.mjs';

const planScope = 'chatgpt.tokens.use.direct';
const legacy = { access: 'fixture-access-0', refresh: 'fixture-refresh-0', expiresAt: 10000, scope: [planScope],
  clientId: 'fixture-client', accountId: 'fixture-account' };
const hostId = 'urn:uuid:00000000-0000-4000-8000-000000000001';
const rotated = generation => Response.json({ access_token: `fixture-access-${generation}`, refresh_token: `fixture-refresh-${generation}`,
  expires_in: 3600, token_type: 'bearer', ...(generation === 1 ? { scope: `openid ${planScope}` } : {}) });
const catalog = (...models) => Response.json({ models });
const listed = (slug, display_name = slug) => ({ slug, visibility: 'list', display_name });
const piCatalogPath = '/api/models/providers/openai';
const onlineModel = { id: 'fixture-online', name: 'Fixture online', api: 'openai-responses', provider: 'openai',
  baseUrl: 'https://api.openai.com/v1', reasoning: false, input: ['text'],
  contextWindow: 80000, maxTokens: 3000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const fourHours = 4 * 60 * 60 * 1000;

async function setup(t, transport, seed = legacy) {
  globalThis.indexedDB = new IDBFactory();
  t.after(() => { delete globalThis.indexedDB; });
  let now = 20000;
  t.mock.method(Date, 'now', () => now);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname;
    const body = Object.fromEntries(init.body ?? []);
    requests.push({ path, body, authorization: init.headers?.Authorization });
    return transport(path, body, init, new URL(url));
  });
  // Seed exactly the database and values written by the previous extension build.
  await new Promise((resolve, reject) => {
    const open = indexedDB.open('pi-browser-agent-subscription', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('subscription');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('subscription', 'readwrite');
      const store = tx.objectStore('subscription');
      store.put(hostId, 'host-id');
      store.put(seed, 'credential');
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  });
  return { requests, advance(ms) { now += ms; } };
}

function launch(publish = () => {}) {
  const tabs = [];
  const subscription = createSubscription({ async open(tab) { tabs.push(tab); }, async close() {}, async closeOrphan() { return false; } }, publish);
  return { subscription, tabs };
}

const run = model => runPrompt({ model, prompt: { role: 'user', content: 'Reply to fixture', timestamp: Date.now() },
  signal: new AbortController().signal, executeCode() { assert.fail('Unexpected tool call'); } });
const unexpectedModelResponse = () => answer('Unexpected model HTTP');

test('subscription merges renewal callers and restores the committed rotation for the next renewal', { timeout: 5000 }, async t => {
  const exchange = Promise.withResolvers();
  const { requests, advance } = await setup(t, (_path, { refresh_token }) => refresh_token === legacy.refresh ? exchange.promise : rotated(2));
  const { subscription } = launch();
  let committed = false;
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
    if (value.refresh === 'fixture-refresh-1') this.transaction.addEventListener('complete', () => { committed = true; });
    return put.call(this, value, key);
  });
  await subscription.restore();
  const pending = [subscription.getAccessToken(), subscription.getAccessToken()];
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { path: '/api/accounts/oauth/token', authorization: undefined,
    body: { grant_type: 'refresh_token', client_id: legacy.clientId, refresh_token: legacy.refresh, resource: 'https://api.openai.com/v1' } });
  exchange.resolve(rotated(1));
  assert.deepEqual(await Promise.all(pending), ['fixture-access-1', 'fixture-access-1']);
  assert.equal(committed, true);

  advance(3600000);
  const { subscription: restored } = launch();
  await restored.restore();
  assert.equal(await restored.getAccessToken(), 'fixture-access-2');
  const renewals = requests.filter(request => request.body.grant_type === 'refresh_token');
  assert.deepEqual(renewals.map(request => request.body.refresh_token), ['fixture-refresh-0', 'fixture-refresh-1']);
});

test('subscription reports an aborted rotation write to all waiters and revokes the received replacement at sign-out', { timeout: 5000 }, async t => {
  const { requests } = await setup(t, path => path.endsWith('/revoke') ? new Response(null) : rotated(1));
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
    const request = put.call(this, value, key);
    if (value.refresh === 'fixture-refresh-1') request.addEventListener('success', () => this.transaction.abort());
    return request;
  });
  const { subscription } = launch();
  await subscription.restore();
  await Promise.all([assert.rejects(subscription.getAccessToken(), /storage-failed/), assert.rejects(subscription.getAccessToken(), /storage-failed/)]);
  assert.equal(subscription.view().notice, 'storage-failed');
  assert.equal(requests.filter(request => request.path === '/v1/models').length, 0);
  await subscription.signOut();
  assert.deepEqual(subscription.view().signOut, { local: 'cleared', remote: 'revoked' });
  assert.deepEqual(requests.at(-1).body, { token: 'fixture-refresh-1', client_id: legacy.clientId, token_type_hint: 'refresh_token' });
  const { subscription: restored } = launch();
  await restored.restore();
  assert.deepEqual(restored.view().signOut, { local: 'cleared', remote: 'revoked' });
  await assert.rejects(restored.getAccessToken(), /unavailable/);
});

test('sign-out stops a model waiting for renewal and revokes the late replacement', { timeout: 5000 }, async t => {
  const exchangeStarted = Promise.withResolvers();
  const exchange = Promise.withResolvers();
  const { requests } = await setup(t, path => {
    if (path.endsWith('/revoke')) return new Response(null);
    exchangeStarted.resolve();
    return exchange.promise;
  });
  const { subscription } = launch();
  await subscription.restore();
  const waitingModel = run(subscriptionFixture(unexpectedModelResponse, { access: subscription.runAccess() }));
  await exchangeStarted.promise;
  const waitingToken = assert.rejects(subscription.getAccessToken(), /Subscription signed out/);
  const exiting = subscription.signOut();
  await assert.rejects(subscription.getAccessToken(), /unavailable/);
  await waitingToken;
  assert.deepEqual(await waitingModel, { status: 'stopped' });
  assert.equal(subscription.view().signOut.local, 'pending');
  exchange.resolve(rotated(1));
  await exiting;
  assert.deepEqual(subscription.view().signOut, { local: 'cleared', remote: 'revoked' });
  assert.equal(requests.at(-1).body.token, 'fixture-refresh-1');
  assert.equal(requests.filter(request => request.path === '/v1/models').length, 0);
});

test('an in-flight model network error remains failed after sign-out', { timeout: 5000 }, async t => {
  await setup(t, path => {
    assert.ok(path.endsWith('/revoke'));
    return new Response(null);
  }, { ...legacy, expiresAt: Number.MAX_SAFE_INTEGER });
  const { subscription } = launch();
  await subscription.restore();
  const sent = Promise.withResolvers();
  const response = Promise.withResolvers();
  const pending = run(subscriptionFixture((_url, init) => {
    sent.resolve(init.signal);
    return response.promise;
  }, { access: subscription.runAccess() }));
  const signal = await sent.promise;
  await subscription.signOut();
  assert.equal(signal.aborted, false);
  response.reject(new TypeError('Fixture network failure'));
  assert.deepEqual(await pending, { status: 'failed', requestError: { kind: 'model-network' } });
});

test('subscription preserves credentials after temporary renewal failure and reuses the registration after definite rejection', { timeout: 5000 }, async t => {
  let temporary = true;
  await setup(t, () => temporary ? new Response(null, { status: 503 }) : Response.json({ error: 'invalid_grant' }, { status: 400 }));
  const { subscription } = launch();
  await subscription.restore();
  assert.deepEqual(await run(subscriptionFixture(unexpectedModelResponse, { access: subscription.runAccess() })),
    { status: 'failed', requestError: { kind: 'refresh-failed' } });
  assert.equal(subscription.view().notice, 'refresh-failed');
  assert.equal(subscription.view().status, 'connected');
  temporary = false;
  const { subscription: restored } = launch();
  await restored.restore();
  assert.deepEqual(await run(subscriptionFixture(unexpectedModelResponse, { access: restored.runAccess() })),
    { status: 'failed', requestError: { kind: 'refresh-invalid' } });
  assert.equal(restored.view().notice, 'refresh-invalid');
  assert.equal(restored.view().status, 'expired');
  const clean = launch();
  await clean.subscription.restore();
  assert.equal(clean.subscription.view().status, 'expired');
  await clean.subscription.signIn();
  const params = new URL(clean.tabs[0].url).searchParams;
  assert.equal(params.get('client_id'), legacy.clientId);
  assert.equal(params.get('ext_agent_host_id'), hostId);
  await clean.subscription.cancel();
});

test('subscription reports unknown revocation for a lost renewal and completes interrupted sign-out on restart', { timeout: 5000 }, async t => {
  const revokeStarted = Promise.withResolvers();
  const revoke = Promise.withResolvers();
  const { requests } = await setup(t, async path => {
    if (path.endsWith('/revoke')) { revokeStarted.resolve(); return revoke.promise; }
    throw new TypeError('Fixture lost the renewal response');
  });
  const { subscription } = launch();
  await subscription.restore();
  await assert.rejects(subscription.getAccessToken(), /refresh-failed/);
  const exiting = subscription.signOut();
  await revokeStarted.promise;
  assert.equal(requests.at(-1).body.token, legacy.refresh);
  // The first instance is suspended in revocation. Only the already committed record is available to its replacement.
  const { subscription: restored } = launch();
  await restored.restore();
  assert.deepEqual(restored.view().signOut, { local: 'cleared', remote: 'unconfirmed' });
  await assert.rejects(restored.getAccessToken(), /unavailable/);
  assert.equal(requests.filter(request => request.path.endsWith('/revoke')).length, 1);
  revoke.resolve(new Response(null));
  await exiting;
  assert.deepEqual(subscription.view().signOut, { local: 'cleared', remote: 'unconfirmed' });
  assert.equal((await credentialStore().read()).credential, undefined);
});

test('subscription retains the usage-disabled connection after cancelled and interrupted consent', { timeout: 5000 }, async t => {
  await setup(t, () => assert.fail('Usage-disabled account must not send token requests'), { ...legacy, scope: ['openid'] });
  const { subscription, tabs } = launch();
  await subscription.restore();
  assert.equal(subscription.view().status, 'missing-usage');
  await subscription.signIn('enable-usage');
  const params = new URL(tabs[0].url).searchParams;
  assert.equal(params.get('client_id'), legacy.clientId);
  assert.equal(params.get('prompt'), 'consent');
  assert.ok(params.get('scope').split(' ').includes(planScope));
  assert.equal(subscription.view().status, 'missing-usage');
  await subscription.cancel();
  assert.equal(subscription.view().notice, 'authorization-cancelled');

  await subscription.signIn('enable-usage');
  const { subscription: restored } = launch();
  await restored.restore();
  assert.equal(restored.view().status, 'missing-usage');
  assert.equal(restored.view().authorizationNeedsConfirmation, true);
  await restored.confirmAuthorizationClosed();
  assert.equal(restored.view().authorizationNeedsConfirmation, false);
  await subscription.cancel();
});

test('authorization recovery accepts only matching browser-session closure evidence or explicit confirmation', { timeout: 5000 }, async t => {
  await setup(t, () => assert.fail('Recovery must not send a token request'), { ...legacy, scope: ['openid'] });
  const removed = [];
  const onRemoved = browserEvent();
  let state = {};
  let cannotReadRegistry = false;
  globalThis.chrome = {
    storage: { session: {
      async get(key) {
        if (cannotReadRegistry) throw new Error('Registry unavailable');
        return { [key]: structuredClone(state[key]) };
      },
      async set(entries) { Object.assign(state, structuredClone(entries)); },
    } },
    tabs: { onRemoved, onReplaced: browserEvent(), onUpdated: browserEvent(), async create() { return { id: 17 }; },
      async update() {}, async remove(id) { removed.push(id); onRemoved.emit(id); } },
  };
  t.after(() => { delete globalThis.chrome; });
  const tabs = authorizationTabs(() => {});
  const store = credentialStore();
  const orphan = async attemptId => {
    await store.beginAuthorization(attemptId);
    await tabs.open({ attemptId, url: `${authorizationIssuer}/api/accounts/authorize`, redirect: 'http://127.0.0.1:50001/auth/callback' });
  };

  await orphan('tracked');
  cannotReadRegistry = true;
  const recoverable = createSubscription(tabs, () => {});
  await recoverable.restore();
  assert.equal(recoverable.view().authorizationNeedsConfirmation, true);
  assert.deepEqual(removed, []);
  cannotReadRegistry = false;
  await recoverable.recoverAuthorization();
  assert.equal(recoverable.view().authorizationNeedsConfirmation, false);
  assert.equal(recoverable.view().notice, 'authorization-interrupted');
  assert.deepEqual(removed, [17]);

  await orphan('already closed');
  onRemoved.emit(17); // Offscreen was absent when Edge reported the closure.
  const restored = createSubscription(tabs, () => {});
  await restored.restore();
  assert.equal(restored.view().authorizationNeedsConfirmation, false);
  assert.equal(restored.view().status, 'missing-usage');
  assert.deepEqual(removed, [17]);

  await orphan('before full restart');
  state = {}; // Edge discarded the registry; tab 17 may now be a different tab.
  const restarted = createSubscription(tabs, () => {});
  await restarted.restore();
  assert.equal(restarted.view().authorizationNeedsConfirmation, true);
  assert.deepEqual(removed, [17]);
  await restarted.confirmAuthorizationClosed();
  assert.equal(restarted.view().authorizationNeedsConfirmation, false);
  assert.equal(restarted.view().notice, 'authorization-interrupted');
  assert.deepEqual(removed, [17]);
});

test('account and Pi model catalogs persist independent successes; failures keep the previous results and successes replace them', { timeout: 5000 }, async t => {
  const { requests, advance } = await setup(t, (path, _body, init, url) => {
    if (path === '/v1/models') {
      assert.equal(url.origin, 'https://api.openai.com');
      assert.equal(init.headers.Authorization, 'Bearer fixture-access-0');
      return account();
    }
    assert.equal(path, piCatalogPath);
    assert.equal(url.origin, 'https://pi.dev');
    assert.equal(url.searchParams.get('pi-version'), '1.8.0');
    assert.equal(url.searchParams.get('types'), 'chat,image,classifier');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers.has('authorization'), false);
    return parameters(init.headers.get('if-none-match'));
  }, { ...legacy, expiresAt: Number.MAX_SAFE_INTEGER });
  const unavailable = () => new Response(null, { status: 503 });
  let account = unavailable;
  let parameters = validator => {
    assert.equal(validator, null);
    return Response.json([onlineModel, { ...onlineModel, type: 'classifier' }], {
      headers: { 'last-modified': 'Tue, 01 Jan 2030 00:00:00 GMT', etag: '"fixture-catalog"' },
    });
  };
  const { subscription } = launch();
  await subscription.restore();
  await subscription.refreshModels();
  assert.deepEqual(subscription.view().models, []);
  assert.equal(subscription.view().notice, undefined);
  assert.deepEqual(subscription.parameterModels().map(model => model.id), ['fixture-online']);

  account = () => catalog(listed('z-model', 'Z model'), { slug: 'hidden', visibility: 'private' }, listed('a-model'));
  advance(1000);
  await subscription.refreshModels();
  const visible = [{ id: 'z-model', name: 'Z model' }, { id: 'a-model', name: 'a-model' }];
  assert.deepEqual(subscription.view().models, visible);
  assert.equal(requests.filter(request => request.path === '/v1/models').length, 2);
  assert.equal(requests.filter(request => request.path === piCatalogPath).length, 1);

  const { subscription: reopened } = launch();
  await reopened.restore();
  assert.deepEqual(reopened.view().models, visible);
  advance(fourHours - 1001);
  await reopened.refreshModels();
  assert.equal(requests.length, 3);
  parameters = validator => {
    assert.equal(validator, '"fixture-catalog"');
    return new Response(null, { status: 304 });
  };
  advance(1);
  await reopened.refreshModels();
  assert.deepEqual(requests.slice(3).map(request => request.path), [piCatalogPath]);

  advance(1000);
  account = unavailable;
  await reopened.refreshModels();
  assert.deepEqual(reopened.view().models, visible);
  assert.deepEqual(requests.slice(4).map(request => request.path), ['/v1/models']);
  account = () => catalog();
  parameters = unavailable;
  await reopened.refreshModels(true);
  assert.deepEqual(reopened.view().models, []);
  assert.equal(reopened.view().notice, 'models-empty');
  assert.deepEqual(reopened.parameterModels().map(model => model.id), ['fixture-online']);

  const { subscription: emptyRestored } = launch();
  await emptyRestored.restore();
  const total = requests.length;
  await emptyRestored.refreshModels();
  assert.equal(requests.length, total);
  assert.deepEqual(emptyRestored.view().models, []);
  assert.equal(emptyRestored.view().notice, 'models-empty');

  parameters = () => Response.json([onlineModel], { headers: { 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' } });
  await emptyRestored.refreshModels(true);
  assert.deepEqual(emptyRestored.parameterModels(), []);
});

test('a verified account switch blocks old model requests and keeps the old list until the new catalog succeeds', { timeout: 5000 }, async t => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture-jwk' };
  const newCatalogStarted = Promise.withResolvers();
  const newCatalog = Promise.withResolvers();
  let nonce;
  const { requests } = await setup(t, async (path, body, init) => {
    if (path === '/v1/models') {
      if (init.headers.Authorization === 'Bearer fixture-access-0') return catalog(listed('old-account-model'));
      assert.equal(init.headers.Authorization, 'Bearer fixture-access-1');
      newCatalogStarted.resolve();
      return newCatalog.promise;
    }
    if (path === piCatalogPath) return Response.json([]);
    if (path.endsWith('/revoke')) return new Response(null);
    if (path.endsWith('/jwks.json')) return Response.json({ keys: [jwk] });
    assert.equal(path, '/api/accounts/oauth/token');
    assert.equal(body.grant_type, 'authorization_code');
    const now = Math.floor(new Date().getTime() / 1000);
    const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
      .setIssuer(authorizationIssuer).setAudience('fixture-new-client').setSubject('fixture-new-account')
      .setIssuedAt(now).setExpirationTime(now + 3600).sign(privateKey);
    return Response.json({ ...await rotated(1).json(), id_token: idToken });
  }, { ...legacy, expiresAt: Number.MAX_SAFE_INTEGER });
  const listUpdated = Promise.withResolvers();
  const { subscription, tabs } = launch(() => {
    if (subscription.view().models[0]?.id === 'new-account-model') listUpdated.resolve();
  });
  await subscription.restore();
  await subscription.refreshModels();
  const oldAccess = subscription.runAccess();
  const preparing = Promise.withResolvers();
  const releasePayload = Promise.withResolvers();
  const oldModel = subscriptionFixture(unexpectedModelResponse, { access: oldAccess });
  const pending = run({ ...oldModel, stream: (model, context, options) => oldModel.stream(model, context, {
    ...options, async onPayload() { preparing.resolve(); await releasePayload.promise; },
  }) });
  await preparing.promise;
  await subscription.signOut();
  assert.deepEqual(subscription.view().models, []);
  await subscription.signIn('switch-account');
  const params = new URL(tabs[0].url).searchParams;
  nonce = params.get('nonce');
  await subscription.authorizationEvent({ kind: 'authorization-callback', attemptId: tabs[0].attemptId,
    state: params.get('state'), code: 'fixture-code', clientId: 'fixture-new-client', denied: false });
  assert.equal(subscription.view().status, 'connected');
  await newCatalogStarted.promise;
  assert.equal(subscription.view().refreshingModels, true);
  assert.deepEqual(subscription.view().models.map(model => model.id), ['old-account-model']);
  releasePayload.resolve();
  assert.deepEqual(await pending, { status: 'stopped' });
  assert.deepEqual(await run(subscriptionFixture(unexpectedModelResponse, { access: oldAccess })), { status: 'stopped' });
  assert.deepEqual(await run(subscriptionFixture((_url, init) => answer(new Headers(init.headers).get('authorization')),
    { access: subscription.runAccess() })), { status: 'completed', text: 'Bearer fixture-access-1' });
  assert.deepEqual(requests.filter(request => request.path === '/v1/models').map(request => request.authorization),
    ['Bearer fixture-access-0', 'Bearer fixture-access-1']);
  assert.equal(requests.filter(request => request.path === piCatalogPath).length, 2);

  newCatalog.resolve(catalog(listed('new-account-model')));
  await listUpdated.promise;
  assert.deepEqual(subscription.view().models.map(model => model.id), ['new-account-model']);
});
