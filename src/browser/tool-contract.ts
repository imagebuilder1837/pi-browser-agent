import type { ImageContent } from '@earendil-works/pi-ai';
import type { DiscoveryCatalog } from '@earendil-works/pi-codemode/discovery';
import { arr, bool, int, lit, nullable, num, obj, oneOf, opt, str, union, unknown,
  type Properties, type Schema, type Static } from '@earendil-works/pi-schema';

export type ScreenshotResult = { status: 'ok'; width: number; height: number; image: ImageContent };

const namespaces = [
  { name: 'pages', description: 'List, open, navigate, close and select browser tabs.' },
  { name: 'inspection', description: 'Find text, inspect the accessibility tree, capture screenshots and run page functions.' },
  { name: 'input', description: 'Click, hover, fill controls and send keyboard input.' },
  { name: 'dialogs', description: 'Answer JavaScript dialogs reported by browser tools.' },
] as const;

const pageId = str({ minLength: 1 });
const uid = str({ minLength: 1 });
const dialogId = str({ minLength: 1 });
const timeoutRange = { minimum: 1, maximum: 2 ** 31 - 1 } as const;
const historyDirections = ['back', 'forward'] as const;
export const navigationTypes = ['url', ...historyDirections, 'reload'] as const;
export const dialogActions = ['accept', 'dismiss'] as const;
export type DialogAction = typeof dialogActions[number];

const timeout = opt(int({ ...timeoutRange, description: 'Deadline in milliseconds.' }));
const url = str({ minLength: 1, description: 'An absolute URL.' });
const answer = oneOf(dialogActions);
const handleBeforeUnload = opt(answer);
const initScript = opt(str({ minLength: 1, description: 'Runs in new main documents.' }));
const progressSchema = oneOf(['not_executed', 'unknown', 'confirmed']);
const browserLimitation = opt(obj({ code: lit('EDGE_BEFOREUNLOAD_MAY_ACTIVATE_TAB'), message: str(),
  tabActivation: oneOf(['unknown', 'inactive_to_active', 'not_observed']) }));
const navigation = {
  navigation: obj({ status: oneOf(['not_executed', 'unknown', 'committed', 'same_document', 'opened', 'requested',
    'handed_off', 'failed', 'dismissed']), url: opt(str()) }),
  readiness: obj({ status: oneOf(['not_started', 'pending', 'ready', 'not_applicable', 'unknown']) }),
  documentAccess: opt(oneOf(['ordinary_page', 'unavailable'])),
  initScript: opt(obj({ registration: oneOf(['not_started', 'unknown', 'registered']), execution: oneOf(['unknown', 'observed']),
    cleanup: oneOf(['not_needed', 'unknown', 'removed']) })),
  browserLimitation,
};
const navigationProgress = { ...navigation, navigation: opt(navigation.navigation), readiness: opt(navigation.readiness) };
const activation = { activation: obj({ status: oneOf(['unknown', 'confirmed', 'not_confirmed']) }),
  foreground: obj({ status: oneOf(['not_executed', 'unknown', 'confirmed', 'not_confirmed']) }) };
const point = { x: num(), y: num() };
const field = { uid, value: str() };
const formItem = obj({ uid, index: int() });
const form = obj({ completed: arr(formItem), current: nullable(formItem), unattempted: arr(formItem) });
const optionCandidates = opt(arr(obj({ uid, index: int(), group: nullable(str()) })));

function result(success: Properties, { reportsDialog = false, details = {} }: { reportsDialog?: boolean; details?: Properties } = {}) {
  const receipts: Schema[] = [obj({ status: lit('ok'), ...success }), obj({ status: lit('error'), code: str(), message: str(), progress: progressSchema,
    pageId: opt(pageId), confirmed: opt(arr(str())), ...details, ...(reportsDialog && { browserLimitation }) })];
  if (reportsDialog) receipts.push(obj({ status: lit('dialog_pending'), pageId, dialogId,
    type: oneOf(['alert', 'confirm', 'prompt', 'beforeunload']), message: str(), summary: str(), when: oneOf(['before', 'during']),
    progress: progressSchema, confirmed: arr(str()), ...details, browserLimitation }));
  return union(receipts);
}

function tool<T extends Schema>(namespace: typeof namespaces[number]['name'], description: string, inputSchema: T, outputSchema: Schema) {
  return { namespace, description, inputSchema, outputSchema };
}

