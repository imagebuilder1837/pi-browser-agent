import type { Model, ModelCost } from '@earendil-works/pi-ai';
import { OpenAICompletionsCompatSchema, OpenAIResponsesCompatSchema } from '@earendil-works/pi-ai/providers/compat-schema';
import { ModelCostSchema, ModelInputLimitsSchema, ModelInputModalitySchema, ThinkingLevelMapSchema } from '@earendil-works/pi-ai/providers/model-schema';
import { arr, bool, compile, int, str } from '@earendil-works/pi-schema';

import { subscriptionApi, subscriptionProviderId } from '../subscription/openai-addresses.ts';
export const defaultProviderApi = 'openai-responses';
export const providerApis = [defaultProviderApi, 'openai-completions'] as const;
export type ProviderApi = typeof providerApis[number];
export const defaultModelParameters = (): Pick<Model<ProviderApi>, 'reasoning' | 'input' | 'contextWindow' | 'maxTokens' | 'cost'> => ({
  reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 16_384,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
export type ModelParameters = Partial<Pick<Model<ProviderApi>, 'name' | 'reasoning' | 'thinkingLevelMap' |
  'input' | 'inputLimits' | 'contextWindow' | 'maxTokens' | 'compat'>> & { cost?: Partial<ModelCost> };
export type ConfiguredModel = ModelParameters & { id: string };
export interface CustomProvider {
  name?: string;
  baseUrl: string;
  api: ProviderApi;
  apiKey?: string;
  models: ConfiguredModel[];
}
interface SubscriptionProvider { modelOverrides: Record<string, ModelParameters> }
export interface Configuration {
  schemaVersion: 1;
  settings: { swapSteeringAndFollowUp: boolean };
  providers: Record<string, CustomProvider | SubscriptionProvider>;
}

export const emptyConfiguration = (): Configuration => ({ schemaVersion: 1, settings: { swapSteeringAndFollowUp: false }, providers: {} });
export const customProvider = (provider: CustomProvider | SubscriptionProvider | undefined): provider is CustomProvider =>
  provider !== undefined && 'baseUrl' in provider;
export function subscriptionOverrides(configuration: Configuration) {
  const provider = Object.hasOwn(configuration.providers, subscriptionProviderId) && configuration.providers[subscriptionProviderId];
  return provider && !customProvider(provider) ? provider.modelOverrides : {};
}

export type ConfigurationIssue = { path: string; reason: 'invalid' | 'unsupported' | 'duplicate' | 'missingAddress' };
export type ConfigurationChange =
  | { kind: 'save-general'; swapSteeringAndFollowUp: boolean }
  | { kind: 'save-provider'; id?: string; provider: unknown }
  | { kind: 'delete-provider'; id: string }
  | { kind: 'save-subscription-overrides'; models: unknown }
  | { kind: 'import'; json: string };
export interface ConfigurationResult {
  configuration?: Configuration;
  issues?: ConfigurationIssue[];
  fileError?: 'syntax' | 'version';
  providerId?: string;
  addressChanged?: boolean;
}

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const own = <T>(value: Record<string, T>, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
const identifier = (value: unknown): value is string => typeof value === 'string' && !!value &&
  value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const providerId = (value: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const providerApi = (value: unknown): value is ProviderApi => providerApis.some(api => api === value);

export function normalizedBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim()) || /[\\\x00-\x20\x7f]/.test(value.trim())) return;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || /[?#]/.test(url.href)) return;
    return url.href.replace(/\/+$/, '');
  } catch { return undefined; }
}

const parameterSchemas = {
  name: str({ minLength: 1 }), reasoning: bool(), thinkingLevelMap: ThinkingLevelMapSchema,
  input: arr(ModelInputModalitySchema, { minItems: 1, uniqueItems: true }), inputLimits: ModelInputLimitsSchema,
  contextWindow: int({ minimum: 1 }), maxTokens: int({ minimum: 1 }), cost: { ...ModelCostSchema, required: [] },
};
export const advancedModelFields = ['reasoning', 'thinkingLevelMap', 'input', 'inputLimits',
  'contextWindow', 'maxTokens', 'cost', 'compat'] as const satisfies readonly (keyof ModelParameters)[];
type FieldSchema = { type?: string; properties?: Record<string, FieldSchema>; required?: string[] };
const compatSchemas = { 'openai-responses': OpenAIResponsesCompatSchema, 'openai-completions': OpenAICompletionsCompatSchema } as
  Record<ProviderApi, FieldSchema>;
export const compatibilityFields = (api: ProviderApi) => Object.keys(compatSchemas[api].properties ?? {});
type Report = (path: string, reason?: ConfigurationIssue['reason']) => void;
const validators = new WeakMap<object, ReturnType<typeof compile>>();

function validatedField(value: unknown, schema: FieldSchema, path: string, report: Report): unknown {
  if (record(value) && schema.type === 'object' && schema.properties && !schema.required?.length) {
    const fields = Object.entries(value).flatMap(([key, child]) => {
      const childSchema = own(schema.properties!, key);
      if (!childSchema) { report(`${path}.${key}`, 'unsupported'); return []; }
      const entry = validatedField(child, childSchema, `${path}.${key}`, report);
      return entry === undefined ? [] : [[key, entry]];
    });
    return fields.length || !Object.keys(value).length ? Object.fromEntries(fields) : undefined;
  }
  let validator = validators.get(schema);
  if (!validator) { validator = compile(schema); validators.set(schema, validator); }
  if (validator.check(value)) return value;
  report(path);
}

function modelParameters(raw: Fields, api: ProviderApi, path: string, report: Report, allowId = false): ModelParameters {
  const schemas = { ...parameterSchemas, compat: compatSchemas[api] };
  return Object.fromEntries(Object.entries(raw).flatMap(([key, value]) => {
    if (allowId && key === 'id') return [];
    const field = `${path}.${key}`;
    const schema = own(schemas as Record<string, FieldSchema>, key);
    if (!schema) { report(field, 'unsupported'); return []; }
    const parsed = validatedField(value, schema, field, report);
    if (key === 'name' && typeof parsed === 'string') {
      if (!parsed.trim()) { report(field); return []; }
      return [[key, parsed.trim()]];
    }
    return parsed === undefined ? [] : [[key, parsed]];
  }));
}

export function mergeModelParameters<T extends ModelParameters>(current: T, patch: ModelParameters): T {
  const merged = { ...current, ...patch };
  for (const field of ['cost', 'compat', 'thinkingLevelMap'] as const) {
    if (patch[field] !== undefined) Object.assign(merged, { [field]: { ...current[field], ...patch[field] } });
  }
  if (patch.inputLimits) {
    const previous = current.inputLimits?.images;
    const next = patch.inputLimits.images;
    merged.inputLimits = { ...current.inputLimits, ...patch.inputLimits, images: next ? { ...previous, ...next,
      resize: next.resize ? { ...previous?.resize, ...next.resize } : previous?.resize } : previous };
  }
  return merged;
}

function mergeModels(current: ConfiguredModel[], raw: unknown, api: ProviderApi, path: string, report: Report) {
  if (!Array.isArray(raw)) { report(path); return current; }
  const models = new Map(current.map(model => [model.id, model]));
  const seen = new Set<string>();
  raw.forEach((model, index) => {
    const entry = `${path}.${index}`;
    if (!record(model) || !identifier(model.id)) { report(`${entry}.id`); return; }
    if (seen.has(model.id)) { report(`${entry}.id`, 'duplicate'); return; }
    seen.add(model.id);
    models.set(model.id, mergeModelParameters(models.get(model.id) ?? { id: model.id }, modelParameters(model, api, entry, report, true)));
  });
  return [...models.values()];
}

function mergeProvider(raw: Fields, current: CustomProvider | undefined, path: string, report: Report, importing: boolean): CustomProvider | undefined {
  let name = current?.name;
  let api = current?.api ?? defaultProviderApi;
  if ('name' in raw) {
    if (typeof raw.name === 'string' && (raw.name.trim() || !importing)) name = raw.name.trim() || undefined;
    else report(`${path}.name`);
  }
  if ('api' in raw) {
    if (providerApi(raw.api)) api = raw.api;
    else report(`${path}.api`);
  }
  const baseUrl = normalizedBaseUrl(raw.baseUrl);
  if (!baseUrl && ('baseUrl' in raw || !current)) report(`${path}.baseUrl`);
  let apiKey = current?.apiKey;
  if (importing && baseUrl && baseUrl !== current?.baseUrl) apiKey = undefined;
  if ('apiKey' in raw) {
    if (importing && !baseUrl) report(`${path}.apiKey`, 'missingAddress');
    else if (typeof raw.apiKey !== 'string' || !/^[\x21-\x7e]*$/.test(raw.apiKey.trim())) report(`${path}.apiKey`);
    else apiKey = raw.apiKey.trim() || undefined;
  }
  const existing = current?.models.map(model => {
    if (!model.compat || api === current.api) return model;
    const compat = validatedField(model.compat, compatSchemas[api], `${path}.models.${model.id}.compat`, report) as ModelParameters['compat'];
    return { ...model, compat };
  }) ?? [];
  const models = 'models' in raw ? mergeModels(existing, raw.models, api, `${path}.models`, report) : existing;
  for (const key of Object.keys(raw)) {
    if (!['name', 'api', 'baseUrl', 'apiKey', 'models'].includes(key)) report(`${path}.${key}`, 'unsupported');
  }
  const address = baseUrl ?? current?.baseUrl;
  if (address) return { ...(name && { name }), baseUrl: address, api, ...(apiKey && { apiKey }), models };
}

function importConfiguration(current: Configuration, json: string, report: Report): ConfigurationResult {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return { fileError: 'syntax' }; }
  if (!record(raw) || raw.schemaVersion !== 1) return { fileError: 'version' };
  const configuration: Configuration = { ...current, settings: { ...current.settings }, providers: { ...current.providers } };
  if ('settings' in raw) {
    if (!record(raw.settings)) report('settings');
    else for (const [key, value] of Object.entries(raw.settings)) {
      if (key !== 'swapSteeringAndFollowUp') report(`settings.${key}`, 'unsupported');
      else if (typeof value !== 'boolean') report(`settings.${key}`);
      else configuration.settings.swapSteeringAndFollowUp = value;
    }
  }
  if ('providers' in raw) {
    if (!record(raw.providers)) report('providers');
    else for (const [id, value] of Object.entries(raw.providers)) {
      const path = `providers.${id}`;
      if ((id !== subscriptionProviderId && !providerId(id)) || !record(value)) { report(path); continue; }
      if (id === subscriptionProviderId) {
        for (const key of Object.keys(value)) if (key !== 'modelOverrides') report(`${path}.${key}`, 'unsupported');
        if (!('modelOverrides' in value)) continue;
        if (!record(value.modelOverrides)) { report(`${path}.modelOverrides`); continue; }
        const modelOverrides = new Map(Object.entries(subscriptionOverrides(current)));
        for (const [modelId, fields] of Object.entries(value.modelOverrides)) {
          const field = `${path}.modelOverrides.${modelId}`;
          if (!identifier(modelId) || !record(fields)) { report(field); continue; }
          modelOverrides.set(modelId, mergeModelParameters(modelOverrides.get(modelId) ?? {}, modelParameters(fields, subscriptionApi, field, report)));
        }
        configuration.providers[id] = { modelOverrides: Object.fromEntries(modelOverrides) };
      } else {
        const provider = own(current.providers, id);
        const merged = mergeProvider(value, customProvider(provider) ? provider : undefined, path, report, true);
        if (merged) configuration.providers = { ...configuration.providers, [id]: merged };
      }
    }
  }
  for (const key of Object.keys(raw)) if (!['schemaVersion', 'settings', 'providers'].includes(key)) report(key, 'unsupported');
  return { configuration };
}

