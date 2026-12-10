import type { Api, Model } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { mergeModelParameters, type ModelParameters } from '../providers/configuration.ts';
import { subscriptionApi, subscriptionProviderId, type ModelOption } from '../providers/model-options.ts';
import { defaultModelParameters, modelRequest } from '../providers/model-request.ts';
import { subscriptionResource } from './openai-addresses.ts';
import type { RunModel } from '../session/run.ts';
import { SubscriptionAccessError, subscriptionSignedOut, type SubscriptionAccessErrorCode, type SubscriptionRunAccess } from './subscription.ts';

const subscriptionModels = createModels();
subscriptionModels.setProvider(openaiProvider());

const bundled = subscriptionModels.getModels(subscriptionProviderId);
const isResponses = (model: Model<Api> | undefined): model is Model<typeof subscriptionApi> => model?.api === subscriptionApi;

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
    const base: Model<typeof subscriptionApi> = { ...(source ?? defaultModelParameters()), id, name, provider: subscriptionProviderId,
      api: subscriptionApi, baseUrl: subscriptionResource, headers: undefined, samplingParams: undefined,
      samplingParamsByThinkingLevel: undefined };
    const model = mergeModelParameters(base, overrides);
    model.compat = { ...model.compat, supportsAdditionalTools: true, supportsMidConvoSystemMessages: true,
      supportsMidConvoEffort: false, supportsToolSearch: false, supportsMaxOutputTokens: false };
    return { model, estimated };
  };
}

export function subscriptionRunModel(model: Model<typeof subscriptionApi>, access: SubscriptionRunAccess, transport = fetch): RunModel {
  let stopped = false;
  let accessError: SubscriptionAccessErrorCode | undefined;
  function denied(error: unknown): never {
    // Pi can turn a transport rejection into a streamed error; retain why this request was denied.
    if (error === subscriptionSignedOut) stopped = true;
    if (error instanceof SubscriptionAccessError) accessError = error.code;
    throw error;
  }
  const request = modelRequest(model, subscriptionModels, (target, init) => {
    try { access.assertCanRequest(); } catch (error) { denied(error); }
    return transport(target, init);
  }, { getAccessToken: () => access.getAccessToken().catch(denied) });
  return { ...request, stoppedAtRequest: () => stopped,
    stream(...args) { accessError = undefined; return request.stream(...args); },
    requestError: () => accessError ? { kind: accessError } : request.requestError?.() };
}
