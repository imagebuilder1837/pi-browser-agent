import type { Api, Model } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { mergeModelParameters, type ModelParameters } from './configuration.ts';
import { subscriptionProviderId, type ModelOption } from './model-options.ts';
import { defaultModelParameters, modelRequest } from './model-request.ts';
import { subscriptionResource } from './openai-addresses.ts';
import type { RunModel } from './run.ts';

const subscriptionModels = createModels();
subscriptionModels.setProvider(openaiProvider());

const bundled = subscriptionModels.getModels(subscriptionProviderId);
const isResponses = (model: Model<Api> | undefined): model is Model<'openai-responses'> => model?.api === 'openai-responses';

export function subscriptionModelResolver(available: readonly ModelOption[], online: readonly Model<Api>[]) {
  const catalog = new Map([...bundled, ...online].map(model => [model.id, model]));
  const availableIds = new Set(available.map(option => option.id));
  // Replacing a bundled entry keeps its position in the Pi catalog.
  const reference = [...catalog.values()].filter(isResponses).findLast(model => availableIds.has(model.id));
  return ({ id, name }: ModelOption, overrides: ModelParameters = {}) => {
    const exact = catalog.get(id);
    const estimated = !isResponses(exact);
    const source = estimated ? reference : exact;
    // The subscription transport owns request headers and omits unsupported sampling fields.
    const base: Model<'openai-responses'> = { ...(source ?? defaultModelParameters()), id, name, provider: subscriptionProviderId,
      api: 'openai-responses', baseUrl: subscriptionResource, headers: undefined, samplingParams: undefined,
      samplingParamsByThinkingLevel: undefined };
    const model = mergeModelParameters(base, overrides);
    model.compat = { ...model.compat, supportsAdditionalTools: true, supportsMidConvoSystemMessages: true,
      supportsMidConvoEffort: false, supportsToolSearch: false, supportsMaxOutputTokens: false };
    return { model, estimated };
  };
}

export function subscriptionRunModel(model: Model<'openai-responses'>, getAccessToken: () => Promise<string>, transport = fetch): RunModel {
  return modelRequest(model, subscriptionModels, transport, { getAccessToken });
}
