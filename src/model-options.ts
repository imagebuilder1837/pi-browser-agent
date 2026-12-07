export interface ModelOption { id: string; name: string }
export interface ModelRef { provider: string; id: string }
export interface ModelChoice extends ModelRef { name: string; providerName: string }

export const subscriptionProviderId = 'openai';
export const modelKey = ({ provider, id }: ModelRef) => `${provider}/${id}`;

export function listedModels(body: unknown): ModelOption[] {
  const entries = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(entries)) throw new Error('Unexpected subscription model catalog');
  return entries.flatMap(entry => {
    if (entry?.visibility !== 'list' || typeof entry.slug !== 'string' || !entry.slug) return [];
    return [{ id: entry.slug, name: typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.slug }];
  });
}
