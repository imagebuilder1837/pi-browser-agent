import type { AuthorizationEvent } from './subscription/authorization-tab.ts';
import { browserToolInvoker } from './browser/tool-client.ts';
import { browserToolError, type BrowserToolName } from './browser/tool-contract.ts';
import { executeCode } from './codemode/execute.ts';
import { configurationStore } from './providers/configuration-store.ts';
import type { ConfigurationChange } from './providers/configuration.ts';
import { configurationPort, panelPort, serviceWorker, settingsPort, type ConfigurationMessage,
  type PanelCommand, type PanelMessage, type SettingsCommand, type Snapshot } from './extension-messages.ts';
import { createModelPool } from './providers/model-pool.ts';
import { createProviderSessions } from './session/provider-sessions.ts';
import { sessionStore } from './session/session-store.ts';
import type { RunOrigin, SessionPanel } from './session/sessions.ts';
import { createSubscription } from './subscription/subscription.ts';

const panels = new Set<chrome.runtime.Port>();
const settings = new Set<chrome.runtime.Port>();
const subscription = createSubscription({
  open: request => serviceWorker({ kind: 'open-authorization', request }),
  close: attemptId => serviceWorker({ kind: 'close-authorization', attemptId }),
  closeOrphan: async attemptId => (await serviceWorker({ kind: 'close-orphaned-authorization', attemptId })).orphanClosed === true,
}, publish);
const subscriptionReady = subscription.restore();
const sessions = createProviderSessions(configurationStore(), { store: sessionStore(), changed: publishPanels,
  resolveModel: ref => modelPool.resolveRunModel(ref),
  executeCode: (origin, code, signal, store) => executeCode(code, signal,
    (name, args, toolSignal) => invokeBrowserTool(origin, name, args, toolSignal), { store }),
});
const modelPool = createModelPool(sessions.currentConfiguration, subscription);
const panelReady = Promise.all([subscriptionReady, sessions.ready]);
void panelReady.catch(() => {});

function post(port: chrome.runtime.Port, message: Snapshot | PanelMessage | ConfigurationMessage) {
  try { port.postMessage(message); } catch { /* The receiving page closed. */ }
}

function panelSnapshot(): PanelMessage {
  return { kind: 'snapshot', subscription: subscription.view(), sessions: sessions.views(), modelOptions: modelPool.choices(),
    providerRevision: sessions.providerRevision(), ...sessions.currentConfiguration().settings };
}

function publishPanels() {
  if (!panels.size) return;
  const snapshot = panelSnapshot();
  for (const port of panels) post(port, snapshot);
}

function publish() {
  const snapshot: Snapshot = { subscription: subscription.view() };
  for (const port of settings) post(port, snapshot);
  publishPanels();
}

chrome.runtime.onMessage.addListener((message: { to?: string; event?: AuthorizationEvent }, sender) => {
  if (message?.to !== 'offscreen' || sender.id !== chrome.runtime.id || !message.event ||
      (sender.url && sender.url !== chrome.runtime.getURL('service-worker.js'))) return;
  void subscription.authorizationEvent(message.event);
});

function invokeBrowserTool(origin: RunOrigin, name: BrowserToolName, args: unknown, signal: AbortSignal) {
  if (subscription.view().authorizationNeedsConfirmation) return Promise.resolve(browserToolError('AUTHORIZATION_INTERRUPTED',
    'Close the previous ChatGPT authorization tab and confirm in Settings to resume browser tools.'));
  return browserToolInvoker(origin)(name, args, signal);
}

function settingsCommand(command: SettingsCommand) {
  if (command.kind === 'sign-in' || command.kind === 'enable-usage' || command.kind === 'switch-account') return subscription.signIn(command.kind);
  if (command.kind === 'cancel-sign-in') return subscription.cancel();
  if (command.kind === 'confirm-authorization-closed') return subscription.confirmAuthorizationClosed();
  if (command.kind === 'refresh-models') return subscription.refreshModels(true);
  if (command.kind === 'sign-out') return subscription.signOut();
}

chrome.runtime.onConnect.addListener(port => {
  if (port.sender?.id !== chrome.runtime.id) return;
  const fromSettings = port.sender.url === chrome.runtime.getURL('settings.html');
  if (port.name === configurationPort && fromSettings) {
    const unavailable = () => post(port, { kind: 'configuration-unavailable' });
    void sessions.readConfiguration().then(configuration => post(port, { kind: 'configuration', configuration }), unavailable);
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
    port.onMessage.addListener((change: ConfigurationChange) => {
      void sessions.changeConfiguration(change).then(result => post(port, { kind: 'configuration-result', result }), unavailable);
    });
    return;
  }
  const isPanel = port.name === panelPort && port.sender.url === chrome.runtime.getURL('side-panel.html');
  const isSettings = port.name === settingsPort && fromSettings;
  if (!isPanel && !isSettings) return;
  let disconnected = false;
  const panel: SessionPanel = { send: message => post(port, message), connected: () => !disconnected };
  port.onDisconnect.addListener(() => {
    disconnected = true;
    void chrome.runtime.lastError;
    panels.delete(port);
    settings.delete(port);
    if (isPanel) void sessions.disconnect(panel).catch(() => {});
  });
  if (isPanel) {
    void panelReady.then(() => {
      if (disconnected) return;
      post(port, panelSnapshot());
      panels.add(port);
      port.onMessage.addListener((command: PanelCommand) => {
        if (command.kind === 'check-models') void subscription.refreshModels();
        else void sessions.command(command, panel);
      });
      void subscription.refreshModels();
    }, () => post(port, { kind: 'problem', reason: 'session-storage-failed' }));
  } else {
    void subscriptionReady.then(() => {
      if (disconnected) return;
      post(port, { subscription: subscription.view() });
      settings.add(port);
      port.onMessage.addListener(command => { void settingsCommand(command); });
      if (subscription.view().authorizationNeedsConfirmation) void subscription.recoverAuthorization();
      void subscription.refreshModels();
    });
  }
});
