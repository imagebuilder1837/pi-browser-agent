import type { Protocol } from 'devtools-protocol';

export type Debugger = Pick<typeof chrome.debugger, 'attach' | 'detach' | 'sendCommand' | 'onEvent' | 'onDetach'>;
export type Dialog = Pick<Protocol.Page.JavascriptDialogOpeningEvent, 'type' | 'message'> & { dialogId: string };
export type DialogAnswer = { accept: boolean; promptText?: string };
export class ToolFailure extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
export class PendingDialog extends Error {
  readonly dialog: Dialog;
  readonly when: 'before' | 'during';
  constructor(dialog: Dialog, when: PendingDialog['when']) {
    super('A page dialog is waiting for an answer.');
    this.dialog = dialog;
    this.when = when;
  }
}

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function untilAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

export class CdpPage {
  readonly disconnected = new AbortController();
  readonly listeners = new Set<(method: string, params: any) => void>();
  readonly contexts = new Map<string, Protocol.Runtime.ExecutionContextDescription>();
  readonly ready: Promise<void>;
  runtime?: Promise<unknown>;
  dialog?: Dialog;
  users = 0;
  closing?: Promise<void>;
  readonly api: Debugger;
  readonly tabId: number;
  readonly idle: () => void;
  constructor(api: Debugger, tabId: number, idle: () => void) {
    this.api = api;
    this.tabId = tabId;
    this.idle = idle;
    this.ready = api.attach({ tabId }, '1.3').then(() => this.send('Page.enable'));
  }
  send<T = unknown>(method: string, params: object = {}): Promise<T> {
    this.disconnected.signal.throwIfAborted();
    return this.api.sendCommand({ tabId: this.tabId }, method, params) as Promise<T>;
  }
  event(method: string, params: any) {
    if (method === 'Page.javascriptDialogOpening') {
      this.dialog = { dialogId: crypto.randomUUID(), type: params.type, message: params.message };
    } else if (method === 'Page.javascriptDialogClosed') {
      this.dialog = undefined;
    } else if (method === 'Runtime.executionContextCreated') {
      const context = params.context as Protocol.Runtime.ExecutionContextDescription;
      if (context.auxData?.isDefault) this.contexts.set(context.auxData.frameId, context);
    } else if (method === 'Runtime.executionContextsCleared') {
      this.contexts.clear();
    } else if (method === 'Runtime.executionContextDestroyed') {
      for (const [frame, context] of this.contexts) {
        if (context.uniqueId === params.executionContextUniqueId) this.contexts.delete(frame);
      }
    }
    for (const listener of this.listeners) listener(method, params);
    if (method === 'Page.javascriptDialogClosed') this.idle();
  }
}

export function cdpPages(api: Debugger) {
  const pages = new Map<number, CdpPage>();
  api.onEvent.addListener(({ tabId, sessionId }, method, params) => {
    if (tabId !== undefined && !sessionId) pages.get(tabId)?.event(method, params);
  });
  api.onDetach.addListener(({ tabId }) => {
    if (tabId === undefined) return;
    const page = pages.get(tabId);
    if (page) {
      page.disconnected.abort(new ToolFailure('CDP_UNAVAILABLE', 'The page debugger disconnected.'));
      if (!page.closing) pages.delete(tabId);
    }
  });
  return async (tabId: number, signal: AbortSignal) => {
    let page = pages.get(tabId);
    if (page?.closing) {
      await untilAbort(page.closing, signal);
      page = pages.get(tabId);
    }
    signal.throwIfAborted();
    if (!page) {
      const link = new CdpPage(api, tabId, () => {
        if (link.users || link.dialog || link.closing || pages.get(tabId) !== link) return;
        link.closing = link.ready.catch(() => {}).then(async () => {
          if (!link.disconnected.signal.aborted) await api.detach({ tabId }).catch(() => {});
        }).finally(() => { if (pages.get(tabId) === link) pages.delete(tabId); });
      });
      pages.set(tabId, page = link);
    }
    const link = page;
    link.users++;
    const release = () => { link.users--; link.idle(); };
    try {
      await untilAbort(link.ready, AbortSignal.any([signal, link.disconnected.signal]));
      return { page: link, release };
    } catch (error) { release(); throw error; }
  };
}

export class BrowserAction {
  readonly confirmed: string[] = [];
  readonly details: Record<string, unknown> = {};
  private pending = 0;
  private unknown = false;
  private activeModal?: PendingDialog;
  private pageSignal?: AbortSignal;
  private modalSignal?: AbortSignal;
  page?: CdpPage;
  sawBeforeUnload = false;
  answer?: (dialog: Dialog) => DialogAnswer | undefined;
  readonly signal: AbortSignal;
  constructor(signal: AbortSignal) { this.signal = signal; }
  get progress() { return this.pending || this.unknown ? 'unknown' : this.confirmed.length ? 'confirmed' : 'not_executed'; }
  get budget() { return this.pageSignal ?? this.signal; }
  use(page: CdpPage) {
    this.page = page;
    this.pageSignal = AbortSignal.any([this.signal, page.disconnected.signal]);
  }
  async run<T>(call: () => Promise<T>, step?: string) {
    if (this.activeModal) throw this.activeModal;
    const budget = this.modalSignal ?? this.budget;
    budget.throwIfAborted();
    if (step) this.pending++;
    try {
      const result = await untilAbort(call(), budget);
      if (step) this.confirmed.push(step);
      return result;
    } catch (error) {
      if (step) this.unknown = true;
      throw error;
    } finally {
      if (step) this.pending--;
    }
  }
  checkDialog(when: PendingDialog['when'] = 'during') {
    if (this.activeModal) throw this.activeModal;
    const dialog = this.page?.dialog;
    if (!dialog) return;
    this.sawBeforeUnload ||= dialog.type === 'beforeunload';
    throw new PendingDialog(dialog, when);
  }
  async watching<T>(body: () => Promise<T>): Promise<T> {
    const page = this.page!;
    this.checkDialog('before');
    const interrupted = new AbortController();
    this.modalSignal = AbortSignal.any([this.budget, interrupted.signal]);
    const interrupt = deferred<never>();
    const listener = (method: string) => {
      if (method !== 'Page.javascriptDialogOpening' || this.budget.aborted) return;
      const dialog = page.dialog!;
      this.sawBeforeUnload ||= dialog.type === 'beforeunload';
      const answer = this.answer?.(dialog);
      if (answer) {
        void this.run(() => page.send('Page.handleJavaScriptDialog', answer), 'answer_dialog').catch(error => interrupt.reject(error));
      } else {
        this.activeModal = new PendingDialog(dialog, 'during');
        interrupted.abort(this.activeModal);
        interrupt.reject(this.activeModal);
      }
    };
    page.listeners.add(listener);
    try { return await Promise.race([body(), interrupt.promise]); }
    finally { page.listeners.delete(listener); }
  }
  command<T = unknown>(method: string, params: object = {}, step?: string) {
    if (this.activeModal) throw this.activeModal;
    return this.run(() => this.page!.send<T>(method, params), step);
  }
}
