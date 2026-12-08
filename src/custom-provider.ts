import type { Model } from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { customProvider, mergeModelParameters, type Configuration, type ConfiguredModel, type CustomProvider,
  type ProviderApi } from './configuration.ts';
import { defaultModelParameters, modelRequest } from './model-request.ts';
import type { ModelChoice, ModelRef } from './model-options.ts';

function customModel(provider: string, { api, baseUrl }: CustomProvider, configured: ConfiguredModel): Model<ProviderApi> {
  return mergeModelParameters({ ...defaultModelParameters(), id: configured.id, name: configured.id, provider, api, baseUrl }, configured);
}

export function configuredModelOptions(configuration: Configuration): ModelChoice[] {
  return Object.entries(configuration.providers).flatMap(([id, provider]) => customProvider(provider)
    ? provider.models.map(configured => {
      const { name, contextWindow, maxTokens } = customModel(id, provider, configured);
      return { provider: id, providerName: provider.name ?? id, id: configured.id, name, contextWindow, maxTokens };
    }) : []);
}

export function customProviderRequest(configuration: Configuration, selection: ModelRef, transport = fetch) {
  const { provider: id, id: modelId } = selection;
  const provider = Object.hasOwn(configuration.providers, id) ? configuration.providers[id] : undefined;
  if (!customProvider(provider)) return;
  const configured = provider.models.find(model => model.id === modelId);
  if (!configured) return;
  const { api, baseUrl, apiKey } = provider;
  const model = customModel(id, provider, configured);
  const models = createModels();
  models.setProvider(createProvider({ id, name: provider.name, baseUrl, models: [model],
    api: api === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi(),
    auth: { apiKey: { name: 'API Key', resolve: async () => ({ auth: { apiKey: apiKey ?? 'anonymous' } }) } },
  }));
  return modelRequest(model, models, transport, { anonymous: !apiKey });
}
