import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { AuthorizationEvent, AuthorizationTabRequest } from './authorization-tab.ts';
import { credentialStore, type SubscriptionCredential } from './credential-store.ts';
import { listedModels, type ModelOption } from './model-options.ts';
import { authorizationIssuer, newCallbackAddress, subscriptionResource } from './openai-addresses.ts';

const dynamicClient = 'dynamic_agent_client';
const planScope = 'chatgpt.tokens.use.direct';
type SubscriptionNotice = 'authorization-open-failed' | 'authorization-closed' | 'authorization-cancelled' |
  'authorization-timeout' | 'authorization-denied' | 'authorization-invalid' | 'token-exchange-failed' |
  'identity-failed' | 'storage-failed' | 'models-failed' | 'models-empty';
export interface SubscriptionView {
  status: 'signed-out' | 'authorizing' | 'connected' | 'missing-usage' | 'expired';
  notice?: SubscriptionNotice;
  models: ModelOption[];
  refreshingModels: boolean;
}
interface Attempt {
  id: string;
  redirect: string;
  state: string;
  nonce: string;
  verifier: string;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  exchanging: boolean;
}

const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const secret = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));
function request(target: RequestInfo | URL, init: RequestInit = {}, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000);
  return fetch(target, { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

export function createSubscription(tabs: {
  open(input: AuthorizationTabRequest): Promise<void>;
  close(attemptId: string): Promise<void>;
}, publish: () => void) {
  const store = credentialStore();
  let credential: SubscriptionCredential | undefined;
  let attempt: Attempt | undefined;
  let notice: SubscriptionNotice | undefined;
  let models: ModelOption[] = [];
  let refreshingModels = false;

  function connectionStatus() {
    if (!credential) return 'signed-out';
    if (credential.expiresAt <= Date.now()) return 'expired';
    return credential.scope.includes(planScope) ? 'connected' : 'missing-usage';
  }
  function view(): SubscriptionView {
    const status = connectionStatus();
    return { status: attempt ? 'authorizing' : status, notice, models: status === 'connected' ? models : [], refreshingModels };
  }
  async function getAccessToken() {
    if (!credential || connectionStatus() !== 'connected') throw new Error('Subscription access is unavailable');
    return credential.access;
  }
  async function loadModels() {
    if (refreshingModels || connectionStatus() !== 'connected') return;
    refreshingModels = true;
    notice = undefined;
    publish();
    try {
      const response = await request(`${subscriptionResource}/models`, { headers: { Authorization: `Bearer ${await getAccessToken()}` } });
      if (!response.ok) throw new Error('Unable to read subscription model catalog');
      models = listedModels(await response.json());
      if (!models.length) notice = 'models-empty';
    } catch { notice = 'models-failed'; }
    finally { refreshingModels = false; publish(); }
  }
  function finish(current: Attempt, nextNotice?: SubscriptionNotice) {
    if (attempt !== current) return;
    attempt = undefined;
    clearTimeout(current.timer);
    current.controller.abort();
    notice = nextNotice;
    void tabs.close(current.id).catch(() => {});
    publish();
  }
  async function signIn() {
    if (attempt || refreshingModels || (connectionStatus() !== 'signed-out' && connectionStatus() !== 'expired')) return;
    const current: Attempt = {
      id: crypto.randomUUID(), redirect: newCallbackAddress(), state: secret(), nonce: secret(), verifier: secret(),
      controller: new AbortController(), timer: setTimeout(() => finish(current, 'authorization-timeout'), 300000), exchanging: false,
    };
    attempt = current;
    notice = undefined;
    publish();
    try {
      const authorize = new URL('/api/accounts/authorize', authorizationIssuer);
      authorize.search = new URLSearchParams({
        client_id: dynamicClient, agent_name_hint: 'Pi Browser Agent', ext_agent_host_id: await store.hostId(),
        response_type: 'code', redirect_uri: current.redirect,
        scope: `openid profile email offline_access resource.invoke ${planScope}`, resource: subscriptionResource,
        state: current.state, nonce: current.nonce, code_challenge_method: 'S256',
        code_challenge: base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(current.verifier)))),
      }).toString();
      current.controller.signal.throwIfAborted();
      await tabs.open({ attemptId: current.id, redirect: current.redirect, url: authorize.href });
    } catch { finish(current, 'authorization-open-failed'); }
  }
  async function authorizationEvent(event: AuthorizationEvent) {
    const current = attempt;
    if (!current || event.attemptId !== current.id) return;
    if (event.kind === 'authorization-closed') return finish(current, 'authorization-closed');
    if (current.exchanging || event.state !== current.state) return;
    if (event.denied) return finish(current, 'authorization-denied');
    const { code, clientId } = event;
    if (!code || !clientId || !/^[a-zA-Z0-9_-]{5,256}$/.test(clientId) || clientId === dynamicClient) {
      return finish(current, 'authorization-invalid');
    }
    current.exchanging = true;
    const signal = current.controller.signal;
    let failure: SubscriptionNotice = 'token-exchange-failed';
    try {
      const tokenResponse = await request(`${authorizationIssuer}/api/accounts/oauth/token`, {
        method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code,
          code_verifier: current.verifier, redirect_uri: current.redirect, resource: subscriptionResource }),
      }, signal);
      if (!tokenResponse.ok) throw new Error('Token exchange failed');
      const tokens = await tokenResponse.json();
      if (typeof tokens.id_token !== 'string' || typeof tokens.access_token !== 'string' || !tokens.access_token ||
          String(tokens.token_type).toLowerCase() !== 'bearer' || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) {
        throw new Error('Malformed token response');
      }
      const expiresAt = Date.now() + tokens.expires_in * 1000;
      failure = 'identity-failed';
      const jwks = createRemoteJWKSet(new URL(`${authorizationIssuer}/.well-known/jwks.json`), {
        [customFetch]: (url, options) => request(url, options, AbortSignal.any([signal, options.signal])),
      });
      const { payload } = await jwtVerify(tokens.id_token, jwks, { issuer: authorizationIssuer, audience: clientId,
        algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'nonce'], clockTolerance: 5 });
      if (payload.nonce !== current.nonce || typeof payload.sub !== 'string' || !payload.sub ||
          (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) ||
          (payload.azp !== undefined && payload.azp !== clientId)) throw new Error('Unexpected identity claims');
      const next: SubscriptionCredential = { access: tokens.access_token,
        refresh: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : undefined,
        scope: typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : [],
        expiresAt, clientId, accountId: payload.sub };
      failure = 'storage-failed';
      await store.save(next, signal);
      if (attempt !== current) return;
      credential = next;
      models = [];
      finish(current);
      await loadModels();
    } catch { finish(current, failure); }
  }

  return {
    view, getAccessToken, signIn, loadModels, authorizationEvent,
    async restore() {
      try { credential = await store.read(); }
      catch { notice = 'storage-failed'; }
      publish();
      void loadModels();
    },
    cancel() { if (attempt) finish(attempt, 'authorization-cancelled'); },
  };
}
