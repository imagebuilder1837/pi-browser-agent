import { authorizationTabs } from './subscription/authorization-tab.ts';
import { browserToolError, type BrowserToolName } from './browser/tool-contract.ts';
import { createBrowserTools } from './browser/tools.ts';
import { browserToolPort, type ServiceWorkerCommand } from './extension-messages.ts';
import type { RunOrigin } from './session/sessions.ts';

const offscreenPath = 'offscreen.html';
const offscreenUrl = chrome.runtime.getURL(offscreenPath);
const settingsUrl = chrome.runtime.getURL('settings.html');
const panelUrl = chrome.runtime.getURL('side-panel.html');
const authorization = authorizationTabs(event => {
  void chrome.runtime.sendMessage({ to: 'offscreen', event }).catch(() => {});
});
let epoch: Promise<string> | undefined;
function browserEpoch() {
  const key = 'browser-page-epoch';
  return epoch ??= chrome.storage.session.get(key).then(async stored => {
    if (typeof stored[key] === 'string') return stored[key];
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ [key]: id });
    return id;
  }).catch(error => { epoch = undefined; throw error; });
}
const browserTools = createBrowserTools(chrome, authorization.protectedIds, browserEpoch);
let creating: Promise<void> | undefined;

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen.createDocument({ url: offscreenPath, reasons: [chrome.offscreen.Reason.WORKERS],
    justification: 'Run Pi and isolated Code Mode Workers independently of the side panel.' })
    .finally(() => { creating = undefined; });
  await creating;
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message: ServiceWorkerCommand & { to?: string }, sender, respond) => {
  if (message?.to !== 'service-worker' || sender.id !== chrome.runtime.id) return;
  let task: Promise<void | boolean>;
  if (message.kind === 'ensure-offscreen' && (sender.url === panelUrl || sender.url === settingsUrl)) task = ensureOffscreen();
  else if (sender.url === offscreenUrl) {
    if (message.kind === 'open-authorization') task = authorization.open(message.request);
    else if (message.kind === 'close-authorization') task = authorization.close(message.attemptId);
    else if (message.kind === 'close-orphaned-authorization') task = authorization.closeOrphan(message.attemptId);
    else return;
  } else return;
  void task.then(orphanClosed => respond({ ok: true, orphanClosed }), () => respond({ ok: false }));
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== browserToolPort || port.sender?.id !== chrome.runtime.id || port.sender.url !== offscreenUrl) return;
  const controller = new AbortController();
  let invoked = false;
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener((message: { kind: 'cancel' } | {
    kind: 'invoke'; origin: RunOrigin; name: BrowserToolName; args: unknown;
  }) => {
    if (message?.kind === 'cancel') { controller.abort(); return; }
    if (invoked || message?.kind !== 'invoke') return;
    invoked = true;
    const { origin, name, args } = message;
    const invocation = typeof origin?.sessionId === 'string' && origin.sessionId && Number.isSafeInteger(origin.windowId)
      ? browserTools(origin)(name, args, controller.signal)
      : Promise.resolve(browserToolError('INVALID_ARGUMENTS', 'A browser-tool Run origin is required.'));
    void invocation.then(result => {
      try { port.postMessage(result); } catch { /* The calling Run already disconnected. */ }
    });
  });
});
