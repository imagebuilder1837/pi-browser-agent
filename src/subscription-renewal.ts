import type { RevocationResult, SubscriptionCredential } from './credential-store.ts';
import { authorizationIssuer, subscriptionResource } from './openai-addresses.ts';

const tokenEndpoint = `${authorizationIssuer}/api/accounts/oauth/token`;
const terminalCodes = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused']);
type TokenResponse = { access_token?: unknown; refresh_token?: unknown; scope?: unknown;
  token_type?: unknown; expires_in?: unknown; earliest_refresh_at?: unknown; id_token?: unknown };

type Renewal = { kind: 'rotated'; credential: SubscriptionCredential } | { kind: 'invalid' } | { kind: 'uncertain' };

export function subscriptionRequest(target: RequestInfo | URL, init: RequestInit = {}, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000);
  return fetch(target, { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

export function exchangeTokens(fields: Record<string, string>, signal?: AbortSignal) {
  return subscriptionRequest(tokenEndpoint, { method: 'POST', body: new URLSearchParams({ ...fields, resource: subscriptionResource }) }, signal);
}

export function parseTokens(tokens: TokenResponse, receivedAt: number, previous?: SubscriptionCredential) {
  const { access_token: access, refresh_token: refresh, expires_in: lifetime, earliest_refresh_at: earliest } = tokens;
  if (typeof access !== 'string' || !access || String(tokens.token_type).toLowerCase() !== 'bearer' ||
      typeof lifetime !== 'number' || !Number.isFinite(lifetime) || lifetime <= 0 ||
      (previous && (typeof refresh !== 'string' || !refresh))) throw new Error('Malformed token response');
  const earliestRefreshAt = typeof earliest === 'number' ? earliest * 1000 : typeof earliest === 'string' ? Date.parse(earliest) : NaN;
  return { access, refresh: typeof refresh === 'string' && refresh ? refresh : undefined,
    scope: typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : previous?.scope ?? [],
    expiresAt: receivedAt + lifetime * 1000, earliestRefreshAt: Number.isFinite(earliestRefreshAt) ? earliestRefreshAt : undefined };
}

export async function renewCredential(previous: SubscriptionCredential & { refresh: string }): Promise<Renewal> {
  try {
    const response = await exchangeTokens({ grant_type: 'refresh_token', client_id: previous.clientId, refresh_token: previous.refresh });
    const receivedAt = Date.now();
    if (response.ok) return { kind: 'rotated', credential: { ...previous, ...parseTokens(await response.json(), receivedAt, previous) } };
    if (response.status >= 400 && response.status < 500) {
      const { error } = await response.json();
      if (terminalCodes.has(typeof error === 'string' ? error : error?.code)) return { kind: 'invalid' };
    }
  } catch { /* The service may have accepted the refresh before the response was lost. */ }
  return { kind: 'uncertain' };
}

export async function revokeCredential(credential: SubscriptionCredential, uncertain: boolean, renewal?: Promise<Renewal>): Promise<RevocationResult> {
  if (renewal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Renewal>(resolve => { timer = setTimeout(() => resolve({ kind: 'uncertain' }), 5000); });
    const latest = await Promise.race([renewal, deadline]).finally(() => clearTimeout(timer));
    if (latest.kind === 'rotated') { credential = latest.credential; uncertain = false; }
    if (latest.kind === 'uncertain') uncertain = true;
  }
  if (!credential.refresh) return 'unconfirmed';
  try {
    const response = await subscriptionRequest(`${authorizationIssuer}/api/accounts/oauth/revoke`, {
      method: 'POST', body: new URLSearchParams({ token: credential.refresh, token_type_hint: 'refresh_token', client_id: credential.clientId }),
    }, AbortSignal.timeout(10000));
    return response.ok && !uncertain ? 'revoked' : 'unconfirmed';
  } catch { return 'unconfirmed'; }
}
