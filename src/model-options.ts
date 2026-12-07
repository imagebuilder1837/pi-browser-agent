export interface ModelOption { id: string; name: string }
export interface ModelSelection { provider: string; id: string }
export interface ModelChoice extends ModelOption, ModelSelection { providerName: string }

export const modelKey = ({ provider, id }: ModelSelection) => `${provider}/${id}`;
export function modelSelection(key: string): ModelSelection | undefined {
  const separator = key.indexOf('/');
  if (separator > 0 && separator < key.length - 1) return { provider: key.slice(0, separator), id: key.slice(separator + 1) };
}

export function listedModels(body: unknown): ModelOption[] {
  const entries = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(entries)) throw new Error('Unexpected subscription model catalog');
  return entries.flatMap(entry => {
    if (entry?.visibility !== 'list' || typeof entry.slug !== 'string' || !entry.slug) return [];
    return [{ id: entry.slug, name: typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.slug }];
  });
}
