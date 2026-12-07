import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Model } from '@earendil-works/pi-ai';
import type { ModelOption } from './model-options.ts';
import type { RunModel } from './run.ts';
import { subscriptionResource } from './openai-addresses.ts';
const piModels = createModels();
piModels.setProvider(openaiProvider());

function subscriptionModel({ id, name }: ModelOption): Model<'openai-responses'> {
  const exact = piModels.getModel('openai', id);
  const base = exact?.api === 'openai-responses' ? exact : {
    reasoning: false, input: ['text'] as const, contextWindow: 128000, maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return { ...base, id, name, provider: 'openai', api: 'openai-responses', baseUrl: subscriptionResource,
    input: [...base.input], compat: { ...('compat' in base ? base.compat : undefined),
      supportsAdditionalTools: true, supportsMidConvoSystemMessages: true, supportsToolSearch: false } };
}

export function subscriptionRunModel(option: ModelOption, getAccessToken: () => Promise<string>,
  transport = fetch): RunModel {
  return {
    model: subscriptionModel(option),
    async stream(model, context, options) {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const apiKey = await getAccessToken();
      signal?.throwIfAborted();
      return piModels.streamSimple(model, context, { ...options, apiKey, timeoutMs: 90000,
        maxRetries: 0, cacheRetention: 'none', fetch: (target, init) => {
          signal?.throwIfAborted();
          if (String(target) !== `${subscriptionResource}/responses`) throw new Error('Unexpected subscription endpoint');
          return transport(target, { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error' });
        },
        onPayload: body => {
          const payload = body as { input: { role?: string }[] };
          return { ...payload, input: payload.input.map(item => item.role === 'system' ? { ...item, role: 'developer' } : item) };
        },
      });
    },
  };
}
