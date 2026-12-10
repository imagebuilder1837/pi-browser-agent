import type { Model } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import type { ProviderApi } from './configuration.ts';
import type { ModelRequestError, RunModel } from '../session/run.ts';

export const defaultModelParameters = (): Pick<Model<ProviderApi>, 'reasoning' | 'input' | 'contextWindow' | 'maxTokens' | 'cost'> => ({
  reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

export function modelRequest(model: Model<ProviderApi>, models: Models, transport: typeof fetch, authorization: {
  getAccessToken?: () => Promise<string>;
  anonymous?: boolean;
}): RunModel {
  const endpoint = `${model.baseUrl}/${model.api === 'openai-responses' ? 'responses' : 'chat/completions'}`;
  let requestError: ModelRequestError | undefined;
  return { model, requestError: () => requestError, async stream(activeModel, context, options) {
    requestError = undefined;
    const signal = options?.signal;
    signal?.throwIfAborted();
    const apiKey = await authorization.getAccessToken?.();
    signal?.throwIfAborted();
    return models.streamSimple(activeModel, context, { ...options, apiKey, timeoutMs: 90000,
      maxRetries: 0, cacheRetention: 'none',
      onPayload: authorization.getAccessToken ? async (body, m) => {
        const payload = (await options?.onPayload?.(body, m) ?? body) as { input: { role?: string }[] };
        return { ...payload, input: payload.input.map(item => item.role === 'system' ? { ...item, role: 'developer' } : item) };
      } : options?.onPayload,
      async fetch(target, init) {
        signal?.throwIfAborted();
        if (String(target) !== endpoint) throw new Error('Unexpected model endpoint');
        const request: RequestInit = { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error' };
        if (authorization.anonymous) {
          // The OpenAI SDK requires an internal key even when the endpoint accepts anonymous requests.
          const headers = new Headers(init?.headers);
          headers.delete('authorization');
          request.headers = headers;
        }
        try {
          const response = await transport(target, request);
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
