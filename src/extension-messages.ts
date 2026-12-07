import type { AuthorizationTabRequest } from './authorization-tab.ts';
import type { ProviderRename } from './configuration.ts';
import type { ModelChoice } from './model-options.ts';
import type { RunResult } from './run.ts';
import type { SubscriptionView } from './subscription.ts';

export type ServiceWorkerCommand = { kind: 'ensure-offscreen' | 'close-orphaned-authorization' }
  | { kind: 'open-authorization'; request: AuthorizationTabRequest }
  | { kind: 'close-authorization'; attemptId: string };
export type SettingsCommand = { kind: 'sign-in' | 'enable-usage' | 'switch-account' | 'cancel-sign-in' |
  'confirm-authorization-closed' | 'load-models' | 'sign-out' };
export type PanelCommand = { kind: 'run'; modelId: string; prompt: string } | { kind: 'stop'; runId: string };
export type RunView = { id: string } & (RunResult | { status: 'running' | 'stopping' });
export interface Snapshot {
  subscription: SubscriptionView;
  modelOptions: ModelChoice[];
  swapSteeringAndFollowUp: boolean;
  providerRename?: ProviderRename;
  run?: RunView;
}
export const browserToolPort = 'browser-tool';
export const settingsPort = 'settings';
export const panelPort = 'side-panel';

export async function serviceWorker(command: ServiceWorkerCommand) {
  const response = await chrome.runtime.sendMessage({ ...command, to: 'service-worker' });
  if (!response?.ok) throw new Error('Extension background is unavailable');
  return response as { orphanClosed?: boolean };
}
