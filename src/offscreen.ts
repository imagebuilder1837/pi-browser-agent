import type { AuthorizationEvent } from './authorization-tab.ts';
import { browserToolInvoker } from './browser-tool-client.ts';
import { browserToolError, type BrowserToolName } from './browser-tool-contract.ts';
import { executeCode } from './codemode.ts';
import { configurationRuntime } from './configuration-runtime.ts';
import { subscriptionOverrides } from './configuration.ts';
import { configuredModelOptions, customProviderRequest } from './custom-provider.ts';
import { panelPort, serviceWorker, settingsPort,
  type PanelCommand, type PanelMessage, type SettingsCommand, type Snapshot } from './extension-messages.ts';
import { subscriptionProviderId } from './model-options.ts';
import { sessionStore } from './session-store.ts';
import { createSessions, type RunOrigin, type SessionPanel } from './sessions.ts';
import { subscriptionModelResolver, subscriptionRunModel } from './subscription-run-model.ts';
import { createSubscription, type SubscriptionView } from './subscription.ts';

const panels = new Set<chrome.runtime.Port>();
const settings = new Set<chrome.runtime.Port>();
const subscription = createSubscription({
  open: request => serviceWorker({ kind: 'open-authorization', request }),
  close: attemptId => serviceWorker({ kind: 'close-authorization', attemptId }),
  closeOrphan: async attemptId => (await serviceWorker({ kind: 'close-orphaned-authorization', attemptId })).orphanClosed === true,
}, publish);
const subscriptionReady = subscription.restore();
const configuration = configurationRuntime(rename => sessions.renameProvider(rename), publishPanels);
const sessions = createSessions({ store: sessionStore(), changed: publishPanels,
  resolveModel(ref) {
    const configured = configuration.current();
    if (ref.provider !== subscriptionProviderId) return customProviderRequest(configured, ref);
    const view = subscription.view();
    const option = view.models.find(model => model.id === ref.id);
    return option && subscriptionRunModel(resolveSubscriptionModels(view, subscriptionOverrides(configured))(option).model,
      subscription.runAccess());
  },
  executeCode: (origin, code, signal, store) => executeCode(code, signal,
    (name, args, toolSignal) => invokeBrowserTool(origin, name, args, toolSignal), { store }),
});
const panelReady = Promise.all([subscriptionReady, sessions.ready, configuration.ready]);
void panelReady.catch(() => {});

function post(port: chrome.runtime.Port, message: Snapshot | PanelMessage) {
  try { port.postMessage(message); } catch { /* The receiving page closed. */ }
}

function resolveSubscriptionModels(view: SubscriptionView, overrides: ReturnType<typeof subscriptionOverrides>) {
  const resolve = subscriptionModelResolver(view.models, subscription.parameterModels());
  return (option: SubscriptionView['models'][number]) => resolve(option, Object.hasOwn(overrides, option.id) ? overrides[option.id] : undefined);
}

function panelSnapshot(): PanelMessage {
  const view = subscription.view();
  const configured = configuration.current();
  const resolve = resolveSubscriptionModels(view, subscriptionOverrides(configured));
  const modelOptions = [...view.models.map(option => {
    const { model: { name, contextWindow, maxTokens }, estimated } = resolve(option);
    return { id: option.id, name, contextWindow, maxTokens, estimated, provider: subscriptionProviderId, providerName: 'ChatGPT' };
  }), ...configuredModelOptions(configured)];
  return { kind: 'snapshot', subscription: view, sessions: sessions.views(), modelOptions,
    providerRevision: configuration.providerRevision(), ...configured.settings };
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
  if (configuration.connect(port)) return;
  if (port.sender?.id !== chrome.runtime.id) return;
  const isPanel = port.name === panelPort && port.sender.url === chrome.runtime.getURL('side-panel.html');
  const isSettings = port.name === settingsPort && port.sender.url === chrome.runtime.getURL('settings.html');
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
        else void sessions.command(command, panel, () =>
          command.kind !== 'run' && command.kind !== 'select-model' || command.model.provider === subscriptionProviderId ||
          configuration.isCurrentProvider(command.model.provider, command.providerRevision));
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
