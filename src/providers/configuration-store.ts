import type { Configuration, ProviderRename } from './configuration.ts';

const storeName = 'settings';
const storageKey = 'configuration';
type SavedConfiguration = Configuration & { pendingRename?: ProviderRename };
export interface ConfigurationStore {
  read(): Promise<SavedConfiguration | undefined>;
  save(configuration: SavedConfiguration): Promise<void>;
}

export function configurationStore(): ConfigurationStore {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pi-browser-agent-configuration', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Configuration storage is unavailable'));
  });
  return {
    async read(): Promise<SavedConfiguration | undefined> {
      const db = await database;
      return new Promise((resolve, reject) => {
        const request = db.transaction(storeName).objectStore(storeName).get(storageKey);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },
    async save(configuration: SavedConfiguration): Promise<void> {
      const db = await database;
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite', { durability: 'strict' });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.objectStore(storeName).put(configuration, storageKey);
      });
    },
  };
}
