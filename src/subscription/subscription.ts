import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { AuthorizationEvent, AuthorizationTabRequest } from './authorization-tab.ts';
import type { CredentialStore } from '../providers/contracts.ts';
import { authorizationIssuer, newCallbackAddress, subscriptionProviderId, subscriptionResource } from './openai-addresses.ts';
import { openAISubscriptionProvider } from './openai-provider.ts';
import { exchangeTokens, parseTokens, renewCredential, revokeCredential, subscriptionRequest } from './renewal.ts';
import type { RevocationResult, SubscriptionCredential, SubscriptionRegistration, SubscriptionState,
  SubscriptionStore } from './subscription-state.ts';

const dynamicClient = 'dynamic_agent_client';
const planScope = 'chatgpt.tokens.use.direct';
type SignInMode = 'sign-in' | 'enable-usage' | 'switch-account';
type RenewalErrorCode = 'storage-failed' | 'refresh-failed' | 'refresh-invalid';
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
  access?: Promise<string | undefined>;
}

const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const secret = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));
const isCredential = (entry: SubscriptionCredential | SubscriptionState | undefined): entry is SubscriptionCredential =>
  entry !== undefined && 'type' in entry;
const registrationOf = ({ clientId, accountId, email }: SubscriptionRegistration): SubscriptionRegistration => ({ clientId, accountId, email });

