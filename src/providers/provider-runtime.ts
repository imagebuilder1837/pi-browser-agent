import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import type { ModelRequestError, RunModel } from '../session/run.ts';
import { subscriptionProviderId } from '../subscription/openai-addresses.ts';
import type { createSubscription } from '../subscription/subscription.ts';
import { customProvider, defaultModelParameters, emptyConfiguration, mergeModelParameters, subscriptionOverrides,
  updateConfiguration, type Configuration, type ConfigurationChange, type ProviderApi } from './configuration.ts';
import type { CredentialStore, ModelChoice, ModelRef, ModelsStore } from './contracts.ts';
import type { ConfigurationStore } from './provider-storage.ts';

// The SDK needs a key even for anonymous requests. Configured keys cannot contain spaces.
const anonymousKey = 'pi browser anonymous';

export function createProviderRuntime({ store, credentials, modelsStore, subscription, changed, transport = fetch }: {
  store: ConfigurationStore;
  credentials: CredentialStore;
  modelsStore: ModelsStore;
  subscription: Pick<ReturnType<typeof createSubscription>, 'provider' | 'restore'>;
  changed(): void;
  transport?: typeof fetch;
}) {
  const models = createModels({ modelsStore, credentials: { ...credentials,
    // The subscription adapter reads the OAuth record itself to apply browser renewal and revocation policy.
    async read(id, options) { return id === subscriptionProviderId ? undefined : credentials.read(id, options); },
  } });
  let configuration = emptyConfiguration();
  const destinations = new Map<string, { api: ProviderApi; baseUrl: string }>();

  function applyConfiguration(next: Configuration) {
    for (const id of destinations.keys()) {
      if (!Object.hasOwn(next.providers, id)) {
        destinations.delete(id);
        models.deleteProvider(id);
      }
    }
    for (const [id, provider] of Object.entries(next.providers)) {
      if (!customProvider(provider) || provider === configuration.providers[id]) continue;
      const { api, baseUrl, name } = provider;
      const current = destinations.get(id);
      if (current?.api !== api || current.baseUrl !== baseUrl) destinations.set(id, { api, baseUrl });
      models.setProvider(createProvider({ id, name, baseUrl, api: api === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi(),
        models: provider.models.map(model => mergeModelParameters({ ...defaultModelParameters(), id: model.id,
          name: model.id, provider: id, api, baseUrl }, model)),
        auth: { apiKey: { name: 'API Key', resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key ?? anonymousKey } }) } },
      }));
    }
    configuration = next;
  }
  const ready = (async () => {
    await subscription.restore();
    const saved = await store.read();
    models.setProvider(subscription.provider(() => subscriptionOverrides(configuration)));
    if (saved) applyConfiguration(saved);
    await models.refresh({ allowNetwork: false });
  })();
  let writes = Promise.resolve();
  function changeConfiguration(change: ConfigurationChange) {
    const operation = writes.then(async () => {
      await ready;
      const result = updateConfiguration(configuration, change);
      if (result.configuration) {
        await store.save(result.configuration);
        applyConfiguration(result.configuration);
        changed();
      }
      return result;
    });
    writes = operation.then(() => {}, () => {});
    return operation;
  }

  let refreshing: Promise<void> | undefined;
  function refreshModels(force = false) {
    if (!force && refreshing) return refreshing;
    const refresh = ready.then(async () => { await models.refresh({ force }); })
      .finally(() => { if (refreshing === refresh) refreshing = undefined; });
    return refreshing = refresh;
  }

  function choices(): ModelChoice[] {
    return models.getModels().map(model => {
      const { provider, id, name, contextWindow, maxTokens } = model;
      return { provider, id, name, contextWindow, maxTokens, providerName: models.getProvider(provider)?.name ?? provider,
        ...('estimated' in model && typeof model.estimated === 'boolean' && { estimated: model.estimated }) };
    });
  }

  function resolveRunModel({ provider, id }: ModelRef): RunModel | undefined {
    const model = models.getModel(provider, id);
    if (!model) return;
    const destination = destinations.get(provider);
    const endpoint = `${model.baseUrl}/${model.api === 'openai-responses' ? 'responses' : 'chat/completions'}`;
    let requestError: ModelRequestError | undefined;
    function checkDestination() {
      if (destination && destinations.get(provider) !== destination) throw new Error('The configured model destination changed');
    }
    return { model, requestError: () => requestError, async stream(_activeModel, context, options) {
      requestError = undefined;
      const signal = options?.signal;
      if (destination) await writes;
      signal?.throwIfAborted();
      checkDestination();
      return models.streamSimple(model, context, { ...options, apiKey: undefined, timeoutMs: 90000,
        maxRetries: 0, cacheRetention: 'none', async fetch(target, init) {
          // Pi resolves the stored Key asynchronously. Check the destination again after any overlapping save commits.
          if (destination) await writes;
          signal?.throwIfAborted();
          checkDestination();
          if (String(target) !== endpoint) throw new Error('Unexpected model endpoint');
          const headers = new Headers(init?.headers);
          if (destination && headers.get('authorization') === `Bearer ${anonymousKey}`) headers.delete('authorization');
          try {
            const response = await transport(target, { ...init, headers, credentials: 'omit', cache: 'no-store', redirect: 'error' });
            if (!response.ok) requestError = { kind: 'model-http', status: response.status };
            return response;
          } catch (error) {
            requestError = { kind: 'model-network' };
            throw error;
          }
        },
      });
    } };
  }

  return { ready, choices, resolveRunModel, readConfiguration: () => configuration, changeConfiguration, refreshModels };
}
