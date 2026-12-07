export interface SubscriptionCredential {
  access: string;
  refresh?: string;
  scope: string[];
  expiresAt: number;
  clientId: string;
  accountId: string;
}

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
      const tx = db.transaction('subscription', 'readwrite');
      const abort = () => {
        try { tx.abort(); } catch { /* IndexedDB may already have settled the transaction. */ }
      };
      signal?.addEventListener('abort', abort, { once: true });
      const settled = () => signal?.removeEventListener('abort', abort);
      tx.oncomplete = () => { settled(); resolve(); };
      tx.onabort = () => { settled(); reject(tx.error); };
      tx.objectStore('subscription').put(value, key);
    });
  }
  return {
    read: () => read<SubscriptionCredential>('credential'),
    save: (value: SubscriptionCredential, signal: AbortSignal) => write('credential', value, signal),
    async hostId() {
      const existing = await read<string>('host-id');
      if (existing) return existing;
      const id = `urn:uuid:${crypto.randomUUID()}`;
      await write('host-id', id);
      return id;
    },
  };
}
