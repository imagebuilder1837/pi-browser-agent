import type { Protocol } from 'devtools-protocol';
import { BrowserAction, ToolFailure, untilAbort } from './cdp.ts';
import { DocumentSession, isWebUrl, mainDocument, mainFrame } from './elements.ts';
import type { DialogAction, navigationTypes } from './tool-contract.ts';
import { callbackPath } from '../subscription/openai-addresses.ts';

export type Navigation = {
  type: typeof navigationTypes[number]; url?: string; ignoreCache?: boolean;
  initScript?: string; handleBeforeUnload?: DialogAction;
};

export async function navigate(action: BrowserAction, input: Navigation, update: (url: string) => Promise<chrome.tabs.Tab | undefined>) {
  const page = action.page!;
  const navigation = { status: 'not_executed', url: input.url };
  const readiness = { status: 'not_started' };
  Object.assign(action.details, { navigation, readiness });
  let original: Protocol.Page.Frame | undefined;
  const frames = new Map<string, Protocol.Page.Frame>();
  const ready = new Set<string>();
  const same = new Set<string>();
  let dismissed = false;
  let expectedLoader: string | undefined;
  let expectedUrl = input.url;
  let sent = false;
  let committed = false;
  let changed = Promise.withResolvers<void>();
  const documentAccess = (url: string | undefined) => isWebUrl(url) ? 'ordinary_page' : 'unavailable';
  const refresh = () => {
    if (!sent) return;
    const frame = expectedLoader ? frames.get(expectedLoader) : [...frames.values()].at(-1);
    if (frame) {
      committed = true;
      navigation.status = 'committed';
      navigation.url = frame.url;
      action.details.documentAccess = documentAccess(frame.url);
      readiness.status = ready.has(frame.loaderId) ? 'ready' : 'pending';
    } else if (!expectedLoader && (expectedUrl ? same.has(expectedUrl) : same.size > 0)) {
      committed = true;
      navigation.status = 'same_document';
      navigation.url = expectedUrl ?? [...same].at(-1);
      action.details.documentAccess = documentAccess(navigation.url);
      readiness.status = 'ready';
    }
  };
  const observe = (method: string, params: any) => {
    if (!original) return;
    if (method === 'Page.frameNavigated') {
      const frame = params.frame as Protocol.Page.Frame;
      if (frame.parentId || frame.loaderId === original.loaderId) return;
      frames.set(frame.loaderId, frame);
      if (params.type === 'BackForwardCacheRestore') ready.add(frame.loaderId);
    } else if (method === 'Page.navigatedWithinDocument' && params.frameId === original.id) {
      same.add(params.url);
    } else if (method === 'Page.lifecycleEvent' && params.name === 'DOMContentLoaded') {
      ready.add(params.loaderId);
    } else if (method === 'Page.javascriptDialogClosed' && input.handleBeforeUnload === 'dismiss' && !params.result) {
      dismissed = true;
    } else return;
    refresh();
    changed.resolve();
  };
  if (input.handleBeforeUnload) action.answer = dialog => dialog.type === 'beforeunload'
    ? { accept: input.handleBeforeUnload === 'accept' } : undefined;

  const script = input.initScript === undefined ? undefined : {
    registration: 'not_started', execution: 'unknown', cleanup: 'not_needed', marker: `pi_init_${crypto.randomUUID()}`,
  };
  if (script) action.details.initScript = { registration: script.registration, execution: script.execution, cleanup: script.cleanup };
  let registration: Promise<Protocol.Page.AddScriptToEvaluateOnNewDocumentResponse> | undefined;
  page.listeners.add(observe);
  try {
    await action.watching(async () => {
      original = await mainFrame(action);
      await action.command('Page.setLifecycleEventsEnabled', { enabled: true });
      let entry: Protocol.Page.NavigationEntry | undefined;
      if (input.type === 'back' || input.type === 'forward') {
        const history = await action.command<Protocol.Page.GetNavigationHistoryResponse>('Page.getNavigationHistory');
        entry = history.entries[history.currentIndex + (input.type === 'back' ? -1 : 1)];
        if (!entry) throw new ToolFailure('HISTORY_END', `There is no ${input.type} history entry.`);
        expectedUrl = entry.url;
      }
      if (script) {
        const source = `if (window === window.top && ['http:', 'https:'].includes(location.protocol) &&
          !(location.protocol === 'http:' && location.hostname === '127.0.0.1' && Number(location.port) >= 49152 && location.pathname === ${JSON.stringify(callbackPath)})) {
          (0, eval)(${JSON.stringify(input.initScript)});
          globalThis[${JSON.stringify(script.marker)}] = true;
        }`;
        await action.run(() => {
          registration = page.send('Page.addScriptToEvaluateOnNewDocument', { source });
          script.registration = 'unknown';
          return registration;
        }, 'register_init_script');
        script.registration = 'registered';
      }
      sent = true;
      navigation.status = 'unknown';
      if (input.type === 'url' && !isWebUrl(input.url) && !/^https?:/i.test(input.url!)) {
        // The Tabs API lets Edge decide which non-web schemes it can open or hand off.
        const tab = await action.run(() => update(input.url!), 'request_navigation');
        refresh();
        if (!committed) {
          navigation.status = tab?.url === input.url && tab?.pendingUrl !== input.url ? 'opened' : 'requested';
          if (navigation.status === 'opened') action.details.documentAccess = documentAccess(tab?.url);
          readiness.status = 'not_applicable';
        }
      } else if (input.type === 'url') {
        const result = await action.command<Protocol.Page.NavigateResponse>('Page.navigate', { url: input.url }, 'request_navigation');
        expectedLoader = result.loaderId;
        refresh();
        if (result.isDownload || result.errorText && !dismissed) {
          if (!committed) navigation.status = result.isDownload ? 'handed_off' : 'failed';
          readiness.status = 'not_applicable';
          if (!result.isDownload) throw new ToolFailure('NAVIGATION_FAILED', `Edge reported ${result.errorText}.`);
        }
      } else if (entry) {
        await action.command('Page.navigateToHistoryEntry', { entryId: entry.id }, 'request_navigation');
      } else {
        await action.command('Page.reload', { ignoreCache: input.ignoreCache, loaderId: original.loaderId }, 'request_navigation');
      }
      while (true) {
        if (dismissed && !committed) {
          navigation.status = 'dismissed';
          readiness.status = 'not_applicable';
        }
        if (readiness.status === 'ready' || readiness.status === 'not_applicable') break;
        await action.run(() => changed.promise);
        changed = Promise.withResolvers<void>();
      }
      if (script && navigation.status === 'committed' && isWebUrl(navigation.url)) {
        const doc = new DocumentSession(action, await mainDocument(action));
        try {
          if (await doc.call(function (marker: string) {
            const global = globalThis as Record<string, unknown>;
            const ran = global[marker] === true;
            delete global[marker];
            return ran;
          }, undefined, [script.marker])) script.execution = 'observed';
        } finally { doc.release(); }
      }
    });
  } finally {
    page.listeners.delete(observe);
    if (readiness.status === 'pending' && action.budget.aborted) readiness.status = 'unknown';
    if (script) {
      if (registration) {
        script.cleanup = 'unknown';
        const removal = registration.then(({ identifier }) => page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }));
        try {
          await untilAbort(removal, action.budget);
          script.cleanup = 'removed';
        } catch { /* The awaiting tool can only report confirmed removal. */ }
      }
      action.details.initScript = { registration: script.registration, execution: script.execution, cleanup: script.cleanup };
    }
  }
  return { status: 'ok', ...action.details };
}
