import { compile, type Static } from '@earendil-works/pi-schema';
import { BrowserAction, cdpPages, PendingDialog, ToolFailure, untilAbort, type Debugger } from './cdp.ts';
import { browserToolCatalog, browserToolError, dialogActions, isBrowserTool, type InvokeBrowserTool } from './tool-contract.ts';
import { DocumentSession, isWebUrl, mainDocument, PageSnapshots, waitForText } from './elements.ts';
import { clickAt, dispatchPointer, fillControl, keyEvents, pointAt, pressKey, selectOption, typeText } from './input.ts';
import { takeScreenshot } from './screenshot.ts';
import { navigate } from './navigation.ts';
import { isAuthorizationCallback } from '../subscription/openai-addresses.ts';
import type { RunOrigin } from '../session/sessions.ts';

export type Browser = {
  tabs: Pick<typeof chrome.tabs, 'create' | 'get' | 'query' | 'remove' | 'update' | 'onRemoved'>;
  windows: Pick<typeof chrome.windows, 'get' | 'update'>;
  debugger: Debugger;
};

const schemas = new Map(browserToolCatalog.tools.map(tool => [tool.name, compile(tool.inputSchema)]));
type Inputs = Static<typeof browserToolCatalog.tools[number]['inputSchema']>;
type Keys<T> = T extends unknown ? keyof T : never;
type Property<T, K> = T extends unknown ? K extends keyof T ? T[K] : never : never;
type Input = { [K in Keys<Inputs>]?: Property<Inputs, K> };
type Field = NonNullable<Input['elements']>[number];
const ok = <T extends object>(data: T) => ({ status: 'ok', ...data } as const);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const answer = (value: unknown) => dialogActions.some(action => action === value);
const invalid = (message: string) => new ToolFailure('INVALID_ARGUMENTS', message);
const unavailable = () => new ToolFailure('PAGE_UNAVAILABLE', 'Page is closed or outside the browser tools’ scope.');

function absoluteUrl(value: string) {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw invalid('Provide an absolute URL.'); }
  if (isAuthorizationCallback(parsed)) throw unavailable();
}