export function createSubscription({ tabs, store, credentials, publish, requestModelRefresh, transport = fetch }: {
  tabs: {
    open(input: AuthorizationTabRequest): Promise<unknown>;
    close(attemptId: string): Promise<unknown>;
    closeOrphan(attemptId: string): Promise<boolean>;
  };
  store: SubscriptionStore;
  credentials: CredentialStore;
  publish(): void;
  requestModelRefresh(): void;
  transport?: typeof fetch;
}) {
  let record: SubscriptionCredential | SubscriptionState | undefined;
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
  let revoking: SubscriptionCredential | undefined;

  const saveCredential = (next: SubscriptionCredential, signal: AbortSignal) =>
    credentials.modify(subscriptionProviderId, async () => next, { signal });

  const credential = () => isCredential(record) ? record : undefined;
  const registration = () => isCredential(record) ? registrationOf(record) : record?.registration;
  function connectionStatus(): SubscriptionView['status'] {
    if (!restored) return 'storage-unavailable';
    if (!record) return 'signed-out';
    if (!isCredential(record)) return record.state === 'relogin' ? 'expired' : record.state;
    return record.scope.includes(planScope) ? 'connected' : 'missing-usage';
  }
  function view(): SubscriptionView {
    const status = connectionStatus();
    const registered = registration();
    const state = isCredential(record) ? undefined : record;
    const refreshingModels = catalog.refreshing();
    return { status, authorizing: !!attempt, authorizationNeedsConfirmation,
      notice: notice ?? (catalog.empty() && !refreshingModels ? 'models-empty' : undefined),
      account: registered && (registered.email || `…${registered.accountId.slice(-8)}`),
      canSwitchAccount: state?.state === 'signed-out',
      signOut: state?.state === 'signed-out' ? { local: 'cleared', remote: state.revocation } : state?.state === 'signing-out'
        ? { local: signOutFailed ? 'failed' : 'pending', remote: signOutRevocation ?? (signOutFailed ? 'unconfirmed' : 'pending') } : undefined,
      refreshingModels };
  }
  function report(nextNotice: RenewalErrorCode) {
    notice = nextNotice;
    publish();
    return new Error(nextNotice);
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
    const next = outcome.kind === 'rotated' ? outcome.credential : { state: 'relogin', registration: registrationOf(previous) } as const;
    try {
      if (isCredential(next)) await saveCredential(next, signal);
      else await store.clearCredential(next, signal);
    } catch { signal.throwIfAborted(); throw report('storage-failed'); }
    signal.throwIfAborted();
    record = next;
    refresh = undefined;
    refreshUncertain = false;
    if (!isCredential(next)) throw report('refresh-invalid');
    if (notice === 'refresh-failed' || notice === 'storage-failed') notice = undefined;
    publish();
    return next.scope.includes(planScope) ? next.access : undefined;
  }
  async function getAccessToken(signal: AbortSignal) {
    signal.throwIfAborted();
    const previous = credential();
    if (!previous || connectionStatus() !== 'connected') return;
    const now = Date.now();
    if (previous.expires > now) return previous.access;
    if (!previous.refresh) {
      // An unrenewable record takes the same committed path as a rejected refresh.
      refresh ??= { outcome: Promise.resolve({ kind: 'invalid' }), writes: new AbortController() };
    } else if (!refresh) {
      if ((previous.earliestRefreshAt ?? 0) > now) throw report('refresh-failed');
      refresh = { outcome: renewCredential(previous, transport), writes: new AbortController() };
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
  const catalog = openAISubscriptionProvider({
    account: () => connectionStatus() === 'connected' ? credential()?.accountId : undefined,
    accessToken: getAccessToken, publish, transport,
  });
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
        code_verifier: current.verifier, redirect_uri: current.redirect }, signal, transport);
      const receivedAt = Date.now();
      if (!response.ok) throw new Error('Token exchange failed');
      const tokens = await response.json();
      if (typeof tokens?.id_token !== 'string') throw new Error('Malformed token response');
      const access = parseTokens(tokens, receivedAt);
      failure = 'identity-failed';
      const jwks = createRemoteJWKSet(new URL(`${authorizationIssuer}/.well-known/jwks.json`), {
        [customFetch]: (url, options) => subscriptionRequest(url, options, AbortSignal.any([signal, options.signal]), transport),
      });
      const { payload } = await jwtVerify(tokens.id_token, jwks, { issuer: authorizationIssuer, audience: clientId,
        algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'nonce'], clockTolerance: 5 });
      if (payload.nonce !== current.nonce || typeof payload.sub !== 'string' || !payload.sub ||
          (current.registration && payload.sub !== current.registration.accountId) ||
          (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) ||
          (payload.azp !== undefined && payload.azp !== clientId)) throw new Error('Unexpected identity claims');
      const email = payload.email_verified === true && typeof payload.email === 'string' ? payload.email : current.registration?.email;
      const next: SubscriptionCredential = { ...access, type: 'oauth', clientId, accountId: payload.sub, email };
      failure = 'storage-failed';
      await saveCredential(next, signal);
      record = next;
      signOutRevocation = undefined;
      await finish(current);
      requestModelRefresh();
    } catch { await finish(current, failure); }
  }
  async function clearSignedOut(registration: SubscriptionRegistration, revocation: RevocationResult) {
    const next = { state: 'signed-out', registration, revocation } as const;
    try {
      await store.clearCredential(next);
      record = next;
    } catch { signOutFailed = true; }
  }
  function signOut() {
    if (signOutTask) return signOutTask;
    const registered = registration();
    if (attempt || !registered || connectionStatus() === 'signed-out' || !restored) return;
    revoking ??= credential();
    const pending = { state: 'signing-out', registration: registered } as const;
    record = pending;
    signOutFailed = false;
    notice = undefined;
    refresh?.writes.abort();
    signOutTask = (async () => {
      if (!signOutRevocation) {
        try { await store.saveSigningOut(pending); }
        catch { signOutFailed = true; return; }
        signOutRevocation = revoking ? await revokeCredential(revoking, refreshUncertain, refresh?.outcome, transport) : 'not-needed';
        revoking = undefined;
      }
      refresh = undefined;
      refreshUncertain = false;
      await clearSignedOut(registered, signOutRevocation);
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
          if (confirmClosed || await tabs.closeOrphan(pending)) {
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
    view, provider: catalog.provider, signIn, authorizationEvent, signOut, recoverAuthorization,
    async restore() {
      try {
        const saved = await store.read();
        if (saved?.state === 'signing-out') {
          // A durable logout marker takes precedence over tokens left behind by an interrupted logout.
          record = saved;
          signOutRevocation = 'unconfirmed';
          await clearSignedOut(saved.registration, signOutRevocation);
        } else {
          const stored = await credentials.read(subscriptionProviderId);
          record = stored?.type === 'oauth' ? stored as SubscriptionCredential : saved;
        }
        restored = true;
      } catch { notice = 'storage-failed'; }
      await recoverAuthorization();
      publish();
    },
    confirmAuthorizationClosed() {
      if (authorizationNeedsConfirmation) return recoverAuthorization(true);
    },
    cancel() { if (attempt) return finish(attempt, 'authorization-cancelled'); },
  };
}
