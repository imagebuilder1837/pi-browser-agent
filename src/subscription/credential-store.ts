import type { Api, Model } from '@earendil-works/pi-ai';
import type { ModelOption } from '../providers/model-options.ts';

export interface AccountModelCatalog { accountId: string; checkedAt: number; models: ModelOption[] }
export interface ParameterModelCatalog { piVersion: string; checkedAt: number; lastModified: number; etag?: string; models: Model<Api>[] }

export interface SubscriptionRegistration {
  clientId: string;
  accountId: string;
  email?: string;
}

export interface SubscriptionCredential extends SubscriptionRegistration {
  access: string;
  refresh?: string;
  scope: string[];
  expiresAt: number;
  earliestRefreshAt?: number;
}

export type RevocationResult = 'revoked' | 'unconfirmed' | 'not-needed';

// Active credentials retain the original v1 shape and key.
export type SubscriptionRecord = SubscriptionCredential
  | { state: 'relogin'; registration: SubscriptionRegistration }
  | { state: 'signing-out'; registration: SubscriptionRegistration; credential?: SubscriptionCredential }
  | { state: 'signed-out'; registration: SubscriptionRegistration; revocation: RevocationResult };

export function credentialStore() {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pi-browser-agent-subscription', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('subscription');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Subscription storage is unavailable'));
  });
  async function read<T>(key: string): Promise<T | undefined> {
    const db = await database;
    return new Promise((resolve, reject) => {
      const request = db.transaction('subscription').objectStore('subscription').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function write(key: string, value: unknown, signal?: AbortSignal): Promise<void> {
    const db = await database;
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('subscription', 'readwrite', { durability: 'strict' });
      const abort = () => {
        try { tx.abort(); } catch { /* IndexedDB may already have settled the transaction. */ }
      };
      signal?.addEventListener('abort', abort, { once: true });
      const settled = () => signal?.removeEventListener('abort', abort);
      tx.oncomplete = () => { settled(); resolve(); };
      tx.onabort = () => { settled(); reject(tx.error); };
      const records = tx.objectStore('subscription');
      if (value === undefined) records.delete(key);
      else records.put(value, key);
    });
  }
  return {
    read: () => read<SubscriptionRecord>('credential'),
    save: (value: SubscriptionRecord, signal?: AbortSignal) => write('credential', value, signal),
    readAccountCatalog: () => read<AccountModelCatalog>('account-model-catalog'),
    saveAccountCatalog: (value: AccountModelCatalog, signal: AbortSignal) => write('account-model-catalog', value, signal),
    readParameterCatalog: () => read<ParameterModelCatalog>('parameter-model-catalog'),
    saveParameterCatalog: (value: ParameterModelCatalog) => write('parameter-model-catalog', value),
    authorizationPending: () => read<string | true>('authorization-pending'),
    beginAuthorization: (attemptId: string) => write('authorization-pending', attemptId),
    endAuthorization: () => write('authorization-pending', undefined),
    async hostId() {
      const existing = await read<string>('host-id');
      if (existing) return existing;
      const id = `urn:uuid:${crypto.randomUUID()}`;
      await write('host-id', id);
      return id;
    },
  };
}
