import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { AuthorizationEvent, AuthorizationTabRequest } from './authorization-tab.ts';
import { credentialStore, type AccountModelCatalog, type RevocationResult, type SubscriptionCredential,
  type SubscriptionRecord, type SubscriptionRegistration } from './credential-store.ts';
import { catalogIsFresh, listedModels, type ModelOption } from './model-options.ts';
import { authorizationIssuer, newCallbackAddress, subscriptionResource } from './openai-addresses.ts';
import { parameterCatalog } from './parameter-catalog.ts';
import { exchangeTokens, parseTokens, renewCredential, revokeCredential, subscriptionRequest } from './subscription-renewal.ts';

const dynamicClient = 'dynamic_agent_client';
const planScope = 'chatgpt.tokens.use.direct';
type SignInMode = 'sign-in' | 'enable-usage' | 'switch-account';
type RenewalErrorCode = 'storage-failed' | 'refresh-failed' | 'refresh-invalid';
export type SubscriptionAccessErrorCode = RenewalErrorCode | 'subscription-unavailable';
export class SubscriptionAccessError extends Error {
  readonly code: SubscriptionAccessErrorCode;
  constructor(code: SubscriptionAccessErrorCode) { super(code); this.code = code; }
}
type SubscriptionNotice = 'authorization-open-failed' | 'authorization-closed' | 'authorization-cancelled' |
  'authorization-timeout' | 'authorization-denied' | 'authorization-invalid' | 'authorization-interrupted' |
  'token-exchange-failed' | 'identity-failed' | 'models-empty' | RenewalErrorCode;
export interface SubscriptionView {
  status: 'signed-out' | 'connected' | 'missing-usage' | 'expired' | 'signing-out' | 'storage-unavailable';
  authorizing: boolean;
  authorizationNeedsConfirmation: boolean;
  account?: string;
  canSwitchAccount: boolean;
  signOut?: { local: 'pending' | 'cleared' | 'failed'; remote: RevocationResult | 'pending' };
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
  registration?: SubscriptionRegistration;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  exchanging: boolean;
  finishing: boolean;
}
interface Refresh {
  outcome: ReturnType<typeof renewCredential>;
  writes: AbortController;
  access?: Promise<string>;
}
type PendingSignOut = Extract<SubscriptionRecord, { state: 'signing-out' }>;
export const subscriptionSignedOut = new Error('Subscription signed out');
export interface SubscriptionRunAccess {
  getAccessToken(): Promise<string>;
  assertCanRequest(): void;
}

const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const secret = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));
const registrationOf = ({ clientId, accountId, email }: SubscriptionRegistration): SubscriptionRegistration => ({ clientId, accountId, email });

