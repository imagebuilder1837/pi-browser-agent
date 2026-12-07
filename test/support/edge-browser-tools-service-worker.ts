import '../../src/service-worker.ts';

const local = 'http://127.0.0.1:48719/edge.html';
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message === 'start-browser-tool-fixture' && sender.url === `${local}?foreground` && sender.tab?.id !== undefined) {
    const { id: tabId, windowId } = sender.tab;
    void (async () => {
      if (!await chrome.offscreen.hasDocument()) await chrome.offscreen.createDocument({
        url: 'offscreen.html', reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Exercise the real Code Mode Worker on local fixtures.',
      });
      await chrome.runtime.sendMessage({ kind: 'run-browser-tool-fixture', tabId, windowId, local });
    })().then(() => respond(true), error => respond(String(error)));
    return true;
  }
  if (message.kind === 'observe-fixture-focus' && sender.url === chrome.runtime.getURL('offscreen.html')) {
    void Promise.all([chrome.tabs.query({ windowId: message.windowId, active: true }), chrome.windows.get(message.windowId)])
      .then(([[tab], window]) => respond({ active: tab.id, focused: window.focused }));
    return true;
  }
});
