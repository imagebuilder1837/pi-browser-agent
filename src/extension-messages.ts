import type { AuthorizationTabRequest } from './authorization-tab.ts';
import type { PanelReply, SessionView } from './sessions.ts';
export type { PanelCommand } from './sessions.ts';
import type { SubscriptionView } from './subscription.ts';

export type ServiceWorkerCommand = { kind: 'ensure-offscreen' | 'close-orphaned-authorization' }
  | { kind: 'open-authorization'; request: AuthorizationTabRequest }
  | { kind: 'close-authorization'; attemptId: string };
export type SettingsCommand = { kind: 'sign-in' | 'cancel-sign-in' | 'load-models' };
export interface Snapshot { subscription: SubscriptionView }
export type PanelMessage = ({ kind: 'snapshot'; sessions: SessionView[] } & Snapshot) | PanelReply;
export const browserToolPort = 'browser-tool';
export const settingsPort = 'settings';
export const panelPort = 'side-panel';

export async function serviceWorker(command: ServiceWorkerCommand) {
  const response = await chrome.runtime.sendMessage({ ...command, to: 'service-worker' });
  if (!response?.ok) throw new Error('Extension background is unavailable');
}