export function createSubscription(tabs: {
  open(input: AuthorizationTabRequest): Promise<unknown>;
  close(attemptId: string): Promise<unknown>;
  closeOrphan(attemptId: string): Promise<boolean>;
}, publish: () => void) {
  const store = credentialStore();
  const parameters = parameterCatalog(store, publish);
  let record: SubscriptionRecord | undefined;
  let runAuthorization = new AbortController();
  let restored = false;
  let attempt: Attempt | undefined;
  let authorizationNeedsConfirmation = false;
  let authorizationRecovery: Promise<void> | undefined;
  let refresh: Refresh | undefined;
  let refreshUncertain = false;
  let signOutTask: Promise<void> | undefined;
  let signOutRevocation: RevocationResult | undefined;
  let signOutFailed = false;
  let notice: SubscriptionNotice | undefined;
  let accountCatalog: AccountModelCatalog | undefined;
  let modelRequest: AbortController | undefined;

  const credential = () => record && !('state' in record) ? record : undefined;
  const registration = () => record && ('state' in record ? record.registration : registrationOf(record));
  function connectionStatus(): SubscriptionView['status'] {
    if (!restored) return 'storage-unavailable';
    if (!record) return 'signed-out';
    if ('state' in record) return record.state === 'relogin' ? 'expired' : record.state;
    return record.scope.includes(planScope) ? 'connected' : 'missing-usage';
  }
  function view(): SubscriptionView {
    const status = connectionStatus();
    const registered = registration();
    const state = record && 'state' in record ? record : undefined;
    const refreshingModels = !!modelRequest || parameters.refreshing();
    const empty = status === 'connected' && accountCatalog && accountCatalog.accountId === registered?.accountId && !accountCatalog.models.length;
    return { status, authorizing: !!attempt, authorizationNeedsConfirmation,
      notice: notice ?? (empty && !refreshingModels ? 'models-empty' : undefined),
      account: registered && (registered.email || `…${registered.accountId.slice(-8)}`),
      canSwitchAccount: state?.state === 'signed-out',
      signOut: state?.state === 'signed-out' ? { local: 'cleared', remote: state.revocation } : state?.state === 'signing-out'
        ? { local: signOutFailed ? 'failed' : 'pending', remote: signOutRevocation ?? (signOutFailed ? 'unconfirmed' : 'pending') } : undefined,
      models: status === 'connected' ? accountCatalog?.models ?? [] : [], refreshingModels };
  }
  function report(nextNotice: RenewalErrorCode) {
    notice = nextNotice;
    publish();
    return new SubscriptionAccessError(nextNotice);
  }
  async function saveRenewal(previous: SubscriptionCredential, current: Refresh) {
    const outcome = await current.outcome;
    const signal = current.writes.signal;
    signal.throwIfAborted();
    if (outcome.kind === 'uncertain') {
      refresh = undefined;
      refreshUncertain = true;
      throw report('refresh-failed');
    }
    const next: SubscriptionRecord = outcome.kind === 'rotated' ? outcome.credential :
      { state: 'relogin', registration: registrationOf(previous) };
    try { await store.save(next, signal); }
    catch { signal.throwIfAborted(); throw report('storage-failed'); }
    signal.throwIfAborted();
    record = next;
    refresh = undefined;
    refreshUncertain = false;
    if ('state' in next) throw report('refresh-invalid');
    if (notice === 'refresh-failed' || notice === 'storage-failed') notice = undefined;
    publish();
    if (!next.scope.includes(planScope)) throw new SubscriptionAccessError('subscription-unavailable');
    return next.access;
  }
  async function getAccessToken() {
    const previous = credential();
    if (!previous || connectionStatus() !== 'connected') throw new SubscriptionAccessError('subscription-unavailable');
    const now = Date.now();
    if (previous.expiresAt > now) return previous.access;
    if (!previous.refresh) {
      // An unrenewable record takes the same committed path as a rejected refresh.
      refresh ??= { outcome: Promise.resolve({ kind: 'invalid' }), writes: new AbortController() };
    } else if (!refresh) {
      if ((previous.earliestRefreshAt ?? 0) > now) throw report('refresh-failed');
      refresh = { outcome: renewCredential({ ...previous, refresh: previous.refresh }), writes: new AbortController() };
    }
    const current = refresh;
    return current.access ??= new Promise((resolve, reject) => {
      const signal = current.writes.signal;
      const stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      void saveRenewal(previous, current).finally(() => {
        signal.removeEventListener('abort', stop);
        current.access = undefined;
      }).then(resolve, reject);
    });
  }
  function runAccess(): SubscriptionRunAccess {
    // The captured authorization survives token rotation, but cannot be used after a new sign-in.
    const signal = runAuthorization.signal;
    function assertCanRequest() {
      signal.throwIfAborted();
      if (connectionStatus() !== 'connected') throw new SubscriptionAccessError('subscription-unavailable');
    }
    return { assertCanRequest, async getAccessToken() {
      assertCanRequest();
      return getAccessToken();
    } };
  }
  function cancelModelRequest() {
    modelRequest?.abort();
    modelRequest = undefined;
  }
  async function refreshAccountModels(force: boolean) {
    const accountId = credential()?.accountId;
    if (modelRequest || !accountId || connectionStatus() !== 'connected' ||
        (!force && accountCatalog?.accountId === accountId && catalogIsFresh(accountCatalog.checkedAt))) return;
    const current = modelRequest = new AbortController();
    publish();
    try {
      const access = await getAccessToken();
      current.signal.throwIfAborted();
      const response = await subscriptionRequest(`${subscriptionResource}/models`, { headers: { Authorization: `Bearer ${access}` } }, current.signal);
      if (!response.ok) return;
      const next = { accountId, models: listedModels(await response.json()), checkedAt: Date.now() };
      await store.saveAccountCatalog(next, current.signal);
      if (modelRequest === current) accountCatalog = next;
    } catch { /* Keep the last successful catalog. */ }
    finally { if (modelRequest === current) { modelRequest = undefined; publish(); } }
  }
  async function refreshModels(force = false) {
    await Promise.all([refreshAccountModels(force), parameters.refresh(force)]);
  }
  async function finish(current: Attempt, nextNotice?: SubscriptionNotice) {
    if (attempt !== current || current.finishing) return;
    current.finishing = true;
    clearTimeout(current.timer);
    current.controller.abort();
    try {
      await tabs.close(current.id);
      await store.endAuthorization();
    } catch {
      authorizationNeedsConfirmation = true;
      nextNotice = 'authorization-interrupted';
    }
    attempt = undefined;
    notice = nextNotice;
    publish();
  }
  async function signIn(mode: SignInMode = 'sign-in') {
    if (attempt || authorizationNeedsConfirmation) return;
    const status = connectionStatus();
    if (mode === 'enable-usage' ? status !== 'missing-usage' : mode === 'switch-account' ? !view().canSwitchAccount :
      status !== 'signed-out' && status !== 'expired') return;
    const current: Attempt = {
      id: crypto.randomUUID(), redirect: newCallbackAddress(), state: secret(), nonce: secret(), verifier: secret(),
      registration: mode === 'switch-account' ? undefined : registration(), controller: new AbortController(),
      timer: setTimeout(() => void finish(current, 'authorization-timeout'), 300000), exchanging: false, finishing: false,
    };
    attempt = current;
    notice = undefined;
    publish();
    let failure: SubscriptionNotice = 'storage-failed';
    try {
      const host = await store.hostId();
      current.controller.signal.throwIfAborted();
      await store.beginAuthorization(current.id);
      failure = 'authorization-open-failed';
      const authorize = new URL('/api/accounts/authorize', authorizationIssuer);
      authorize.search = new URLSearchParams({
        client_id: current.registration?.clientId ?? dynamicClient, ext_agent_host_id: host,
        response_type: 'code', redirect_uri: current.redirect,
        scope: `openid profile email offline_access resource.invoke ${planScope}`, resource: subscriptionResource,
        state: current.state, nonce: current.nonce, code_challenge_method: 'S256',
        code_challenge: base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(current.verifier)))),
      }).toString();
      if (!current.registration) authorize.searchParams.set('agent_name_hint', 'Pi Browser Agent');
      if (mode === 'enable-usage') authorize.searchParams.set('prompt', 'consent');
      current.controller.signal.throwIfAborted();
      await tabs.open({ attemptId: current.id, redirect: current.redirect, url: authorize.href });
    } catch { await finish(current, failure); }
  }
  async function authorizationEvent(event: AuthorizationEvent) {
    const current = attempt;
    if (!current) {
      if (authorizationNeedsConfirmation && event.kind === 'authorization-closed') await recoverAuthorization();
      return;
    }
    if (current.finishing || event.attemptId !== current.id) return;
    if (event.kind === 'authorization-closed') return finish(current, 'authorization-closed');
    if (current.exchanging || event.state !== current.state) return;
    if (event.denied) return finish(current, 'authorization-denied');
    const { code } = event;
    const clientId = event.clientId ?? current.registration?.clientId;
    if (event.ambiguousClientId || !code || !clientId || !/^[a-zA-Z0-9_-]{5,256}$/.test(clientId) || clientId === dynamicClient ||
        (current.registration && clientId !== current.registration.clientId)) return finish(current, 'authorization-invalid');
    current.exchanging = true;
    const signal = current.controller.signal;
    let failure: SubscriptionNotice = 'token-exchange-failed';
    try {
      const response = await exchangeTokens({ grant_type: 'authorization_code', client_id: clientId, code,
        code_verifier: current.verifier, redirect_uri: current.redirect }, signal);
      const receivedAt = Date.now();
      if (!response.ok) throw new Error('Token exchange failed');
      const tokens = await response.json();
      if (typeof tokens?.id_token !== 'string') throw new Error('Malformed token response');
      const access = parseTokens(tokens, receivedAt);
      failure = 'identity-failed';
      const jwks = createRemoteJWKSet(new URL(`${authorizationIssuer}/.well-known/jwks.json`), {
        [customFetch]: (url, options) => subscriptionRequest(url, options, AbortSignal.any([signal, options.signal])),
      });
      const { payload } = await jwtVerify(tokens.id_token, jwks, { issuer: authorizationIssuer, audience: clientId,
        algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'nonce'], clockTolerance: 5 });
      if (payload.nonce !== current.nonce || typeof payload.sub !== 'string' || !payload.sub ||
          (current.registration && payload.sub !== current.registration.accountId) ||
          (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) ||
          (payload.azp !== undefined && payload.azp !== clientId)) throw new Error('Unexpected identity claims');
      const email = payload.email_verified === true && typeof payload.email === 'string' ? payload.email : current.registration?.email;
      const next: SubscriptionCredential = { ...access, clientId, accountId: payload.sub, email };
      failure = 'storage-failed';
      await store.save(next, signal);
      record = next;
      runAuthorization.abort(new SubscriptionAccessError('subscription-unavailable'));
      runAuthorization = new AbortController();
      cancelModelRequest();
      signOutRevocation = undefined;
      await finish(current);
      void refreshModels(true);
    } catch { await finish(current, failure); }
  }
  async function clearSignedOut(pending: PendingSignOut, revocation: RevocationResult) {
    const next = { state: 'signed-out', registration: pending.registration, revocation } as const;
    try { await store.save(next); record = next; }
    catch { signOutFailed = true; }
  }
  function signOut() {
    if (signOutTask) return signOutTask;
    const registered = registration();
    if (attempt || !registered || connectionStatus() === 'signed-out' || !restored) return;
    const existing = record && 'state' in record && record.state === 'signing-out' ? record : undefined;
    const pending: PendingSignOut = existing ?? { state: 'signing-out', registration: registered, credential: credential() };
    record = pending;
    signOutFailed = false;
    notice = undefined;
    runAuthorization.abort(subscriptionSignedOut);
    refresh?.writes.abort(subscriptionSignedOut);
    cancelModelRequest();
    signOutTask = (async () => {
      if (!signOutRevocation) {
        try { await store.save(pending); }
        catch { signOutFailed = true; return; }
        signOutRevocation = pending.credential ? await revokeCredential(pending.credential, refreshUncertain, refresh?.outcome) : 'not-needed';
      }
      refresh = undefined;
      refreshUncertain = false;
      await clearSignedOut(pending, signOutRevocation);
    })().finally(() => { signOutTask = undefined; publish(); });
    publish();
    return signOutTask;
  }

  function recoverAuthorization(confirmClosed = false) {
    const recovery = (authorizationRecovery ?? Promise.resolve()).then(async () => {
      if (attempt) return;
      try {
        const pending = await store.authorizationPending();
        if (attempt) return;
        if (!pending) {
          if (!authorizationNeedsConfirmation) return;
          authorizationNeedsConfirmation = false;
          notice = 'authorization-interrupted';
        } else {
          authorizationNeedsConfirmation = true;
          if (confirmClosed || typeof pending === 'string' && await tabs.closeOrphan(pending)) {
            await store.endAuthorization();
            authorizationNeedsConfirmation = false;
            notice = 'authorization-interrupted';
          }
        }
      } catch { notice = 'storage-failed'; authorizationNeedsConfirmation = true; }
      publish();
    }).finally(() => { if (authorizationRecovery === recovery) authorizationRecovery = undefined; });
    return authorizationRecovery = recovery;
  }

  return {
    view, getAccessToken, runAccess, signIn, refreshModels, parameterModels: parameters.models, authorizationEvent, signOut, recoverAuthorization,
    async restore() {
      try { record = await store.read(); restored = true; }
      catch { notice = 'storage-failed'; }
      await recoverAuthorization();
      if (record && 'state' in record && record.state === 'signing-out') {
        signOutRevocation = 'unconfirmed';
        await clearSignedOut(record, signOutRevocation);
      }
      await Promise.all([parameters.ready, store.readAccountCatalog().then(value => { accountCatalog = value; }).catch(() => {})]);
      publish();
    },
    confirmAuthorizationClosed() {
      if (authorizationNeedsConfirmation) return recoverAuthorization(true);
    },
    cancel() { if (attempt) return finish(attempt, 'authorization-cancelled'); },
  };
}
