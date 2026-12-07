import type { Model } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { mergeModelParameters, subscriptionProviderId, type ModelParameters } from './configuration.ts';
import type { ModelOption } from './model-options.ts';
import { defaultModelParameters, modelRequest } from './model-request.ts';
import { subscriptionResource } from './openai-addresses.ts';
import type { RunModel } from './run.ts';

const subscriptionModels = createModels();
subscriptionModels.setProvider(openaiProvider());

export function subscriptionRunModel({ id, name }: ModelOption, getAccessToken: () => Promise<string>,
  transport = fetch, overrides?: ModelParameters): RunModel {
  const exact = subscriptionModels.getModel(subscriptionProviderId, id);
  const defaults = exact?.api === 'openai-responses' ? exact : defaultModelParameters();
  const base: Model<'openai-responses'> = { ...defaults, id, name, provider: subscriptionProviderId,
    api: 'openai-responses', baseUrl: subscriptionResource, input: [...defaults.input] };
  const model = mergeModelParameters(base, overrides ?? {});
  model.compat = { ...model.compat, supportsAdditionalTools: true, supportsMidConvoSystemMessages: true,
    supportsToolSearch: false, supportsMaxOutputTokens: false };
  return modelRequest(model, subscriptionModels, transport, { getAccessToken });
}
