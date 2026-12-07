import type { AuthorizationEvent } from './authorization-tab.ts';
import { browserToolError, type BrowserToolName } from './browser-tool-contract.ts';
import { executeCode } from './codemode.ts';
import { browserToolPort, panelPort, serviceWorker, settingsPort,
  type PanelCommand, type PanelMessage, type SettingsCommand, type Snapshot } from './extension-messages.ts';
import { sessionStore } from './session-store.ts';
import { createSessions, type RunOrigin, type SessionPanel } from './sessions.ts';
import { subscriptionRunModel } from './subscription-run-model.ts';
import { createSubscription } from './subscription.ts';

const panels = new Set<chrome.runtime.Port>();
const settings = new Set<chrome.runtime.Port>();
const subscription = createSubscription({
  open: request => serviceWorker({ kind: 'open-authorization', request }),
  close: attemptId => serviceWorker({ kind: 'close-authorization', attemptId }),
}, publish, () => { void sessions.stopProvider('openai'); });
const subscriptionReady = serviceWorker({ kind: 'close-orphaned-authorization' }).catch(() => undefined)
  .then(result => subscription.restore(result?.orphanClosed));
const sessions = createSessions({ store: sessionStore(), changed: publishPanels,
  resolveModel(ref) {
    if (ref.provider !== 'openai') return;
    const option = subscription.view().models.find(model => model.id === ref.id);
    return option && subscriptionRunModel(option, subscription.getAccessToken);
  },
  executeCode: (origin, code, signal, store) => executeCode(code, signal,
    (name, args, toolSignal) => invokeBrowserTool(origin, name, args, toolSignal), { store }),
});
const panelReady = Promise.all([subscriptionReady, sessions.ready]);
void panelReady.catch(() => {});

function post(port: chrome.runtime.Port, message: Snapshot | PanelMessage) {
  try { port.postMessage(message); } catch { /* The receiving page closed. */ }
}

function panelSnapshot(): PanelMessage {
  return { kind: 'snapshot', subscription: subscription.view(), sessions: sessions.views() };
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
  return new Promise<unknown>(resolve => {
    const stopped = () => browserToolError('CANCELLED', 'Browser tool stopped.', 'unknown');
    if (signal.aborted) return resolve(stopped());
    if (subscription.view().authorizationNeedsConfirmation) return resolve(browserToolError('AUTHORIZATION_INTERRUPTED',
      'Close the previous ChatGPT authorization tab and confirm in Settings to resume browser tools.'));
    const port = chrome.runtime.connect({ name: browserToolPort });
    let finished = false;
    const cancel = () => finish(stopped());
    function finish(result: unknown) {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', cancel);
      port.disconnect();
      resolve(result);
    }
    signal.addEventListener('abort', cancel, { once: true });
    port.onMessage.addListener(finish);
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish(browserToolError('BROWSER_UNAVAILABLE', 'Browser tools disconnected.', 'unknown'));
    });
    try { port.postMessage({ ...origin, name, args }); }
    catch { finish(browserToolError('BROWSER_UNAVAILABLE', 'Browser tools disconnected.', 'unknown')); }
  });
}

function settingsCommand(command: SettingsCommand) {
  if (command.kind === 'sign-in' || command.kind === 'enable-usage' || command.kind === 'switch-account') return subscription.signIn(command.kind);
  if (command.kind === 'cancel-sign-in') return subscription.cancel();
  if (command.kind === 'confirm-authorization-closed') return subscription.confirmAuthorizationClosed();
  if (command.kind === 'load-models') return subscription.loadModels();
  if (command.kind === 'sign-out') return subscription.signOut();
}

chrome.runtime.onConnect.addListener(port => {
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
      port.onMessage.addListener((command: PanelCommand) => { void sessions.command(command, panel); });
    }, () => post(port, { kind: 'problem', reason: 'session-storage-failed' }));
  } else {
    void subscriptionReady.then(() => {
      if (disconnected) return;
      post(port, { subscription: subscription.view() });
      settings.add(port);
      port.onMessage.addListener(command => { void settingsCommand(command); });
    });
  }
});
