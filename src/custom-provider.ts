import type { Model } from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { customProvider, mergeModelParameters, type Configuration, type ProviderApi } from './configuration.ts';
import { defaultModelParameters, modelRequest } from './model-request.ts';
import type { ModelChoice, ModelSelection } from './model-options.ts';

export function configuredModelOptions(configuration: Configuration): ModelChoice[] {
  return Object.entries(configuration.providers).flatMap(([id, provider]) => customProvider(provider)
    ? provider.models.map(model => ({ provider: id, providerName: provider.name ?? id, id: model.id, name: model.name ?? model.id }))
    : []);
}

export function customProviderRequest(configuration: Configuration, selection: ModelSelection, transport = fetch) {
  const { provider: id, id: modelId } = selection;
  const provider = Object.hasOwn(configuration.providers, id) ? configuration.providers[id] : undefined;
  if (!customProvider(provider)) return;
  const configured = provider.models.find(model => model.id === modelId);
  if (!configured) return;
  const { api, baseUrl, apiKey } = provider;
  const model: Model<ProviderApi> = mergeModelParameters({ ...defaultModelParameters(), id: modelId, name: modelId,
    provider: id, api, baseUrl }, configured);
  const models = createModels();
  models.setProvider(createProvider({ id, name: provider.name, baseUrl, models: [model],
    api: api === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi(),
    auth: { apiKey: { name: 'API Key', resolve: async () => ({ auth: { apiKey: apiKey ?? 'anonymous' } }) } },
  }));
  return modelRequest(model, models, transport, { anonymous: !apiKey });
}
