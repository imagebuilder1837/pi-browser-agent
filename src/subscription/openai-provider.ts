import type { Api, Model } from '@earendil-works/pi-ai';
import { createProvider, hasApi, type Provider, type RefreshModelsContext } from '@earendil-works/pi-ai/models';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defaultModelParameters, mergeModelParameters, type ModelParameters } from '../providers/configuration.ts';
import { subscriptionApi, subscriptionProviderId, subscriptionResource } from './openai-addresses.ts';
import { catalogIsFresh, fetchParameterCatalog, matchesPi, useOnlineParameters, type ParameterCatalog } from './parameter-catalog.ts';
import { subscriptionRequest } from './renewal.ts';

type ModelOption = { id: string; name: string };
interface AccountCatalog { accountId: string; checkedAt: number; models: ModelOption[] }
type Catalog = NonNullable<RefreshModelsContext['stored']> & ParameterCatalog & { account?: AccountCatalog };
type Responses = typeof subscriptionApi;
const bundled = openaiProvider().getModels();

function listedModels(body: unknown): ModelOption[] {
  const entries = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(entries)) throw new Error('Unexpected subscription model catalog');
  return entries.flatMap(entry => {
    if (entry?.visibility !== 'list' || typeof entry.slug !== 'string' || !entry.slug) return [];
    return [{ id: entry.slug, name: typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.slug }];
  });
}

function subscriptionModels(catalog: Catalog, activeAccount: string | undefined, overrides: Record<string, ModelParameters>) {
  const available = catalog.account?.accountId === activeAccount ? catalog.account?.models ?? [] : [];
  const online = useOnlineParameters(catalog) ? catalog.models : [];
  const parameters = new Map([...bundled, ...online].map(model => [model.id, model]));
  const availableIds = new Set(available.map(option => option.id));
  // A newer entry replaces bundled parameters without changing its position in the Pi catalog.
  const reference = [...parameters.values()].findLast(model => hasApi(model, subscriptionApi) && availableIds.has(model.id));
  return available.map(({ id, name }) => {
    const exact = parameters.get(id);
    const estimated = !exact || !hasApi(exact, subscriptionApi);
    const source = estimated ? reference : exact;
    const model = mergeModelParameters<Model<Responses>>({
      ...(source && hasApi(source, subscriptionApi) ? source : defaultModelParameters()),
      provider: subscriptionProviderId, id, name, api: subscriptionApi, baseUrl: subscriptionResource,
      headers: undefined, samplingParams: undefined, samplingParamsByThinkingLevel: undefined,
    }, Object.hasOwn(overrides, id) ? overrides[id] : {});
    model.compat = { ...model.compat, supportsAdditionalTools: true, supportsMidConvoSystemMessages: true,
      supportsMidConvoEffort: false, supportsToolSearch: false, supportsMaxOutputTokens: false };
    return { ...model, estimated };
  });
}

function subscriptionOptions<T extends { onPayload?: (payload: unknown, model: Model<Api>) => unknown }>(options?: T) {
  return { ...options, async onPayload(body: unknown, model: Model<Api>) {
    const payload = (await options?.onPayload?.(body, model) ?? body) as { input?: { role?: string }[] };
    // Pi v1.9.0 sends `system` for non-reasoning models; subscription requests use `developer`.
    if (!Array.isArray(payload?.input) || !payload.input.some(item => item.role === 'system')) return payload;
    return { ...payload, input: payload.input.map(item => item.role === 'system' ? { ...item, role: 'developer' } : item) };
  } };
}

export function openAISubscriptionProvider({ account, accessToken, publish, transport }: {
  account(): string | undefined;
  accessToken(signal: AbortSignal): Promise<string | undefined>;
  publish(): void;
  transport: typeof fetch;
}) {
  let catalog: Catalog = { models: [] };
  let pending = 0;
  async function refreshModels(context: RefreshModelsContext) {
    const stored: Catalog = context.stored ?? { models: [] };
    if (!context.allowNetwork) {
      await context.publish({ update: () => { catalog = stored; } });
      return;
    }
    const { force, signal } = context;
    const accountId = account();
    const accountDue = accountId !== undefined && (force || stored.account?.accountId !== accountId || !catalogIsFresh(stored.account?.checkedAt));
    const parametersDue = force || !matchesPi(stored) || !catalogIsFresh(stored.checkedAt);
    if (!accountDue && !parametersDue) return;
    async function fetchAccount(): Promise<AccountCatalog | undefined> {
      const access = await accessToken(signal);
      signal.throwIfAborted();
      if (!access || account() !== accountId) return;
      const response = await subscriptionRequest(`${subscriptionResource}/models`, { headers: { Authorization: `Bearer ${access}` } }, signal, transport);
      if (response.ok) return { accountId: accountId!, models: listedModels(await response.json()), checkedAt: Date.now() };
    }
    pending++;
    publish();
    try {
      const [parameters, listing] = await Promise.all([
        parametersDue ? fetchParameterCatalog(stored, signal, transport).catch(() => undefined) : undefined,
        accountDue ? fetchAccount().catch(() => undefined) : undefined,
      ]);
      const nextAccount = account() === accountId ? listing : undefined;
      if (signal.aborted || (!parameters && !nextAccount)) return;
      const next = { ...(parameters ?? stored), account: nextAccount ?? stored.account };
      await context.publish({ persist: next, update: () => { catalog = next; } });
    } finally {
      pending--;
      publish();
    }
  }

  return {
    refreshing: () => pending > 0,
    empty: () => catalog.account && catalog.account.accountId === account() && !catalog.account.models.length,
    provider(overrides: () => Record<string, ModelParameters>): Provider<Api> {
      const api = openAIResponsesApi();
      return {
        ...createProvider({ id: subscriptionProviderId, name: 'ChatGPT', baseUrl: subscriptionResource, models: [],
          auth: { apiKey: { name: 'ChatGPT subscription',
            // The public Pi parameter catalog can refresh before login; request auth still requires ChatGPT access.
            check: async () => ({ source: 'Pi parameter catalog', type: 'api_key' }),
            resolve: async ({ signal }) => {
              const apiKey = await accessToken(signal);
              return apiKey ? { auth: { apiKey } } : undefined;
            },
          } }, api: { ...api,
            stream: (model, context, options) => api.stream(model, context, subscriptionOptions(options)),
            streamSimple: (model, context, options) => api.streamSimple(model, context, subscriptionOptions(options)),
          },
        }),
        getAllModels: undefined,
        getModels: () => subscriptionModels(catalog, account(), overrides()),
        refreshModelsAuth: 'configured',
        refreshModels,
      };
    },
  };
}
