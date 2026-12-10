import type { StoredCredential } from '../providers/contracts.ts';

export interface SubscriptionRegistration {
  clientId: string;
  accountId: string;
  email?: string;
}
export interface SubscriptionCredential extends SubscriptionRegistration, Extract<StoredCredential, { type: 'oauth' }> {
  scope: string[];
  earliestRefreshAt?: number;
}
export type RevocationResult = 'revoked' | 'unconfirmed' | 'not-needed';
type SigningOut = { state: 'signing-out'; registration: SubscriptionRegistration };
type Cleared = { state: 'relogin'; registration: SubscriptionRegistration }
  | { state: 'signed-out'; registration: SubscriptionRegistration; revocation: RevocationResult };
export type SubscriptionState = SigningOut | Cleared;
export interface SubscriptionStore {
  read(): Promise<SubscriptionState | undefined>;
  saveSigningOut(state: SigningOut): Promise<void>;
  clearCredential(state: Cleared, signal?: AbortSignal): Promise<void>;
  authorizationPending(): Promise<string | undefined>;
  beginAuthorization(attemptId: string): Promise<void>;
  endAuthorization(): Promise<void>;
  hostId(): Promise<string>;
}
