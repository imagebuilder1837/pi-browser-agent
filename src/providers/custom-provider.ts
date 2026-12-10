import type { Model } from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import type { CustomProvider, ProviderApi } from './configuration.ts';
import { modelRequest } from './model-request.ts';

export function customProviderRequest(model: Model<ProviderApi>, { name, apiKey }: CustomProvider, transport = fetch) {
  const { provider: id, api, baseUrl } = model;
  const models = createModels();
  models.setProvider(createProvider({ id, name, baseUrl, models: [model],
    api: api === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi(),
    auth: { apiKey: { name: 'API Key', resolve: async () => ({ auth: { apiKey: apiKey ?? 'anonymous' } }) } },
  }));
  return modelRequest(model, models, transport, { anonymous: !apiKey });
}
