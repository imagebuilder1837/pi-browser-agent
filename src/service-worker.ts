import { authorizationTabs } from './authorization-tab.ts';
import { browserToolError } from './browser-tool-contract.ts';
import { createBrowserTools } from './browser-tools.ts';
import { browserToolPort, type ServiceWorkerCommand } from './extension-messages.ts';

const offscreenPath = 'offscreen.html';
const offscreenUrl = chrome.runtime.getURL(offscreenPath);
const settingsUrl = chrome.runtime.getURL('settings.html');
const panelUrl = chrome.runtime.getURL('side-panel.html');
const authorization = authorizationTabs(event => {
  void chrome.runtime.sendMessage({ to: 'offscreen', event }).catch(() => {});
});
const browserTools = createBrowserTools(chrome, authorization.protectedIds);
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
    else if (message.kind === 'close-orphaned-authorization') task = authorization.closeOrphan();
    else return;
  } else return;
  void task.then(orphanClosed => respond({ ok: true, orphanClosed }), () => respond({ ok: false }));
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== browserToolPort || port.sender?.id !== chrome.runtime.id || port.sender.url !== offscreenUrl) return;
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(function invoke({ name, args }) {
    port.onMessage.removeListener(invoke);
    void browserTools(name, args, controller.signal).catch(() =>
      browserToolError('BROWSER_UNAVAILABLE', 'Unable to complete the browser tool.', 'unknown')).then(result => {
      if (!controller.signal.aborted) {
        try { port.postMessage(result); } catch { /* The calling Run already disconnected. */ }
      }
    });
  });
});
