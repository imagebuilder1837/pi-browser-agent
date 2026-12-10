import type { CreateModelsOptions } from '@earendil-works/pi-ai/models';

export type CredentialStore = NonNullable<CreateModelsOptions['credentials']>;
export type ModelsStore = NonNullable<CreateModelsOptions['modelsStore']>;
export type StoredCredential = NonNullable<Awaited<ReturnType<CredentialStore['read']>>>;

export interface ModelRef { provider: string; id: string }
export interface ModelChoice extends ModelRef {
  name: string;
  providerName: string;
  contextWindow: number;
  maxTokens: number;
  estimated?: boolean;
}

export const modelKey = ({ provider, id }: ModelRef) => `${provider}/${id}`;
