import type { AuthorizationTabRequest } from './authorization-tab.ts';
import type { ModelChoice } from './model-options.ts';
import type { PanelCommand as SessionPanelCommand, PanelReply, SessionView } from './sessions.ts';
export type PanelCommand = SessionPanelCommand | { kind: 'check-models' };
import type { SubscriptionView } from './subscription.ts';

export type ServiceWorkerCommand = { kind: 'ensure-offscreen' | 'close-orphaned-authorization' }
  | { kind: 'open-authorization'; request: AuthorizationTabRequest }
  | { kind: 'close-authorization'; attemptId: string };
export type SettingsCommand = { kind: 'sign-in' | 'enable-usage' | 'switch-account' | 'cancel-sign-in' |
  'confirm-authorization-closed' | 'refresh-models' | 'sign-out' };
export interface Snapshot { subscription: SubscriptionView }
export type PanelMessage = ({ kind: 'snapshot'; sessions: SessionView[]; modelOptions: ModelChoice[];
  swapSteeringAndFollowUp: boolean } & Snapshot) | PanelReply;
export const browserToolPort = 'browser-tool';
export const settingsPort = 'settings';
export const panelPort = 'side-panel';

export async function serviceWorker(command: ServiceWorkerCommand) {
  const response = await chrome.runtime.sendMessage({ ...command, to: 'service-worker' });
  if (!response?.ok) throw new Error('Extension background is unavailable');
  return response as { orphanClosed?: boolean };
}
