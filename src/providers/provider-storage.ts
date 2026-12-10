import { subscriptionProviderId } from '../subscription/openai-addresses.ts';
import type { SubscriptionState, SubscriptionStore } from '../subscription/subscription-state.ts';
import { customProvider, type Configuration } from './configuration.ts';
import type { CredentialStore, ModelsStore, StoredCredential } from './contracts.ts';

export interface ConfigurationStore {
  read(): Promise<Configuration | undefined>;
  save(configuration: Configuration): Promise<void>;
}

const configurationKey = 'settings';
const stores = ['configuration', 'credentials', 'models', 'subscription'] as const;
type StoreName = typeof stores[number];

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function providerStorage() {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pi-browser-agent-providers', 1);
    request.onupgradeneeded = () => stores.forEach(store => request.result.createObjectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Provider storage is unavailable'));
  });
  async function read<T>(store: StoreName, key: string, signal?: AbortSignal): Promise<T | undefined> {
    const db = await database;
    signal?.throwIfAborted();
    const entry = await result(db.transaction(store).objectStore(store).get(key));
    signal?.throwIfAborted();
    return entry;
  }
  async function write(names: StoreName | StoreName[], operation: (tx: IDBTransaction) => void | Promise<void>, signal?: AbortSignal) {
    const db = await database;
    signal?.throwIfAborted();
    const tx = db.transaction(names, 'readwrite', { durability: 'strict' });
    const abort = () => { try { tx.abort(); } catch { /* The transaction already settled. */ } };
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(signal?.aborted ? signal.reason : tx.error);
    });
    void committed.catch(() => {});
    signal?.addEventListener('abort', abort, { once: true });
    try { await operation(tx); await committed; }
    catch (error) { abort(); throw error; }
    finally { signal?.removeEventListener('abort', abort); }
  }
  function put(store: StoreName, key: string, value: unknown, signal?: AbortSignal) {
    return write(store, tx => {
      if (value === undefined) tx.objectStore(store).delete(key);
      else tx.objectStore(store).put(value, key);
    }, signal);
  }

  const turns = new Map<string, Promise<void>>();
  function modify<T>(id: string, operation: () => Promise<T>, signal?: AbortSignal) {
    const next = (turns.get(id) ?? Promise.resolve()).then(() => {
      signal?.throwIfAborted();
      return operation();
    });
    const tail = next.then(() => {}, () => {});
    turns.set(id, tail);
    void tail.then(() => { if (turns.get(id) === tail) turns.delete(id); });
    return next;
  }
  const credentials: CredentialStore = {
    read: (id, options) => read('credentials', id, options?.signal),
    async list(options) {
      const db = await database;
      options?.signal?.throwIfAborted();
      const store = db.transaction('credentials').objectStore('credentials');
      const [keys, entries] = await Promise.all([result(store.getAllKeys()), result(store.getAll())]);
      options?.signal?.throwIfAborted();
      return keys.map((key, index) => ({ providerId: String(key), type: entries[index].type }));
    },
    modify: (id, action, options) => modify(id, async () => {
      const previous = await credentials.read(id, options);
      const next = await action(previous);
      if (next !== undefined) await put('credentials', id, next, options?.signal);
      return next ?? previous;
    }, options?.signal),
    delete: (id, options) => modify(id, () => put('credentials', id, undefined, options?.signal), options?.signal),
  };
  const models: ModelsStore = {
    read: (id, options) => read('models', id, options?.signal),
    write: (id, entry, options) => put('models', id, entry, options?.signal),
    delete: (id, options) => put('models', id, undefined, options?.signal),
  };
  const configuration: ConfigurationStore = {
    async read() {
      const tx = (await database).transaction(['configuration', 'credentials']);
      const saved: Configuration | undefined = await result(tx.objectStore('configuration').get(configurationKey));
      if (!saved) return;
      const keys = tx.objectStore('credentials');
      const providers = await Promise.all(Object.entries(saved.providers).map(async ([id, provider]) => {
        if (!customProvider(provider)) return [id, provider] as const;
        const credential: StoredCredential | undefined = await result(keys.get(id));
        return [id, credential?.type === 'api_key' ? { ...provider, apiKey: credential.key } : provider] as const;
      }));
      return { ...saved, providers: Object.fromEntries(providers) };
    },
    save: configuration => write(['configuration', 'credentials'], async tx => {
      // A configured custom Key and its destination must become durable together.
      const configStore = tx.objectStore('configuration');
      const keys = tx.objectStore('credentials');
      const previous: Configuration | undefined = await result(configStore.get(configurationKey));
      for (const [id, provider] of Object.entries(previous?.providers ?? {})) {
        if (customProvider(provider) && !Object.hasOwn(configuration.providers, id)) keys.delete(id);
      }
      const providers = Object.entries(configuration.providers).map(([id, provider]) => {
        if (!customProvider(provider)) return [id, provider] as const;
        const { apiKey, ...fields } = provider;
        if (apiKey) keys.put({ type: 'api_key', key: apiKey }, id);
        else keys.delete(id);
        return [id, fields] as const;
      });
      configStore.put({ ...configuration, providers: Object.fromEntries(providers) }, configurationKey);
    }),
  };
  const subscription: SubscriptionStore = {
    read: () => read<SubscriptionState>('subscription', 'state'),
    saveSigningOut: state => put('subscription', 'state', state),
    clearCredential: (state, signal) => modify(subscriptionProviderId, () => write(['subscription', 'credentials'], tx => {
      // Recovery must see both the cleared credential and its replacement state, or neither.
      tx.objectStore('credentials').delete(subscriptionProviderId);
      tx.objectStore('subscription').put(state, 'state');
    }, signal), signal),
    authorizationPending: () => read('subscription', 'authorization-pending'),
    beginAuthorization: id => put('subscription', 'authorization-pending', id),
    endAuthorization: () => put('subscription', 'authorization-pending', undefined),
    async hostId() {
      const existing = await read<string>('subscription', 'host-id');
      if (existing) return existing;
      const id = `urn:uuid:${crypto.randomUUID()}`;
      await put('subscription', 'host-id', id);
      return id;
    },
  };
  return { configuration, credentials, models, subscription };
}
