import { emptyConfiguration, updateConfiguration, type Configuration, type ConfigurationChange,
  type ConfigurationResult, type ProviderRename } from './configuration.ts';

const storeName = 'settings';
const storageKey = 'configuration';

function configurationStore() {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pi-browser-agent-configuration', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Configuration storage is unavailable'));
  });
  return {
    async read(): Promise<Configuration | undefined> {
      const db = await database;
      return new Promise((resolve, reject) => {
        const request = db.transaction(storeName).objectStore(storeName).get(storageKey);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },
    async save(configuration: Configuration): Promise<void> {
      const db = await database;
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.objectStore(storeName).put(configuration, storageKey);
      });
    },
  };
}
export const configurationPort = 'configuration';
export type ConfigurationMessage = { kind: 'configuration'; configuration: Configuration }
  | { kind: 'configuration-result'; result: ConfigurationResult }
  | { kind: 'configuration-unavailable' };

export function configurationRuntime(changed: (rename?: ProviderRename) => void | Promise<void>) {
  // Offscreen has IndexedDB and runtime messaging; extension storage is available to the service worker and UI.
  const store = configurationStore();
  let configuration = emptyConfiguration();
  let available = false;
  const ready = store.read().then(saved => {
    configuration = saved ?? configuration;
    available = true;
  }).catch(() => {});
  let pending = ready;

  function connect(port: chrome.runtime.Port) {
    if (port.name !== configurationPort || port.sender?.id !== chrome.runtime.id ||
        port.sender.url !== chrome.runtime.getURL('settings.html')) return false;
    function send(message: ConfigurationMessage) {
      try { port.postMessage(message); } catch { /* The settings page closed. */ }
    }
    void pending.then(() => send(available ? { kind: 'configuration', configuration } : { kind: 'configuration-unavailable' }));
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
    port.onMessage.addListener((change: ConfigurationChange) => {
      pending = pending.then(async () => {
        if (!available) return send({ kind: 'configuration-unavailable' });
        const result = updateConfiguration(configuration, change);
        if (result.configuration) {
          await store.save(result.configuration);
          configuration = result.configuration;
          await changed(result.rename);
        }
        send({ kind: 'configuration-result', result });
      }).catch(() => send({ kind: 'configuration-unavailable' }));
    });
    return true;
  }
  return { ready, current: () => configuration, connect };
}
