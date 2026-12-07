import type { AuthorizationEvent } from './authorization-tab.ts';
import { browserToolError, type InvokeBrowserTool } from './browser-tool-contract.ts';
import { executeCode } from './codemode.ts';
import { configurationRuntime } from './configuration-runtime.ts';
import { subscriptionOverrides, subscriptionProviderId, type ProviderRename } from './configuration.ts';
import { configuredModelOptions, customProviderRequest } from './custom-provider.ts';
import { browserToolPort, panelPort, serviceWorker, settingsPort,
  type PanelCommand, type RunView, type SettingsCommand, type Snapshot } from './extension-messages.ts';
import { modelSelection } from './model-options.ts';
import { runPrompt } from './run.ts';
import { subscriptionRunModel } from './subscription-run-model.ts';
import { createSubscription } from './subscription.ts';

const connections = new Set<chrome.runtime.Port>();
let run: RunView | undefined;
let active: { id: string; controller: AbortController } | undefined;
const subscription = createSubscription({
  open: request => serviceWorker({ kind: 'open-authorization', request }),
  close: attemptId => serviceWorker({ kind: 'close-authorization', attemptId }),
}, publish);
const configuration = configurationRuntime(rename => publish(rename));
const ready = Promise.all([configuration.ready,
  serviceWorker({ kind: 'close-orphaned-authorization' }).catch(() => {}).then(() => subscription.restore())]);

function publish(providerRename?: ProviderRename) {
  const view = subscription.view();
  const configured = configuration.current();
  const modelOptions = [...view.models.map(option => ({ ...option, provider: subscriptionProviderId, providerName: 'ChatGPT' })),
    ...configuredModelOptions(configured)];
  const snapshot: Snapshot = { subscription: view, modelOptions, ...configured.settings, providerRename, run };
  for (const port of connections) {
    try { port.postMessage(snapshot); }
    catch { connections.delete(port); }
  }
}

chrome.runtime.onMessage.addListener((message: { to?: string; event?: AuthorizationEvent }, sender) => {
  if (message?.to !== 'offscreen' || sender.id !== chrome.runtime.id || !message.event ||
      (sender.url && sender.url !== chrome.runtime.getURL('service-worker.js'))) return;
  void subscription.authorizationEvent(message.event);
});

const invokeBrowserTool: InvokeBrowserTool = (name, args, signal) => new Promise(resolve => {
  const stopped = () => browserToolError('CANCELLED', 'Browser tool stopped.', 'unknown');
  if (signal.aborted) return resolve(stopped());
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
  try { port.postMessage({ name, args }); }
  catch { finish(browserToolError('BROWSER_UNAVAILABLE', 'Browser tools disconnected.', 'unknown')); }
});

async function panelCommand(command: PanelCommand) {
  if (command.kind === 'stop') {
    if (active?.id !== command.runId || active.controller.signal.aborted) return;
    run = { id: active.id, status: 'stopping' };
    active.controller.abort();
    publish();
    return;
  }
  if (command.kind !== 'run' || active || typeof command.prompt !== 'string' || !command.prompt.trim()) return;
  const selection = modelSelection(command.modelId);
  const configured = configuration.current();
  const subscriptionModel = selection?.provider === subscriptionProviderId
    ? subscription.view().models.find(option => option.id === selection.id) : undefined;
  const overrides = subscriptionOverrides(configured);
  const model = subscriptionModel ? subscriptionRunModel(subscriptionModel, subscription.getAccessToken,
    undefined, Object.hasOwn(overrides, subscriptionModel.id) ? overrides[subscriptionModel.id] : undefined)
    : selection && customProviderRequest(configured, selection);
  if (!model) { publish(); return; }
  const id = crypto.randomUUID();
  const controller = new AbortController();
  active = { id, controller };
  run = { id, status: 'running' };
  publish();
  const result = await runPrompt({ model, prompt: command.prompt, signal: controller.signal,
    executeCode: (code, signal) => executeCode(code, signal, invokeBrowserTool) });
  active = undefined;
  run = { id, ...result };
  publish();
}

function settingsCommand(command: SettingsCommand) {
  if (command.kind === 'sign-in') return subscription.signIn();
  if (command.kind === 'cancel-sign-in') return subscription.cancel();
  if (command.kind === 'load-models') return subscription.loadModels();
}

chrome.runtime.onConnect.addListener(port => {
  if (configuration.connect(port)) return;
  if (port.sender?.id !== chrome.runtime.id) return;
  const isPanel = port.name === panelPort && port.sender.url === chrome.runtime.getURL('side-panel.html');
  const isSettings = port.name === settingsPort && port.sender.url === chrome.runtime.getURL('settings.html');
  if (!isPanel && !isSettings) return;
  let disconnected = false;
  port.onDisconnect.addListener(() => {
    disconnected = true;
    void chrome.runtime.lastError;
    connections.delete(port);
  });
  void ready.then(() => {
    if (disconnected) return;
    connections.add(port);
    publish();
    port.onMessage.addListener(command => {
      if (isPanel) void panelCommand(command);
      else void settingsCommand(command);
    });
  });
});