const tools = {
  list_pages: tool('pages', 'List ordinary browser tabs across all windows. Call as tools.list_pages() with no arguments.', obj({}),
    result({ pages: arr(obj({ pageId, windowId: int(), title: str(), url: str(), active: bool() })) })),
  new_page: tool('pages', 'Open a background tab and report its initial navigation. Defaults to the Run window.',
    obj({ url, windowId: opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })), timeout }),
    result({ pageId, ...navigation }, { reportsDialog: true, details: navigationProgress })),
  navigate_page: tool('pages', 'Navigate by URL, history or reload. The receipt reports document change separately from readiness.',
    union([
      obj({ pageId, type: opt(lit('url')), url, timeout, handleBeforeUnload, initScript }),
      obj({ pageId, type: oneOf(historyDirections), timeout, handleBeforeUnload }),
      obj({ pageId, type: lit('reload'), timeout, handleBeforeUnload, ignoreCache: opt(bool()), initScript }),
    ]), result({ pageId, ...navigation }, { reportsDialog: true, details: navigationProgress })),
  close_page: tool('pages', 'Close an ordinary tab when its window has another tab.', obj({ pageId }), result({ pageId, closed: lit(true) })),
  select_page: tool('pages', 'Activate a tab and bring its window to the foreground. The receipt reports each step separately.',
    obj({ pageId, bringToFront: lit(true) }),
    result({ pageId, ...activation }, { details: { activation: opt(activation.activation), foreground: opt(activation.foreground) } })),
  evaluate_script: tool('inspection', 'Run a synchronous or asynchronous function in the main document and return its JSON value.',
    obj({ pageId, function: str({ minLength: 1, description: 'For example, () => document.body.innerText.' }),
      args: opt(arr(unknown(), { description: 'Pass an element as { uid }.' })), timeout,
      dialogAction: opt(str({ description: 'accept, dismiss, or the text of a prompt answer.' })) }),
    result({ value: unknown(), browserLimitation }, { reportsDialog: true })),
  wait_for: tool('inspection', 'Wait across navigation for any of the supplied case-sensitive text candidates.',
    obj({ pageId, text: arr(str({ minLength: 1 }), { minItems: 1 }), visible: opt(bool({ description: 'Require shown content.' })), timeout }),
    result({ text: str() }, { reportsDialog: true })),
  take_snapshot: tool('inspection', 'Return the main document accessibility tree and its element uids. Take another snapshot to rediscover stale uids.',
    obj({ pageId }), result({ snapshot: str() }, { reportsDialog: true })),
  take_screenshot: tool('inspection', 'Capture the viewport, full page, or an element (which may scroll into view). The PNG is attached separately for image-capable models.',
    union([obj({ pageId, fullPage: lit(true) }), obj({ pageId, fullPage: opt(lit(false)), uid: opt(uid) })]),
    result({ width: int(), height: int(), imageIndex: int({ minimum: 1, description: 'One-based image index in the Code Mode result.' }) },
      { reportsDialog: true })),
  click_at: tool('input', 'Click in the current main viewport, in CSS pixels from the top left. Convert screenshot pixels before using them.',
    obj({ pageId, ...point, dblClick: opt(bool()) }), result(point,
      { reportsDialog: true, details: { clientWidth: opt(num()), clientHeight: opt(num()) } })),
  click: tool('input', 'Click a hit-tested element or select a particular native single-select option.',
    obj({ pageId, uid, dblClick: opt(bool()) }), result({ uid }, { reportsDialog: true })),
  fill: tool('input', 'Fill a native text box, textarea, single select, checkbox ("true"/"false"), or radio ("true"). Select labels match exactly; click a candidate uid to disambiguate duplicate labels.',
    obj({ pageId, ...field }), result({ uid }, { reportsDialog: true, details: { candidates: optionCandidates } })),
  fill_form: tool('input', 'Fill controls in order and stop at the first obstruction. The form receipt reports completed, current and unattempted entries.',
    obj({ pageId, elements: arr(obj(field)) }), result({ form },
      { reportsDialog: true, details: { form: opt(form), candidates: optionCandidates } })),
  hover: tool('input', 'Move the pointer over a hit-tested element.', obj({ pageId, uid }), result({ uid }, { reportsDialog: true })),
  press_key: tool('input', 'Send a key or chord such as Enter or Control+A to the page.',
    obj({ pageId, key: str({ minLength: 1 }) }), result({ key: str() }, { reportsDialog: true })),
  type_text: tool('input', 'Insert text at the focused editable position in the main document.',
    obj({ pageId, text: str() }), result({}, { reportsDialog: true })),
  handle_dialog: tool('dialogs', 'Accept or dismiss the specified dialog. Use the dialogId from a dialog_pending result to handle it in the same script.',
    obj({ pageId, dialogId, action: answer, promptText: opt(str({ description: 'Used when accepting a prompt.' })) }),
    result({ pageId, dialogId, action: answer, browserLimitation }, { details: { browserLimitation } })),
};

export type BrowserToolName = keyof typeof tools;
export type InvokeBrowserTool = (name: BrowserToolName, args: unknown, signal: AbortSignal) => Promise<unknown>;
export const isBrowserTool = (name: string): name is BrowserToolName => Object.hasOwn(tools, name);
export const browserToolCatalog = {
  namespaces,
  tools: (Object.keys(tools) as BrowserToolName[]).map(name => ({ name, ...tools[name] })),
} satisfies DiscoveryCatalog;

export function browserToolError(code: string, message: string, progress: Static<typeof progressSchema> = 'not_executed') {
  return { status: 'error', code, message, progress } as const;
}
