import type { Model } from '@earendil-works/pi-ai';
import { customProvider, mergeModelParameters, subscriptionOverrides, type Configuration, type ProviderApi } from './configuration.ts';
import { customProviderRequest } from './custom-provider.ts';
import { subscriptionProviderId, type ModelChoice, type ModelRef } from './model-options.ts';
import { defaultModelParameters } from './model-request.ts';
import type { RunModel } from '../session/run.ts';
import { subscriptionModelResolver, subscriptionRunModel } from '../subscription/run-model.ts';
import type { createSubscription } from '../subscription/subscription.ts';

type Subscription = Pick<ReturnType<typeof createSubscription>, 'view' | 'parameterModels' | 'runAccess'>;
interface Candidate {
  model: Model<ProviderApi>;
  providerName: string;
  estimated?: boolean;
  request(): RunModel;
}

export function createModelPool(current: () => Configuration, subscription: Subscription) {
  function* candidates(ref?: ModelRef): Iterable<Candidate> {
    const configuration = current();
    if (!ref || ref.provider === subscriptionProviderId) {
      const available = subscription.view().models;
      const resolve = subscriptionModelResolver(available, subscription.parameterModels());
      const overrides = subscriptionOverrides(configuration);
      for (const option of available) {
        if (ref && ref.id !== option.id) continue;
        const resolved = resolve(option, Object.hasOwn(overrides, option.id) ? overrides[option.id] : undefined);
        yield { ...resolved, providerName: 'ChatGPT',
          request: () => subscriptionRunModel(resolved.model, subscription.runAccess()) };
      }
      if (ref) return;
    }
    for (const [id, provider] of Object.entries(configuration.providers)) {
      if ((ref && ref.provider !== id) || !customProvider(provider)) continue;
      const { api, baseUrl } = provider;
      for (const configured of provider.models) {
        if (ref && ref.id !== configured.id) continue;
        const model = mergeModelParameters({ ...defaultModelParameters(), id: configured.id, name: configured.id,
          provider: id, api, baseUrl }, configured);
        yield { model, providerName: provider.name ?? id, request: () => customProviderRequest(model, provider) };
      }
    }
  }

  return {
    choices: (): ModelChoice[] => Array.from(candidates(), ({ model, providerName, estimated }) => {
      const { provider, id, name, contextWindow, maxTokens } = model;
      return { provider, id, name, contextWindow, maxTokens, providerName, ...(estimated !== undefined && { estimated }) };
    }),
    resolveRunModel(ref: ModelRef) {
      for (const candidate of candidates(ref)) return candidate.request();
    },
  };
}
