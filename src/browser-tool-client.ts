import { browserToolError, type BrowserToolContext, type InvokeBrowserTool } from './browser-tool-contract.ts';
import { browserToolPort } from './extension-messages.ts';

export function browserToolInvoker(context: BrowserToolContext): InvokeBrowserTool {
  return (name, args, signal) => new Promise(resolve => {
    if (signal.aborted) return resolve(browserToolError('CANCELLED', 'Browser tool stopped before dispatch.'));
    const port = chrome.runtime.connect({ name: browserToolPort });
    let finished = false;
    const cancel = () => {
      try { port.postMessage({ kind: 'cancel' }); }
      catch { finish(browserToolError('CANCELLED', 'Browser tool stopped after dispatch.', 'unknown')); }
    };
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
      finish(browserToolError('BROWSER_UNAVAILABLE', 'Browser tools disconnected after dispatch.', 'unknown'));
    });
    try { port.postMessage({ kind: 'invoke', context, name, args }); }
    catch { finish(browserToolError('BROWSER_UNAVAILABLE', 'The browser tool request could not be dispatched.')); }
  });
}
