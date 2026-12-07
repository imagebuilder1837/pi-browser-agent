import '../../src/service-worker.ts';

const local = 'http://127.0.0.1:48719/edge.html';
const fixtureRuns = new Map<number, {
  targetTabId?: number; stage: string; events: { stage: string; event: string; tabId: number }[];
}>();
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const run = fixtureRuns.get(windowId);
  run?.events.push({ stage: run.stage, event: 'tab activated', tabId });
});
chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  if (tabId === undefined || (method !== 'Page.javascriptDialogOpening' && method !== 'Page.javascriptDialogClosed')) return;
  for (const run of fixtureRuns.values()) {
    if (run.targetTabId === tabId) {
      const event = method === 'Page.javascriptDialogClosed' ? 'dialog closed' :
        params?.type === 'beforeunload' && params?.hasBrowserHandler ? 'native beforeunload opened' : 'page dialog opened';
      run.events.push({ stage: run.stage, event, tabId });
    }
  }
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message === 'start-browser-tool-fixture' && sender.url === `${local}?foreground` && sender.tab?.id !== undefined) {
    const { id: tabId, windowId } = sender.tab;
    void (async () => {
      if (!await chrome.offscreen.hasDocument()) await chrome.offscreen.createDocument({
        url: 'offscreen.html', reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Exercise the real Code Mode Worker on local fixtures.',
      });
      fixtureRuns.set(windowId, { stage: 'start', events: [] });
      await chrome.runtime.sendMessage({ kind: 'run-browser-tool-fixture', tabId, windowId, local });
    })().then(() => respond(true), error => respond(String(error)));
    return true;
  }
  if (sender.url !== chrome.runtime.getURL('offscreen.html')) return;
  const run = fixtureRuns.get(message.windowId);
  if (!run) return;
  if (message.kind === 'observe-fixture-focus') {
    if (message.stage) run.stage = message.stage;
    if (message.targetTabId !== undefined) run.targetTabId = message.targetTabId;
    void Promise.all([chrome.tabs.query({ windowId: message.windowId, active: true }), chrome.windows.get(message.windowId)])
      .then(([[tab], window]) => respond({ active: tab.id, focused: window.focused }));
    return true;
  }
  if (message.kind === 'finish-fixture-focus-trace') {
    fixtureRuns.delete(message.windowId);
    respond(run.events);
  }
});
