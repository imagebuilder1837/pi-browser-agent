import type { Protocol } from 'devtools-protocol';
import { browserToolError, type InvokeBrowserTool } from './browser-tool-contract.ts';
import { isAuthorizationCallback } from './openai-addresses.ts';

type Browser = {
  tabs: Pick<typeof chrome.tabs, 'get' | 'query'>;
  debugger: Pick<typeof chrome.debugger, 'attach' | 'sendCommand' | 'detach'>;
};

function untilAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

function isWebUrl(url?: string) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !isAuthorizationCallback(parsed);
  } catch { return false; }
}

export function createBrowserTools(browser: Browser, authorizationTabIds: () => Promise<ReadonlySet<number>>): InvokeBrowserTool {
  function visible(tab: chrome.tabs.Tab, protectedIds: ReadonlySet<number>): tab is chrome.tabs.Tab & { id: number; url: string } {
    return tab.id !== undefined && !protectedIds.has(tab.id) && isWebUrl(tab.url) && (!tab.pendingUrl || isWebUrl(tab.pendingUrl));
  }

  return async (name, args, signal) => {
    if (name === 'list_pages') {
      const budget = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      try {
        budget.throwIfAborted();
        const tabs = await untilAbort(browser.tabs.query({}), budget);
        const protectedIds = await untilAbort(authorizationTabIds(), budget);
        const pages = tabs.filter(tab => visible(tab, protectedIds)).map(tab => ({
          pageId: tab.id, windowId: tab.windowId, title: tab.title ?? '', url: tab.url, active: tab.active,
        }));
        return { status: 'ok', pages };
      } catch {
        return browserToolError(budget.aborted ? 'CANCELLED_OR_TIMEOUT' : 'BROWSER_UNAVAILABLE', 'Unable to list pages.');
      }
    }
    if (name !== 'evaluate_script') return browserToolError('UNKNOWN_TOOL', 'Unknown browser tool.');
    const input = args as { pageId?: number; function?: string; args?: unknown[]; timeout?: number } | null;
    if (!input || !Number.isSafeInteger(input.pageId) || typeof input.function !== 'string' || !input.function.trim() ||
        (input.args !== undefined && !Array.isArray(input.args)) ||
        (input.timeout !== undefined && (!Number.isSafeInteger(input.timeout) || input.timeout < 1 || input.timeout > 2 ** 31 - 1))) {
      return browserToolError('INVALID_ARGUMENTS', 'Expected a pageId, function string, and optional argument array and positive timeout.');
    }
    const pageId = input.pageId!;
    const timeout = input.timeout ?? 5000;
    const budget = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const detach = () => browser.debugger.detach({ tabId: pageId }).catch(() => {});
    const allowed = async () => {
      const tab = await untilAbort(browser.tabs.get(pageId), budget).catch(() => undefined);
      budget.throwIfAborted();
      return tab && visible(tab, await untilAbort(authorizationTabIds(), budget));
    };
    let attached = false;
    let sent = false;
    try {
      budget.throwIfAborted();
      if (!await allowed()) return browserToolError('PAGE_UNAVAILABLE', 'Page is closed or outside the browser tools’ scope.');
      budget.throwIfAborted();
      const attaching = browser.debugger.attach({ tabId: pageId }, '1.3');
      try {
        await untilAbort(attaching, budget);
        attached = true;
      } catch (error) {
        if (budget.aborted) void attaching.then(detach, () => {});
        throw error;
      }
      if (!await allowed()) return browserToolError('PAGE_UNAVAILABLE', 'Page is closed or outside the browser tools’ scope.');
      const params: Protocol.Runtime.EvaluateRequest = {
        expression: `(${input.function})(${(input.args ?? []).map(value => JSON.stringify(value)).join(',')})`,
        awaitPromise: true, returnByValue: true, timeout,
      };
      budget.throwIfAborted();
      sent = true;
      const response = await untilAbort(browser.debugger.sendCommand({ tabId: pageId }, 'Runtime.evaluate', params),
        budget) as Protocol.Runtime.EvaluateResponse | undefined;
      if (!response?.result) return browserToolError('CDP_UNAVAILABLE', 'No evaluation result was received.', 'unknown');
      if (response.exceptionDetails || response.result.unserializableValue !== undefined) {
        return browserToolError('SCRIPT_ERROR', 'The page function threw or returned a non-JSON value.', 'unknown');
      }
      return { status: 'ok', value: response.result.value ?? null };
    } catch {
      const code = signal.aborted ? 'CANCELLED' : budget.aborted ? 'TIMEOUT' : 'CDP_UNAVAILABLE';
      return browserToolError(code, 'Unable to complete the page evaluation.', sent ? 'unknown' : 'not_executed');
    } finally {
      if (attached) await untilAbort(detach(), budget).catch(() => {});
    }
  };
}