export function updateConfiguration(current: Configuration, change: ConfigurationChange): ConfigurationResult {
  const issues: ConfigurationIssue[] = [];
  const report: Report = (path, reason = 'invalid') => issues.push({ path, reason });
  if (change.kind === 'import') return { ...importConfiguration(current, change.json, report), issues };
  if (change.kind === 'save-general') return typeof change.swapSteeringAndFollowUp === 'boolean'
    ? { configuration: { ...current, settings: { swapSteeringAndFollowUp: change.swapSteeringAndFollowUp } } } : {};
  if (change.kind === 'save-subscription-overrides') {
    const models = mergeModels([], change.models, subscriptionApi, 'models', report);
    const modelOverrides = Object.fromEntries(models.map(({ id, ...parameters }) => [id, parameters]));
    return issues.length ? { issues } : { configuration: { ...current,
      providers: { ...current.providers, [subscriptionProviderId]: { modelOverrides } } } };
  }
  if (change.kind !== 'save-provider' && change.kind !== 'delete-provider') return {};
  const previous = change.id === undefined ? undefined : own(current.providers, change.id);
  if (change.id !== undefined && !customProvider(previous)) return { issues: [{ path: 'provider', reason: 'invalid' }] };
  const providers = { ...current.providers };
  if (change.kind === 'delete-provider') {
    delete providers[change.id];
    return { configuration: { ...current, providers } };
  }
  if (!record(change.provider)) return { issues: [{ path: 'provider.baseUrl', reason: 'invalid' }] };
  const provider = mergeProvider(change.provider, undefined, 'provider', report, false);
  if (!provider || issues.length) return { issues };
  if (customProvider(previous) && !('apiKey' in change.provider) && previous.apiKey) provider.apiKey = previous.apiKey;
  const id = change.id ?? crypto.randomUUID();
  if (change.id === undefined && Object.hasOwn(providers, id)) throw new Error('Generated Provider ID already exists');
  return { configuration: { ...current, providers: { ...providers, [id]: provider } }, providerId: id,
    addressChanged: customProvider(previous) && previous.baseUrl !== provider.baseUrl };
}

export function exportConfiguration(configuration: Configuration, includeKeys = false): string {
  const providers = Object.fromEntries(Object.entries(configuration.providers).map(([id, provider]) => {
    if (!customProvider(provider)) return [id, { modelOverrides: provider.modelOverrides }];
    const { apiKey, ...fields } = provider;
    return [id, { ...fields, ...(includeKeys && apiKey && { apiKey }) }];
  }));
  return JSON.stringify({ schemaVersion: 1, settings: configuration.settings, providers }, null, 2);
}
