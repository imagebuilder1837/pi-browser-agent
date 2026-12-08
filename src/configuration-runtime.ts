import { emptyConfiguration, updateConfiguration, type Configuration, type ConfigurationChange,
  type ConfigurationResult, type ProviderRename } from './configuration.ts';

const storeName = 'settings';
const storageKey = 'configuration';
type SavedConfiguration = Configuration & { pendingRename?: ProviderRename };

function configurationStore() {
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
export const configurationPort = 'configuration';
export type ConfigurationMessage = { kind: 'configuration'; configuration: Configuration }
  | { kind: 'configuration-result'; result: ConfigurationResult }
  | { kind: 'configuration-unavailable' };

export function configurationRuntime(renameProvider: (rename: ProviderRename) => Promise<void>, changed: () => void) {
  const store = configurationStore();
  let configuration = emptyConfiguration();
  let available = false;
  let pendingRename: ProviderRename | undefined;
  // A panel can finish saving its draft after a rename and still submit the old selection.
  let providerRevision = 0;

  async function finishRename() {
    if (!pendingRename) return;
    try {
      await renameProvider(pendingRename);
      await store.save(configuration);
      pendingRename = undefined;
    } finally { changed(); }
  }

  const ready = store.read().then(async saved => {
    if (saved) {
      const { pendingRename: rename, ...fields } = saved;
      configuration = fields;
      pendingRename = rename;
    }
    available = true;
    await finishRename();
  }).catch(() => {});
  let pending = ready;

  function ordered(operation: () => Promise<void>, unavailable: () => void) {
    pending = pending.then(operation).catch(unavailable);
  }

  function connect(port: chrome.runtime.Port) {
    if (port.name !== configurationPort || port.sender?.id !== chrome.runtime.id ||
        port.sender.url !== chrome.runtime.getURL('settings.html')) return false;
    function send(message: ConfigurationMessage) {
      try { port.postMessage(message); } catch { /* The settings page closed. */ }
    }
    const unavailable = () => send({ kind: 'configuration-unavailable' });
    ordered(async () => {
      if (!available) return unavailable();
      await finishRename();
      send({ kind: 'configuration', configuration });
    }, unavailable);
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
    port.onMessage.addListener((change: ConfigurationChange) => {
      ordered(async () => {
        if (!available) return unavailable();
        await finishRename();
        const result = updateConfiguration(configuration, change);
        if (result.configuration) {
          // Commit the redo record with the new configuration before rewriting any Sessions.
          const { rename } = result;
          await store.save(rename ? { ...result.configuration, pendingRename: rename } : result.configuration);
          configuration = result.configuration;
          if (rename) providerRevision++;
          pendingRename = rename;
          if (rename) await finishRename();
          else changed();
        }
        send({ kind: 'configuration-result', result });
      }, unavailable);
    });
    return true;
  }
  return { ready, current: () => configuration, connect, providerRevision: () => providerRevision,
    isCurrentProvider: (provider: string, revision: number) => provider !== pendingRename?.from && revision === providerRevision };
}
