import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinModelDataGeneratedAt } from '@earendil-works/pi-ai/providers/all';
import { PI_AI_VERSION } from '@earendil-works/pi-ai/utils/version';
import type { credentialStore, ParameterModelCatalog } from './credential-store.ts';
import { catalogIsFresh, subscriptionProviderId } from '../providers/model-options.ts';

const generatedAt = getBuiltinModelDataGeneratedAt();
const endpoint = new URL(`https://pi.dev/api/models/providers/${subscriptionProviderId}`);
// The query parameter selects a compatible shard even when Edge supplies its own User-Agent.
endpoint.search = new URLSearchParams({ 'pi-version': PI_AI_VERSION, types: 'chat,image,classifier' }).toString();

function parseCatalog(value: unknown): Model<Api>[] {
  if (!value || typeof value !== 'object') throw new Error('Unexpected Pi model catalog');
  const entries: unknown[] = Array.isArray(value) ? value : 'models' in value && Array.isArray(value.models) ?
    value.models : Object.values(value);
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

export function parameterCatalog(store: Pick<ReturnType<typeof credentialStore>, 'readParameterCatalog' | 'saveParameterCatalog'>,
  publish: () => void) {
  let cached: ParameterModelCatalog | undefined;
  let refreshing = false;
  const ready = store.readParameterCatalog().then(value => {
    if (value?.piVersion === PI_AI_VERSION) cached = value;
  }).catch(() => {});

  return {
    ready, refreshing: () => refreshing,
    models: () => cached && (generatedAt === undefined || cached.lastModified > generatedAt) ? cached.models : [],
    async refresh(force: boolean) {
      await ready;
      if (refreshing || (!force && cached && catalogIsFresh(cached.checkedAt))) return;
      refreshing = true;
      publish();
      try {
        const headers = new Headers({ accept: 'application/json' });
        if (cached?.models.length && cached.etag) headers.set('if-none-match', cached.etag);
        const response = await fetch(endpoint, { headers, credentials: 'omit', cache: 'no-store', redirect: 'error',
          signal: AbortSignal.timeout(4000) });
        const checkedAt = Date.now();
        let next: ParameterModelCatalog;
        if (response.status === 304 && cached) next = { ...cached, checkedAt };
        else {
          if (!response.ok) return;
          next = { piVersion: PI_AI_VERSION, checkedAt, lastModified: Date.parse(response.headers.get('last-modified') ?? '') || 0,
            etag: response.headers.get('etag') ?? undefined, models: parseCatalog(await response.json()) };
        }
        await store.saveParameterCatalog(next);
        cached = next;
      } catch { /* Keep the last successful catalog. */ }
      finally { refreshing = false; publish(); }
    },
  };
}
