import type { ConfigurationStore } from '../providers/configuration-store.ts';
import { emptyConfiguration, updateConfiguration, type ConfigurationChange, type ProviderRename } from '../providers/configuration.ts';
import { subscriptionProviderId } from '../providers/model-options.ts';
import { createSessions, type SessionOptions } from './sessions.ts';

export function createProviderSessions(store: ConfigurationStore, options: Omit<SessionOptions, 'isModelChoiceCurrent'>) {
  let configuration = emptyConfiguration();
  let available = false;
  let pendingRename: ProviderRename | undefined;
  // A panel can finish saving its draft after a rename and still submit the old selection.
  let providerRevision = 0;
  const sessions = createSessions({ ...options,
    isModelChoiceCurrent: ({ model: { provider }, providerRevision: revision }) => provider === subscriptionProviderId ||
      (provider !== pendingRename?.from && revision === providerRevision),
  });

  async function finishRename() {
    if (!pendingRename) return;
    try {
      await sessions.renameProvider(pendingRename);
      await store.save(configuration);
      pendingRename = undefined;
    } finally { options.changed(); }
  }

  const restored = store.read().then(async saved => {
    if (saved) {
      const { pendingRename: rename, ...fields } = saved;
      configuration = fields;
      pendingRename = rename;
    }
    available = true;
    await finishRename();
  }).catch(() => {});
  let pending = restored;

  function withConfiguration<T>(operation: () => T | Promise<T>) {
    const result = pending.then(async () => {
      if (!available) throw new Error('Configuration storage is unavailable');
      await finishRename();
      return operation();
    });
    pending = result.then(() => {}, () => {});
    return result;
  }

  return {
    ready: Promise.all([restored, sessions.ready]),
    currentConfiguration: () => configuration,
    providerRevision: () => providerRevision,
    readConfiguration: () => withConfiguration(() => configuration),
    changeConfiguration: (change: ConfigurationChange) => withConfiguration(async () => {
      const result = updateConfiguration(configuration, change);
      if (result.configuration) {
        // Commit the redo record with the new configuration before rewriting any Sessions.
        const { rename } = result;
        await store.save(rename ? { ...result.configuration, pendingRename: rename } : result.configuration);
        configuration = result.configuration;
        if (rename) providerRevision++;
        pendingRename = rename;
        if (rename) await finishRename();
        else options.changed();
      }
      return result;
    }),
    command: sessions.command,
    disconnect: sessions.disconnect,
    views: sessions.views,
  };
}