export function createBrowserTools(browser: Browser, authorizationTabIds: () => Promise<ReadonlySet<number>>,
  browserEpoch: () => Promise<string>): (origin: RunOrigin) => InvokeBrowserTool {
  const attach = cdpPages(browser.debugger);
  const snapshots = new PageSnapshots();
  browser.tabs.onRemoved.addListener(tabId => snapshots.remove(tabId));
  const visible = (tab: chrome.tabs.Tab, protectedIds: ReadonlySet<number>): tab is chrome.tabs.Tab & { id: number; url: string } =>
    tab.id !== undefined && !protectedIds.has(tab.id) && isWebUrl(tab.url) && (!tab.pendingUrl || isWebUrl(tab.pendingUrl));

  return ({ sessionId, windowId }) => async (name, args, signal) => {
    let action: BrowserAction | undefined;
    let release: (() => void) | undefined;
    let pageId: string | undefined;
    let activeAtStart: boolean | undefined;
    const withBeforeUnload = async <T extends object | undefined>(receipt: T) => {
      if (!action?.sawBeforeUnload || !action.page) return receipt;
      const { budget, page } = action;
      const activeAtReceipt = budget.aborted ? undefined : await untilAbort(browser.tabs.get(page.tabId), budget)
        .then(tab => tab?.active, () => undefined);
      return { ...receipt, browserLimitation: {
        code: 'EDGE_BEFOREUNLOAD_MAY_ACTIVATE_TAB',
        message: 'Edge may activate this tab to show a native beforeunload confirmation. The extension leaves the selected tab as is.',
        tabActivation: activeAtStart === undefined || activeAtReceipt === undefined ? 'unknown' :
          !activeAtStart && activeAtReceipt ? 'inactive_to_active' : 'not_observed',
      } };
    };
    try {
      if (!isBrowserTool(name)) throw new ToolFailure('UNKNOWN_TOOL', 'Unknown browser tool.');
      const argument = name === 'list_pages' && args == null ? {} : args;
      if (!schemas.get(name)!.check(argument)) throw invalid(`Arguments do not match the ${name} tool schema.`);
      const input: Input = argument;
      if (name === 'new_page' || (name === 'navigate_page' && (input.type ?? 'url') === 'url')) absoluteUrl(input.url!);
      if (name === 'evaluate_script' && !input.function!.trim()) throw invalid('Provide a non-blank function string.');
      const timeout = input.timeout ?? (name === 'new_page' || name === 'navigate_page' ? 10_000 : 5_000);
      const current = action = new BrowserAction(AbortSignal.any([signal, AbortSignal.timeout(timeout)]));
      const epoch = await current.run(browserEpoch);
      const id = (tabId: number) => `${epoch}:${tabId}`;
      if (name === 'list_pages') {
        const tabs = await current.run(() => browser.tabs.query({}));
        const protectedIds = await current.run(authorizationTabIds);
        return ok({ pages: tabs.filter(tab => visible(tab, protectedIds)).map(tab => ({
          pageId: id(tab.id), windowId: tab.windowId, title: tab.title ?? '', url: tab.url, active: tab.active,
        })) });
      }
      let tabId: number;
      const ordinaryTab = async (tabId: number) => {
        const tab = await current.run(() => browser.tabs.get(tabId).catch(() => undefined));
        if (!tab || !visible(tab, await current.run(authorizationTabIds))) throw unavailable();
        return tab;
      };
      if (name === 'new_page') {
        const target = input.windowId ?? windowId;
        current.details.navigation = { status: 'not_executed' };
        current.details.readiness = { status: 'not_started' };
        if (target === undefined || !await current.run(() => browser.windows.get(target).catch(() => undefined))) {
          throw new ToolFailure('WINDOW_UNAVAILABLE', 'The Run window or requested window is no longer available.');
        }
        const created = await current.run(() => browser.tabs.create({ windowId: target, active: false, url: 'about:blank' }), 'create_tab');
        if (created?.id === undefined) throw new ToolFailure('TAB_ID_UNAVAILABLE', 'Edge did not identify the newly created tab.');
        tabId = created.id;
        activeAtStart = created.active;
        pageId = id(tabId);
      } else {
        const page = input.pageId!;
        const suffix = page.slice(epoch.length + 1);
        if (!page.startsWith(`${epoch}:`) || !/^\d+$/.test(suffix) || !Number.isSafeInteger(Number(suffix)) || id(Number(suffix)) !== page) {
          throw unavailable();
        }
        tabId = Number(suffix);
        const tab = await ordinaryTab(tabId);
        activeAtStart = tab.active;
        pageId = page;
        if (name === 'close_page') {
          const tabs = await current.run(() => browser.tabs.query({ windowId: tab.windowId }));
          if (tabs.length < 2) throw new ToolFailure('LAST_TAB', 'The last tab in a window stays open.');
          await ordinaryTab(tabId);
          await current.run(() => browser.tabs.remove(tabId), 'close_tab');
          return ok({ pageId, closed: true });
        }
        if (name === 'select_page') {
          const activation = { status: 'unknown' };
          const foreground = { status: 'not_executed' };
          Object.assign(current.details, { activation, foreground });
          const selected = await current.run(() => browser.tabs.update(tabId, { active: true }), 'activate_tab');
          activation.status = selected?.active ? 'confirmed' : 'not_confirmed';
          if (!selected?.active) throw new ToolFailure('ACTIVATION_FAILED', 'Edge did not confirm tab activation.');
          foreground.status = 'unknown';
          const window = await current.run(() => browser.windows.update(selected.windowId, { focused: true }), 'focus_window');
          foreground.status = window?.focused ? 'confirmed' : 'not_confirmed';
          if (!window?.focused) throw new ToolFailure('WINDOW_FOCUS_FAILED', 'Edge did not confirm window focus.');
          return ok({ pageId, activation, foreground });
        }
      }
      const link = await attach(tabId, current.signal);
      release = link.release;
      current.use(link.page);
      if (name !== 'new_page') await ordinaryTab(tabId);
      if (name === 'new_page' && (await current.run(authorizationTabIds)).has(tabId)) throw unavailable();
      if (name === 'navigate_page' || name === 'new_page') {
        const result = await navigate(current, { ...input, type: input.type ?? 'url' }, url => browser.tabs.update(tabId, { url }));
        return await withBeforeUnload({ ...result, pageId });
      }
      if (name === 'handle_dialog') {
        const dialog = link.page.dialog;
        if (!dialog || dialog.dialogId !== input.dialogId) throw new ToolFailure('STALE_DIALOG', 'The specified dialog is no longer open.');
        const accept = input.action === 'accept';
        if (input.promptText !== undefined && (!accept || dialog.type !== 'prompt')) throw invalid('Supply promptText when accepting a prompt.');
        current.sawBeforeUnload = dialog.type === 'beforeunload';
        await current.command('Page.handleJavaScriptDialog', { accept, promptText: input.promptText }, 'answer_dialog');
        return await withBeforeUnload(ok({ pageId, dialogId: dialog.dialogId, action: input.action }));
      }
      if (name === 'evaluate_script' && input.dialogAction !== undefined) {
        const response = input.dialogAction;
        current.answer = dialog => answer(response) ? { accept: response === 'accept' } : dialog.type === 'prompt'
          ? { accept: true, promptText: response } : undefined;
      }
      const result = await current.watching(async () => {
        if (name === 'wait_for') {
          for (;;) {
            let doc: DocumentSession | undefined;
            try {
              doc = new DocumentSession(current, await mainDocument(current));
              const text = await waitForText(doc, input.text as string[], input.visible ?? false);
              await doc.ensureCurrent();
              if (text !== undefined) return ok({ text });
            } catch (error) {
              if (current.budget.aborted) throw error;
              current.checkDialog();
              await ordinaryTab(tabId);
            } finally { doc?.release(); }
            let timer: ReturnType<typeof setTimeout> | undefined;
            try { await current.run(() => new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })); }
            finally { clearTimeout(timer); }
          }
        }
        const doc = new DocumentSession(current, await mainDocument(current));
        const ref = (uid: string) => snapshots.lookup(sessionId, tabId, doc, uid);
        const fill = async ({ uid, value }: Field) => fillControl(doc, (await ref(uid)).objectId, value,
          backendNodeId => snapshots.candidate(sessionId, tabId, doc, backendNodeId));
        try {
          switch (name) {
            case 'evaluate_script': {
              const args = [];
              for (const value of input.args ?? []) {
                if (value && typeof value === 'object' && 'uid' in value && Object.keys(value).length === 1) {
                  if (!nonempty(value.uid)) throw invalid('Element arguments use {uid}.');
                  args.push({ objectId: (await ref(value.uid)).objectId });
                } else args.push({ value });
              }
              const result = await doc.invoke(`function (...args) { return (${input.function})(...args); }`, args, undefined, 'evaluate_function');
              return ok({ value: result.value ?? null });
            }
            case 'take_snapshot': return await snapshots.capture(sessionId, tabId, doc);
            case 'take_screenshot':
              return await takeScreenshot(doc, input.fullPage ?? false, input.uid ? (await ref(input.uid)).objectId : undefined);
            case 'click_at': {
              const point = { x: input.x!, y: input.y! };
              await clickAt(doc, point, input.dblClick ?? false);
              return ok(point);
            }
            case 'fill':
              await fill(input as Field);
              return ok({ uid: input.uid });
            case 'fill_form': {
              const elements = input.elements!;
              const completed: { index: number; uid: string }[] = [];
              const form: { completed: typeof completed; current: typeof completed[number] | null; unattempted: typeof completed } = {
                completed, current: null, unattempted: elements.map(({ uid }, index) => ({ uid, index })),
              };
              current.details.form = form;
              for (let index = 0; index < elements.length; index++) {
                form.current = form.unattempted.shift()!;
                await fill(elements[index]);
                completed.push(form.current);
                form.current = null;
              }
              return ok({ form });
            }
            case 'click':
            case 'hover': {
              const node = await ref(input.uid!);
              if (name === 'click' && await doc.call(function (this: Element) { return this instanceof HTMLOptionElement; }, node.objectId)) {
                await selectOption(doc, node.objectId);
              } else await dispatchPointer(current, await pointAt(doc, node, name === 'click'), name === 'hover' ? 0 : input.dblClick ? 2 : 1);
              return ok({ uid: input.uid });
            }
            case 'press_key':
              await pressKey(current, keyEvents(input.key!));
              return ok({ key: input.key });
            case 'type_text':
              await typeText(doc, input.text as string);
              return ok({});
          }
        } finally { doc.release(); }
      });
      return await withBeforeUnload(result);
    } catch (error) {
      const known = { ...action?.details, ...(pageId ? { pageId } : {}), confirmed: [...(action?.confirmed ?? [])] };
      if (error instanceof PendingDialog) return await withBeforeUnload({ status: 'dialog_pending', summary: error.message,
        ...known, ...error.dialog, when: error.when, progress: action?.progress });
      const code = signal.aborted ? 'CANCELLED' : action?.signal.aborted ? 'TIMEOUT' : error instanceof ToolFailure ? error.code : 'BROWSER_UNAVAILABLE';
      const message = code === 'CANCELLED' ? 'The browser tool was cancelled.' : code === 'TIMEOUT' ? 'The browser tool reached its deadline.' :
        error instanceof ToolFailure ? error.message : 'Edge did not confirm completion of the browser tool.';
      return await withBeforeUnload({ ...browserToolError(code, message, action?.progress), ...known,
        ...(error instanceof ToolFailure ? error.details : {}) });
    } finally { release?.(); }
  };
}
