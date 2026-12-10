import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinModelDataGeneratedAt } from '@earendil-works/pi-ai/providers/all';
import { PI_AI_VERSION } from '@earendil-works/pi-ai/utils/version';
import { subscriptionProviderId } from './openai-addresses.ts';

const generatedAt = getBuiltinModelDataGeneratedAt();
const endpoint = new URL(`https://pi.dev/api/models/providers/${subscriptionProviderId}`);
// Edge supplies its own User-Agent; the query selects the catalog for this version of Pi.
endpoint.search = new URLSearchParams({ 'pi-version': PI_AI_VERSION, types: 'chat,image,classifier' }).toString();

export interface ParameterCatalog {
  piVersion?: string;
  checkedAt?: number;
  lastModified?: number;
  etag?: string;
}
export const catalogIsFresh = (checkedAt = 0) => Date.now() - checkedAt < 4 * 60 * 60 * 1000;
export const matchesPi = (catalog: ParameterCatalog) => catalog.piVersion === PI_AI_VERSION;
export const useOnlineParameters = (catalog: ParameterCatalog) => matchesPi(catalog) &&
  (generatedAt === undefined || (catalog.lastModified ?? 0) > generatedAt);

function parseCatalog(value: unknown): Model<Api>[] {
  if (!value || typeof value !== 'object') throw new Error('Unexpected Pi model catalog');
  const entries: unknown[] = Array.isArray(value) ? value : 'models' in value && Array.isArray(value.models) ? value.models : Object.values(value);
  return entries.flatMap(entry => {
    const model = entry as Partial<Model<Api>> | null;
    if (!model || typeof model.id !== 'string' || !model.id || (model.type !== undefined && model.type !== 'chat')) return [];
    if (typeof model.api !== 'string' || typeof model.reasoning !== 'boolean' || !Array.isArray(model.input) ||
        !model.cost || !Number.isFinite(model.contextWindow) || !Number.isFinite(model.maxTokens)) {
      throw new Error('Unexpected Pi chat model');
    }
    return [{ ...model, provider: subscriptionProviderId } as Model<Api>];
  });
}

export async function fetchParameterCatalog<T extends ParameterCatalog & { models: readonly unknown[] }>(
  cached: T, signal: AbortSignal, transport: typeof fetch,
) {
  const headers = new Headers({ accept: 'application/json' });
  if (matchesPi(cached) && cached.models.length && cached.etag) headers.set('if-none-match', cached.etag);
  const response = await transport(endpoint, { headers, credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  const checkedAt = Date.now();
  if (response.status === 304 && headers.has('if-none-match')) return { ...cached, checkedAt };
  if (!response.ok) return;
  return { piVersion: PI_AI_VERSION, checkedAt, lastModified: Date.parse(response.headers.get('last-modified') ?? '') || 0,
    etag: response.headers.get('etag') ?? undefined, models: parseCatalog(await response.json()) };
}
