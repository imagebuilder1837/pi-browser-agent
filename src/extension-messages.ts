import type { AuthorizationTabRequest } from './subscription/authorization-tab.ts';
import type { Configuration, ConfigurationResult } from './providers/configuration.ts';
import type { ModelChoice } from './providers/model-options.ts';
import type { PanelCommand as SessionPanelCommand, PanelReply, SessionView } from './session/sessions.ts';
import type { SubscriptionView } from './subscription/subscription.ts';

export type PanelCommand = SessionPanelCommand | { kind: 'check-models' };
export type ConfigurationMessage = { kind: 'configuration'; configuration: Configuration }
  | { kind: 'configuration-result'; result: ConfigurationResult }
  | { kind: 'configuration-unavailable' };

export type ServiceWorkerCommand = { kind: 'ensure-offscreen' }
  | { kind: 'open-authorization'; request: AuthorizationTabRequest }
  | { kind: 'close-authorization' | 'close-orphaned-authorization'; attemptId: string };
export type SettingsCommand = { kind: 'sign-in' | 'enable-usage' | 'switch-account' | 'cancel-sign-in' |
  'confirm-authorization-closed' | 'refresh-models' | 'sign-out' };
export interface Snapshot { subscription: SubscriptionView }
export type PanelMessage = ({ kind: 'snapshot'; sessions: SessionView[]; modelOptions: ModelChoice[];
  swapSteeringAndFollowUp: boolean; providerRevision: number } & Snapshot) | PanelReply;
export const browserToolPort = 'browser-tool';
export const configurationPort = 'configuration';
export const settingsPort = 'settings';
export const panelPort = 'side-panel';

export async function serviceWorker(command: ServiceWorkerCommand) {
  const response = await chrome.runtime.sendMessage({ ...command, to: 'service-worker' });
  if (!response?.ok) throw new Error('Extension background is unavailable');
  return response as { orphanClosed?: boolean };
}
